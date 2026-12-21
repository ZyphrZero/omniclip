package bilibili

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/httpx"
	"github.com/ZyphrZero/omniclip/internal/shareurl"
)

const (
	defaultPassportBaseURL = "https://passport.bilibili.com"
	qrPendingTTL           = 180 * time.Second
	qrScannedMinRemaining  = 60 * time.Second
	maxActiveQRSessions    = 4
	maxRetainedQRFlows     = 32
	maxConcurrentQRCreates = 2

	biliQRCodeSuccess    = 0
	biliQRCodeExpired    = 86038
	biliQRCodeScanned    = 86090
	biliQRCodeNotScanned = 86101
)

// QRCodeCreateResult is returned by POST/GET /api/v1/auth/bilibili/qrcode/create.
type QRCodeCreateResult struct {
	SessionID string `json:"session_id"`
	QRID      string `json:"qr_id,omitempty"`
	Site      string `json:"site"`
	Status    string `json:"status"` // "waiting"
	QRImage   string `json:"qr_image"`
	ImageURL  string `json:"image_url"`
	ExpiresIn int    `json:"expires_in"`
	CreatedAt string `json:"created_at"`
}

// QRCodeStatusResult is returned by GET/POST /api/v1/auth/bilibili/qrcode/status.
type QRCodeStatusResult struct {
	SessionID string           `json:"session_id"`
	QRID      string           `json:"qr_id,omitempty"`
	Site      string           `json:"site"`
	Status    string           `json:"status"` // "waiting" | "scanned" | "confirmed" | "expired"
	Message   string           `json:"message"`
	LoggedIn  bool             `json:"logged_in"`
	ExpiresIn int              `json:"expires_in"`
	Session   *AuthSessionInfo `json:"session,omitempty"`
}

// StatusMessage exposes r.Message to internal/server/auth.go for top-level 3.0 Response.Msg hydration.
func (r *QRCodeStatusResult) StatusMessage() string {
	if r == nil {
		return ""
	}
	return r.Message
}

type activeBiliQRFlow struct {
	mu              sync.Mutex
	sessionID       string
	qrID            string // non-sensitive fingerprint of qrcode_key (never the raw secret polling token)
	qrcodeKey       string // kept strictly server-side; wiped on any terminal state
	site            string
	qrDataURI       string
	qrPNGBytes      []byte
	createdAt       time.Time
	expiresAt       time.Time
	scannedExtended bool
	timer           *time.Timer
	pollInFlight    chan struct{}
	finalStatus     string // non-empty once terminal ("confirmed" | "expired")
	finalMsg        string
}

func (f *activeBiliQRFlow) stopTimerLocked() {
	if f.timer != nil {
		f.timer.Stop()
		f.timer = nil
	}
}

func (f *activeBiliQRFlow) markTerminalLocked(status, msg string) {
	if f.finalStatus == "" {
		f.finalStatus = status
		f.finalMsg = msg
	}
	f.qrcodeKey = ""
	f.qrDataURI = ""
	f.qrPNGBytes = nil
	f.stopTimerLocked()
}

func (f *activeBiliQRFlow) buildTerminalStatusResultLocked(store *SessionStore) *QRCodeStatusResult {
	res := &QRCodeStatusResult{
		SessionID: f.sessionID,
		QRID:      f.qrID,
		Site:      f.site,
		Status:    f.finalStatus,
		Message:   f.finalMsg,
		LoggedIn:  f.finalStatus == "confirmed",
		ExpiresIn: 0,
	}
	if f.finalStatus == "confirmed" && store != nil {
		info := store.Info()
		res.Session = &info
	}
	return res
}

func (f *activeBiliQRFlow) armTimerLocked(d time.Duration) {
	f.stopTimerLocked()
	if d < 0 {
		d = 0
	}
	f.timer = time.AfterFunc(d, func() {
		f.mu.Lock()
		if f.finalStatus == "" && !time.Now().Before(f.expiresAt) {
			f.markTerminalLocked("expired", "二维码已过期，请重新获取")
		}
		f.mu.Unlock()
	})
}

type qrAuthCoordinator struct {
	mu              sync.Mutex
	closed          bool
	client          *httpx.Client
	apiBaseURL      string
	passportBaseURL string
	store           *SessionStore
	createSem       chan struct{}
	flows           map[string]*activeBiliQRFlow
	order           []string
}

func newQRAuthCoordinator(client *httpx.Client, apiBaseURL, passportBaseURL string, store *SessionStore) *qrAuthCoordinator {
	if client == nil {
		client = httpx.NewDefaultClient()
	}
	apiBase := strings.TrimRight(strings.TrimSpace(apiBaseURL), "/")
	if apiBase == "" {
		apiBase = defaultAPIBaseURL
	}
	passportBase := strings.TrimRight(strings.TrimSpace(passportBaseURL), "/")
	if passportBase == "" {
		passportBase = defaultPassportBaseURL
	}
	return &qrAuthCoordinator{
		client:          client,
		apiBaseURL:      apiBase,
		passportBaseURL: passportBase,
		store:           store,
		createSem:       make(chan struct{}, maxConcurrentQRCreates),
		flows:           make(map[string]*activeBiliQRFlow),
	}
}

func (m *qrAuthCoordinator) closeActiveFlows(markClosed bool) {
	if m == nil {
		return
	}
	m.mu.Lock()
	if markClosed {
		m.closed = true
	}
	flows := make([]*activeBiliQRFlow, 0, len(m.flows))
	for _, f := range m.flows {
		flows = append(flows, f)
	}
	m.flows = make(map[string]*activeBiliQRFlow)
	m.order = nil
	m.mu.Unlock()

	for _, f := range flows {
		f.mu.Lock()
		f.markTerminalLocked("expired", "扫码会话已关闭")
		f.mu.Unlock()
	}
}

// Close permanently shuts down the coordinator and cancels all active QR session timers.
func (m *qrAuthCoordinator) Close() error {
	m.closeActiveFlows(true)
	return nil
}

// Logout immediately terminates active QR sessions and wipes both in-memory and disk persisted sessions,
// then best-effort notifies Bilibili Passport `/login/exit/v2` (without following redirects) to revoke the cookie.
func (m *qrAuthCoordinator) Logout() error {
	if m == nil {
		return nil
	}
	endpoint := m.passportBaseURL + "/login/exit/v2"
	var cookieHdr, csrf string
	if m.store != nil && m.client != nil {
		cookieHdr, csrf = m.store.passportExitCredentials(endpoint)
	}
	m.closeActiveFlows(false)
	var clearErr error
	if m.store != nil {
		clearErr = m.store.Clear()
	}
	if cookieHdr != "" && csrf != "" {
		m.bestEffortPassportExit(endpoint, cookieHdr, csrf)
	}
	return clearErr
}

func (m *qrAuthCoordinator) bestEffortPassportExit(endpoint, cookieHdr, csrf string) {
	if m == nil || m.client == nil || cookieHdr == "" || csrf == "" {
		return
	}
	if shareurl.CredentialScope("bilibili", endpoint) != "passport.bilibili.com" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()

	form := url.Values{}
	form.Set("biliCSRF", csrf)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("User-Agent", httpx.DesktopUA)
	req.Header.Set("Accept", "application/json, text/plain, */*")
	req.Header.Set("Referer", "https://www.bilibili.com/")
	req.Header.Set("Origin", "https://www.bilibili.com")
	req.Header.Set("Cookie", cookieHdr)

	resp, err := m.client.DoNoRedirect(req)
	if err != nil || resp == nil || resp.Body == nil {
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
}

type biliQRGenerateResponse struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    *struct {
		URL       string `json:"url"`
		QRCodeKey string `json:"qrcode_key"`
	} `json:"data"`
}

type biliQRPollResponse struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    *struct {
		URL          string `json:"url"`
		RefreshToken string `json:"refresh_token"`
		Timestamp    int64  `json:"timestamp"`
		Code         int    `json:"code"`
		Message      string `json:"message"`
	} `json:"data"`
}

type biliNavResponse struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    *struct {
		IsLogin bool   `json:"isLogin"`
		Mid     int64  `json:"mid"`
		Uname   string `json:"uname"`
		Face    string `json:"face"`
	} `json:"data"`
}

// CreateQRCode requests a fresh login QR URL from Bilibili's native Passport API,
// renders a crisp quiet-zone PNG via pure Go stdlib, and registers an active session.
func (m *qrAuthCoordinator) CreateQRCode(ctx context.Context, _ string) (*QRCodeCreateResult, error) {
	if m == nil {
		return nil, contract.ErrInternal("哔哩哔哩扫码登录组件未初始化")
	}
	if ctx == nil {
		ctx = context.Background()
	}

	m.mu.Lock()
	isClosed := m.closed
	m.mu.Unlock()
	if isClosed {
		return nil, contract.ErrInternal("哔哩哔哩扫码登录服务已关闭")
	}

	if m.createSem != nil {
		select {
		case m.createSem <- struct{}{}:
			defer func() { <-m.createSem }()
		default:
			return nil, contract.ErrTooManyRequests("当前二维码创建请求过多，请稍后重试")
		}
	}

	endpoint := m.passportBaseURL + "/x/passport-login/web/qrcode/generate"
	body, status, _, err := m.doPassportGet(ctx, endpoint)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, contract.WrapError(contract.CodeGatewayTimeout, "请求哔哩哔哩登录二维码超时", err)
		}
		return nil, contract.WrapError(contract.CodeInternalError, "请求哔哩哔哩登录二维码失败", err)
	}
	if status == http.StatusPreconditionFailed || status == http.StatusTooManyRequests {
		return nil, contract.ErrTooManyRequests("触发哔哩哔哩风控或限流，请稍后重试")
	}

	var genResp biliQRGenerateResponse
	if err := json.Unmarshal(body, &genResp); err != nil {
		return nil, contract.WrapError(contract.CodeInternalError, "解析哔哩哔哩二维码响应失败", err)
	}
	if genResp.Code == -412 || genResp.Code == -352 {
		return nil, contract.ErrTooManyRequests("触发哔哩哔哩风控限制，请稍后重试")
	}
	if genResp.Code != 0 || genResp.Data == nil {
		msg := strings.TrimSpace(genResp.Message)
		if msg == "" {
			msg = "获取哔哩哔哩登录二维码失败"
		}
		return nil, contract.ErrInternal(msg)
	}

	qrURL := strings.TrimSpace(genResp.Data.URL)
	qrcodeKey := strings.TrimSpace(genResp.Data.QRCodeKey)
	if qrURL == "" || qrcodeKey == "" {
		return nil, contract.ErrInternal("哔哩哔哩返回的二维码数据不完整")
	}

	pngBytes, dataURI, err := encodeQRCodePNG(qrURL)
	if err != nil {
		return nil, contract.WrapError(contract.CodeInternalError, "生成哔哩哔哩二维码图像失败", err)
	}

	sessionID, err := generateBiliQRSessionID()
	if err != nil {
		return nil, contract.WrapError(contract.CodeInternalError, "生成扫码会话 ID 失败", err)
	}

	now := time.Now()
	qrID := biliQRKeyFingerprint(qrcodeKey)
	flow := &activeBiliQRFlow{
		sessionID:  sessionID,
		qrID:       qrID,
		qrcodeKey:  qrcodeKey,
		site:       scopeBilibili,
		qrDataURI:  dataURI,
		qrPNGBytes: pngBytes,
		createdAt:  now,
		expiresAt:  now.Add(qrPendingTTL),
	}

	if !m.registerFlow(flow) {
		return nil, contract.ErrInternal("哔哩哔哩扫码登录服务已关闭")
	}

	return &QRCodeCreateResult{
		SessionID: sessionID,
		QRID:      qrID,
		Site:      scopeBilibili,
		Status:    "waiting",
		QRImage:   dataURI,
		ImageURL:  "/api/v1/auth/bilibili/qrcode/image?session_id=" + url.QueryEscape(sessionID),
		ExpiresIn: int(qrPendingTTL.Seconds()),
		CreatedAt: now.In(contract.ShanghaiZone).Format(contract.PublishTimeLayout),
	}, nil
}

func (m *qrAuthCoordinator) registerFlow(flow *activeBiliQRFlow) bool {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return false
	}

	now := time.Now()
	var victims []*activeBiliQRFlow
	aliveOrder := make([]string, 0, len(m.order)+1)
	liveIDs := make([]string, 0, len(m.order))

	for _, id := range m.order {
		existing, ok := m.flows[id]
		if !ok {
			continue
		}
		existing.mu.Lock()
		isExpiredTime := now.After(existing.expiresAt)
		if isExpiredTime && existing.finalStatus == "" {
			existing.markTerminalLocked("expired", "二维码已过期，请重新获取")
		}
		inactive := isExpiredTime || existing.finalStatus != ""
		existing.mu.Unlock()

		if inactive {
			if now.Sub(existing.expiresAt) > 5*time.Minute {
				delete(m.flows, id)
				continue
			}
		} else {
			liveIDs = append(liveIDs, id)
		}
		aliveOrder = append(aliveOrder, id)
	}

	for len(liveIDs) >= maxActiveQRSessions {
		evictID := liveIDs[0]
		liveIDs = liveIDs[1:]
		if old := m.flows[evictID]; old != nil {
			victims = append(victims, old)
		}
	}

	// Hard-cap total retained flows in m.flows, evicting oldest terminal (non-live) flows first.
	if len(aliveOrder) >= maxRetainedQRFlows {
		liveSet := make(map[string]struct{}, len(liveIDs))
		for _, id := range liveIDs {
			liveSet[id] = struct{}{}
		}
		for len(aliveOrder) >= maxRetainedQRFlows {
			dropIdx := -1
			for idx, id := range aliveOrder {
				if _, isLive := liveSet[id]; !isLive {
					dropIdx = idx
					break
				}
			}
			if dropIdx < 0 {
				dropIdx = 0
			}
			dropID := aliveOrder[dropIdx]
			if dropFlow := m.flows[dropID]; dropFlow != nil {
				victims = append(victims, dropFlow)
			}
			delete(m.flows, dropID)
			aliveOrder = append(aliveOrder[:dropIdx], aliveOrder[dropIdx+1:]...)
		}
	}

	flow.mu.Lock()
	flow.armTimerLocked(time.Until(flow.expiresAt))
	flow.mu.Unlock()

	m.flows[flow.sessionID] = flow
	m.order = append(aliveOrder, flow.sessionID)
	m.mu.Unlock()

	for _, v := range victims {
		v.mu.Lock()
		v.markTerminalLocked("expired", "二维码已被新会话替换或已过期")
		v.mu.Unlock()
	}
	return true
}

func (m *qrAuthCoordinator) lookupFlow(sessionID string) (*activeBiliQRFlow, error) {
	if m == nil {
		return nil, contract.ErrInternal("哔哩哔哩扫码登录组件未初始化")
	}
	m.mu.Lock()
	defer m.mu.Unlock()

	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		if len(m.order) == 0 {
			return nil, contract.ErrNotFound("当前没有进行中的扫码登录会话，请先调用 qrcode/create")
		}
		sessionID = m.order[len(m.order)-1]
	}
	f, ok := m.flows[sessionID]
	if !ok || f == nil {
		return nil, contract.ErrNotFound("扫码会话不存在或已清理，请重新生成二维码")
	}
	return f, nil
}

// GetQRCodeImage returns a copy of the quiet-zone padded QR PNG bytes for sessionID.
func (m *qrAuthCoordinator) GetQRCodeImage(sessionID string) ([]byte, error) {
	f, err := m.lookupFlow(sessionID)
	if err != nil {
		return nil, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.qrPNGBytes) == 0 {
		return nil, contract.ErrNotFound("二维码图片不可用")
	}
	cp := make([]byte, len(f.qrPNGBytes))
	copy(cp, f.qrPNGBytes)
	return cp, nil
}

// GetQRCodeStatus polls Bilibili's native Passport poll API without holding flow or coordinator mutexes
// across network I/O, and extracts/persists `.bilibili.com` cookies on confirmation.
func (m *qrAuthCoordinator) GetQRCodeStatus(ctx context.Context, sessionID string) (*QRCodeStatusResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	f, err := m.lookupFlow(sessionID)
	if err != nil {
		return nil, err
	}

	var (
		qrcodeKey string
		pollCh    chan struct{}
	)

	f.mu.Lock()
	for {
		now := time.Now()
		if f.finalStatus != "" {
			res := f.buildTerminalStatusResultLocked(m.store)
			f.mu.Unlock()
			return res, nil
		}
		if now.After(f.expiresAt) || f.qrcodeKey == "" {
			f.markTerminalLocked("expired", "二维码已过期，请重新生成")
			res := f.buildTerminalStatusResultLocked(m.store)
			f.mu.Unlock()
			return res, nil
		}
		if f.pollInFlight != nil {
			waitCh := f.pollInFlight
			f.mu.Unlock()
			select {
			case <-waitCh:
				f.mu.Lock()
				continue
			case <-ctx.Done():
				return nil, contract.WrapError(contract.CodeGatewayTimeout, "查询哔哩哔哩扫码状态超时", ctx.Err())
			}
		}
		qrcodeKey = f.qrcodeKey
		pollCh = make(chan struct{})
		f.pollInFlight = pollCh
		f.mu.Unlock()
		break
	}

	defer func() {
		f.mu.Lock()
		if f.pollInFlight == pollCh {
			f.pollInFlight = nil
		}
		close(pollCh)
		f.mu.Unlock()
	}()

	q := url.Values{}
	q.Set("qrcode_key", qrcodeKey)
	pollEndpoint := m.passportBaseURL + "/x/passport-login/web/qrcode/poll?" + q.Encode()

	body, status, respHeader, err := m.doPassportGet(ctx, pollEndpoint)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, contract.WrapError(contract.CodeGatewayTimeout, "查询哔哩哔哩扫码状态超时", err)
		}
		return nil, contract.WrapError(contract.CodeInternalError, "查询哔哩哔哩扫码状态失败", err)
	}
	if status == http.StatusPreconditionFailed || status == http.StatusTooManyRequests {
		return nil, contract.ErrTooManyRequests("触发哔哩哔哩风控或限流，请稍后重试")
	}

	var pollResp biliQRPollResponse
	if err := json.Unmarshal(body, &pollResp); err != nil {
		return nil, contract.WrapError(contract.CodeInternalError, "解析哔哩哔哩扫码状态响应失败", err)
	}
	if pollResp.Code == -412 || pollResp.Code == -352 {
		return nil, contract.ErrTooManyRequests("触发哔哩哔哩风控限制，请稍后重试")
	}
	if pollResp.Code != 0 || pollResp.Data == nil {
		msg := strings.TrimSpace(pollResp.Message)
		if msg == "" {
			msg = "查询哔哩哔哩扫码状态失败"
		}
		return nil, contract.ErrInternal(msg)
	}

	switch pollResp.Data.Code {
	case biliQRCodeNotScanned:
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.finalStatus != "" {
			return f.buildTerminalStatusResultLocked(m.store), nil
		}
		remSec := max(0, int(time.Until(f.expiresAt).Seconds()))
		return &QRCodeStatusResult{
			SessionID: f.sessionID,
			QRID:      f.qrID,
			Site:      f.site,
			Status:    "waiting",
			Message:   "等待使用哔哩哔哩 App 扫码",
			LoggedIn:  false,
			ExpiresIn: remSec,
		}, nil

	case biliQRCodeScanned:
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.finalStatus != "" {
			return f.buildTerminalStatusResultLocked(m.store), nil
		}
		now := time.Now()
		if !f.scannedExtended {
			f.scannedExtended = true
			if minExp := now.Add(qrScannedMinRemaining); f.expiresAt.Before(minExp) {
				f.expiresAt = minExp
				f.armTimerLocked(time.Until(f.expiresAt))
			}
		}
		remSec := max(0, int(f.expiresAt.Sub(now).Seconds()))
		return &QRCodeStatusResult{
			SessionID: f.sessionID,
			QRID:      f.qrID,
			Site:      f.site,
			Status:    "scanned",
			Message:   "已扫码，请在手机哔哩哔哩 App 中点击确认登录",
			LoggedIn:  false,
			ExpiresIn: remSec,
		}, nil

	case biliQRCodeExpired:
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.finalStatus == "" {
			f.markTerminalLocked("expired", "二维码已过期，请重新生成")
		}
		return f.buildTerminalStatusResultLocked(m.store), nil

	case biliQRCodeSuccess:
		now := time.Now()
		cookies := extractBiliPollCookies(respHeader, pollResp.Data.URL, now)
		if !IsAuthenticatedBilibiliCookies(cookies) {
			return nil, contract.ErrInternal("哔哩哔哩扫码确认成功，但未收到有效 SESSDATA 凭证")
		}

		// Best-effort: enrich session with real buvid3/buvid4 fingerprint and account profile summary (unlocked!).
		cookies = m.enrichBuvidCookies(ctx, cookies)
		userSummary := m.fetchAuthenticatedUserSummary(ctx, cookies)

		f.mu.Lock()
		defer f.mu.Unlock()
		// If Logout(), Close(), or eviction terminated this flow while HTTP enrichment was in flight,
		// do NOT persist credentials or resurrect a logged-out session.
		if f.finalStatus != "" {
			return f.buildTerminalStatusResultLocked(m.store), nil
		}

		var saveErr error
		if m.store != nil {
			saveErr = m.store.Save(cookies, pollResp.Data.RefreshToken, userSummary)
		}

		confirmMsg := "扫码登录成功，会话已在内存生效并完成受限持久化"
		if saveErr != nil {
			confirmMsg = "扫码登录成功，会话已在内存生效，但磁盘持久化失败（重启后需重新扫码）"
		}
		f.markTerminalLocked("confirmed", confirmMsg)
		return f.buildTerminalStatusResultLocked(m.store), nil

	default:
		msg := strings.TrimSpace(pollResp.Data.Message)
		if msg == "" {
			msg = "等待使用哔哩哔哩 App 扫码"
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.finalStatus != "" {
			return f.buildTerminalStatusResultLocked(m.store), nil
		}
		remSec := max(0, int(time.Until(f.expiresAt).Seconds()))
		return &QRCodeStatusResult{
			SessionID: f.sessionID,
			QRID:      f.qrID,
			Site:      f.site,
			Status:    "waiting",
			Message:   msg,
			LoggedIn:  false,
			ExpiresIn: remSec,
		}, nil
	}
}

func (m *qrAuthCoordinator) doPassportGet(ctx context.Context, endpoint string) ([]byte, int, http.Header, error) {
	headers := map[string]string{
		"User-Agent": httpx.DesktopUA,
		"Accept":     "application/json, text/plain, */*",
		"Referer":    "https://passport.bilibili.com/",
		"Origin":     "https://passport.bilibili.com",
	}
	return m.client.GetBytes(ctx, endpoint, headers, m.client.MaxBodyBytes())
}

func (m *qrAuthCoordinator) enrichBuvidCookies(ctx context.Context, cookies []StoredCookie) []StoredCookie {
	for _, c := range cookies {
		if strings.EqualFold(c.Name, "buvid3") && c.Value != "" {
			return cookies
		}
	}
	spiCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()

	spiURL := m.apiBaseURL + "/x/frontend/finger/spi"
	headers := map[string]string{
		"User-Agent": httpx.DesktopUA,
		"Accept":     "application/json, text/plain, */*",
		"Referer":    "https://www.bilibili.com/",
		"Origin":     "https://www.bilibili.com",
	}
	body, status, _, err := m.client.GetBytes(spiCtx, spiURL, headers, m.client.MaxBodyBytes())
	if err != nil || status < 200 || status >= 300 {
		return cookies
	}
	var spi struct {
		Code int `json:"code"`
		Data struct {
			B3 string `json:"b_3"`
			B4 string `json:"b_4"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &spi); err != nil {
		return cookies
	}
	b3 := strings.TrimSpace(spi.Data.B3)
	b4 := strings.TrimSpace(spi.Data.B4)
	if isValidBiliCookieToken("buvid3", b3) {
		cookies = append(cookies, StoredCookie{
			Name:   "buvid3",
			Value:  b3,
			Domain: ".bilibili.com",
			Path:   "/",
		})
	}
	if isValidBiliCookieToken("buvid4", b4) {
		cookies = append(cookies, StoredCookie{
			Name:   "buvid4",
			Value:  b4,
			Domain: ".bilibili.com",
			Path:   "/",
		})
	}
	return cookies
}

func (m *qrAuthCoordinator) fetchAuthenticatedUserSummary(ctx context.Context, cookies []StoredCookie) *AuthUserSummary {
	var fallbackUID string
	for _, c := range cookies {
		if c.Name == "DedeUserID" && rePositiveDigitsID.MatchString(c.Value) {
			fallbackUID = c.Value
			break
		}
	}

	navURL := m.apiBaseURL + "/x/web-interface/nav"
	if shareurl.AllowsCredentials("bilibili", navURL) {
		cookieHdr := formatBiliCookieHeaderForURL(cookies, navURL)
		if cookieHdr != "" {
			navCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
			defer cancel()

			headers := map[string]string{
				"User-Agent": httpx.DesktopUA,
				"Accept":     "application/json, text/plain, */*",
				"Referer":    "https://www.bilibili.com/",
				"Origin":     "https://www.bilibili.com",
				"Cookie":     cookieHdr,
			}
			body, status, _, err := m.client.GetBytes(navCtx, navURL, headers, m.client.MaxBodyBytes())
			if err == nil && status >= 200 && status < 300 {
				var nav biliNavResponse
				if json.Unmarshal(body, &nav) == nil && nav.Code == 0 && nav.Data != nil {
					uid := fallbackUID
					if nav.Data.Mid > 0 {
						uid = strconv.FormatInt(nav.Data.Mid, 10)
					}
					nick := strings.TrimSpace(nav.Data.Uname)
					avatar := toHTTPS(nav.Data.Face)
					if uid != "" || nick != "" || avatar != "" {
						return &AuthUserSummary{
							UserID:   uid,
							Nickname: nick,
							Avatar:   avatar,
						}
					}
				}
			}
		}
	}

	if fallbackUID != "" {
		return &AuthUserSummary{UserID: fallbackUID}
	}
	return nil
}

func extractBiliPollCookies(respHeader http.Header, crossDomainURL string, now time.Time) []StoredCookie {
	var out []StoredCookie
	seen := make(map[string]struct{})

	// 1. Primary source: HTTP Set-Cookie headers from passport.bilibili.com.
	if respHeader != nil {
		dummy := &http.Response{Header: respHeader}
		for _, hc := range dummy.Cookies() {
			if hc == nil || hc.MaxAge < 0 {
				continue
			}
			name := strings.TrimSpace(hc.Name)
			val := unquoteCookieValue(hc.Value)
			if isBiliCookieTombstone(val) || !isValidBiliCookieToken(name, val) {
				continue
			}
			dom := strings.TrimSpace(hc.Domain)
			if dom == "" {
				dom = ".bilibili.com"
			} else {
				// Per RFC 6265, Go's http.Response.Cookies() strips the leading dot from
				// explicit Domain attributes (e.g. `Domain=.bilibili.com` -> `bilibili.com`).
				// Any explicit Set-Cookie Domain attribute is a domain-match cookie for subdomains.
				dom = "." + strings.TrimPrefix(strings.ToLower(dom), ".")
			}
			if !isBiliCookieDomain(dom) {
				continue
			}
			p := strings.TrimSpace(hc.Path)
			if p == "" {
				p = "/"
			}
			if !isValidBiliCookiePath(p) {
				continue
			}
			var exp float64
			if hc.MaxAge > 0 {
				exp = float64(now.Add(time.Duration(hc.MaxAge) * time.Second).Unix())
			} else if !hc.Expires.IsZero() {
				if hc.Expires.Before(now) {
					continue
				}
				exp = float64(hc.Expires.Unix())
			}
			out = append(out, StoredCookie{
				Name:     name,
				Value:    val,
				Domain:   dom,
				Path:     p,
				Expires:  exp,
				HTTPOnly: hc.HttpOnly,
				Secure:   hc.Secure,
				SameSite: formatSameSite(hc.SameSite),
			})
			seen[strings.ToLower(name)] = struct{}{}
		}
	}

	// 2. Fallback source: crossDomain URL raw query parameters (preserving percent-encoded `%2C`/`%2A` in SESSDATA).
	if u, err := url.Parse(strings.TrimSpace(crossDomainURL)); err == nil && u != nil && u.RawQuery != "" {
		rawParams := parseRawCrossDomainQuery(u.RawQuery)
		var fallbackExp float64
		if rawExp := strings.TrimSpace(rawParams["Expires"]); rawExp != "" {
			if n, convErr := strconv.ParseInt(rawExp, 10, 64); convErr == nil && n > 0 {
				if n > 1_000_000_000 {
					fallbackExp = float64(n)
				} else {
					fallbackExp = float64(now.Unix() + n)
				}
			}
		}
		coreNames := []string{"SESSDATA", "bili_jct", "DedeUserID", "DedeUserID__ckMd5", "sid"}
		for _, name := range coreNames {
			if _, exists := seen[strings.ToLower(name)]; exists {
				continue
			}
			val := unquoteCookieValue(rawParams[name])
			if isBiliCookieTombstone(val) || hasEncodedForbiddenCookieByte(val) || !isValidBiliCookieToken(name, val) {
				continue
			}
			out = append(out, StoredCookie{
				Name:     name,
				Value:    val,
				Domain:   ".bilibili.com",
				Path:     "/",
				Expires:  fallbackExp,
				HTTPOnly: name == "SESSDATA",
				Secure:   true,
			})
			seen[strings.ToLower(name)] = struct{}{}
		}
	}

	return sanitizeBiliStoredCookies(out)
}

func parseRawCrossDomainQuery(rawQuery string) map[string]string {
	out := make(map[string]string)
	for rawQuery != "" {
		var pair string
		pair, rawQuery, _ = strings.Cut(rawQuery, "&")
		if pair == "" {
			continue
		}
		rawKey, rawVal, hasEq := strings.Cut(pair, "=")
		if !hasEq {
			continue
		}
		key := strings.TrimSpace(rawKey)
		if unescapedKey, err := url.QueryUnescape(key); err == nil && unescapedKey != "" {
			key = strings.TrimSpace(unescapedKey)
		}
		if key == "" {
			continue
		}
		if _, exists := out[key]; !exists {
			out[key] = strings.TrimSpace(rawVal)
		}
	}
	return out
}

func hasEncodedForbiddenCookieByte(v string) bool {
	for i := 0; i+2 < len(v); i++ {
		if v[i] != '%' {
			continue
		}
		b, ok := parseHexByte(v[i+1], v[i+2])
		if !ok {
			return true
		}
		if b <= 0x20 || b >= 0x7f || b == ';' || b == '"' || b == '\\' {
			return true
		}
		i += 2
	}
	return false
}

func parseHexByte(hi, lo byte) (byte, bool) {
	h, ok1 := fromHexNibble(hi)
	l, ok2 := fromHexNibble(lo)
	if !ok1 || !ok2 {
		return 0, false
	}
	return (h << 4) | l, true
}

func fromHexNibble(c byte) (byte, bool) {
	switch {
	case c >= '0' && c <= '9':
		return c - '0', true
	case c >= 'a' && c <= 'f':
		return c - 'a' + 10, true
	case c >= 'A' && c <= 'F':
		return c - 'A' + 10, true
	default:
		return 0, false
	}
}

func formatSameSite(ss http.SameSite) string {
	switch ss {
	case http.SameSiteLaxMode:
		return "Lax"
	case http.SameSiteStrictMode:
		return "Strict"
	case http.SameSiteNoneMode:
		return "None"
	default:
		return ""
	}
}

func generateBiliQRSessionID() (string, error) {
	var buf [12]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	return "bili_qr_" + hex.EncodeToString(buf[:]), nil
}

func biliQRKeyFingerprint(qrcodeKey string) string {
	sum := sha256.Sum256([]byte(qrcodeKey))
	return hex.EncodeToString(sum[:8])
}
