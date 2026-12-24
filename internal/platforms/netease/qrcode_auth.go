package netease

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
	"github.com/ZyphrZero/omniclip/internal/qrcode"
	"github.com/ZyphrZero/omniclip/internal/shareurl"
)

const (
	qrPendingTTL           = 180 * time.Second
	qrScannedMinRemaining  = 60 * time.Second
	maxActiveQRSessions    = 4
	maxRetainedQRFlows     = 32
	maxConcurrentQRCreates = 2

	neteaseQRClientAppVer = "3.0.18.203152"
	neteaseQRClientOSVer  = "Microsoft-Windows-10-Professional-build-19045-64bit"

	neteaseQRCodeExpired        = 800
	neteaseQRCodeWaiting        = 801
	neteaseQRCodeScanned        = 802
	neteaseQRCodeConfirmed      = 803
	neteaseQRCodeRiskBlock      = -462
	neteaseQRCodeVerifyRequired = 8821
)

// QRCodeCreateResult is returned by POST/GET /api/v1/auth/netease/qrcode/create.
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

// QRCodeStatusResult is returned by GET/POST /api/v1/auth/netease/qrcode/status.
type QRCodeStatusResult struct {
	SessionID string           `json:"session_id"`
	QRID      string           `json:"qr_id,omitempty"`
	Site      string           `json:"site"`
	Status    string           `json:"status"` // "waiting" | "scanned" | "confirmed" | "expired" | "verification_required"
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

type activeNeteaseQRFlow struct {
	mu              sync.Mutex
	sessionID       string
	qrID            string // non-sensitive fingerprint of unikey (never the raw secret polling token)
	unikey          string // kept strictly server-side; wiped on any terminal state
	deviceID        string
	site            string
	qrDataURI       string
	qrPNGBytes      []byte
	scannedUser     *AuthUserSummary
	createdAt       time.Time
	expiresAt       time.Time
	scannedExtended bool
	timer           *time.Timer
	pollInFlight    chan struct{}
	finalStatus     string // non-empty once terminal ("confirmed" | "expired" | "verification_required")
	finalMsg        string
}

func (f *activeNeteaseQRFlow) stopTimerLocked() {
	if f.timer != nil {
		f.timer.Stop()
		f.timer = nil
	}
}

func (f *activeNeteaseQRFlow) markTerminalLocked(status, msg string) {
	if f.finalStatus == "" {
		f.finalStatus = status
		f.finalMsg = msg
	}
	f.unikey = ""
	f.qrDataURI = ""
	f.qrPNGBytes = nil
	f.stopTimerLocked()
}

func (f *activeNeteaseQRFlow) buildTerminalStatusResultLocked(store *SessionStore) *QRCodeStatusResult {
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

func (f *activeNeteaseQRFlow) armTimerLocked(d time.Duration) {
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
	mu         sync.Mutex
	closed     bool
	client     *httpx.Client
	apiBaseURL string
	store      *SessionStore
	createSem  chan struct{}
	flows      map[string]*activeNeteaseQRFlow
	order      []string
}

func newQRAuthCoordinator(client *httpx.Client, apiBaseURL string, store *SessionStore) *qrAuthCoordinator {
	if client == nil {
		client = httpx.NewDefaultClient()
	}
	apiBase := strings.TrimRight(strings.TrimSpace(apiBaseURL), "/")
	if apiBase == "" {
		apiBase = defaultAPIBaseURL
	}
	return &qrAuthCoordinator{
		client:     client,
		apiBaseURL: apiBase,
		store:      store,
		createSem:  make(chan struct{}, maxConcurrentQRCreates),
		flows:      make(map[string]*activeNeteaseQRFlow),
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
	flows := make([]*activeNeteaseQRFlow, 0, len(m.flows))
	for _, f := range m.flows {
		flows = append(flows, f)
	}
	m.flows = make(map[string]*activeNeteaseQRFlow)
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
// then best-effort notifies NetEase `/eapi/logout` (without following redirects) to revoke the cookie.
func (m *qrAuthCoordinator) Logout() error {
	if m == nil {
		return nil
	}
	endpoint := m.apiBaseURL + "/eapi/logout"
	var cookieHdr string
	if m.store != nil && m.client != nil && shareurl.AllowsCredentials("netease", endpoint) {
		cookieHdr = m.store.CookieHeaderForURL(endpoint)
	}
	m.closeActiveFlows(false)
	var clearErr error
	if m.store != nil {
		clearErr = m.store.Clear()
	}
	if cookieHdr != "" {
		m.bestEffortLogout(endpoint, ensureNeteaseClientDefaults(cookieHdr))
	}
	return clearErr
}

func (m *qrAuthCoordinator) bestEffortLogout(endpoint, cookieHdr string) {
	if m == nil || m.client == nil || cookieHdr == "" {
		return
	}
	if !shareurl.AllowsCredentials("netease", endpoint) {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()

	hdrJSON, err := marshalQREAPIHeader(generateNeteaseDeviceID())
	if err != nil {
		return
	}
	payloadBytes, err := json.Marshal(struct {
		Header string `json:"header"`
	}{Header: hdrJSON})
	if err != nil {
		return
	}
	encParams, err := EncryptEAPI("/eapi/logout", payloadBytes)
	if err != nil {
		return
	}

	form := url.Values{"params": {encParams}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("User-Agent", desktopClientUA)
	req.Header.Set("Accept", "application/json, text/plain, */*")
	req.Header.Set("Referer", "https://music.163.com/")
	req.Header.Set("Origin", "https://music.163.com")
	req.Header.Set("Cookie", cookieHdr)

	resp, err := m.client.DoNoRedirect(req)
	if err != nil || resp == nil || resp.Body == nil {
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
}

type neteaseQRUnikeyRequest struct {
	Type         int    `json:"type"`
	NoCheckToken bool   `json:"noCheckToken"`
	Header       string `json:"header"`
}

type neteaseQRUnikeyResponse struct {
	Code    int    `json:"code"`
	Unikey  string `json:"unikey"`
	Message string `json:"message"`
	Msg     string `json:"msg"`
}

type neteaseQRCheckRequest struct {
	Key          string `json:"key"`
	Type         int    `json:"type"`
	NoCheckToken bool   `json:"noCheckToken"`
	Header       string `json:"header"`
}

type neteaseQRCheckResponse struct {
	Code      int    `json:"code"`
	Message   string `json:"message"`
	Msg       string `json:"msg"`
	Nickname  string `json:"nickname"`
	AvatarURL string `json:"avatarUrl"`
	Cookie    string `json:"cookie"`
}

type neteaseAccountResponse struct {
	Code    int `json:"code"`
	Account *struct {
		ID            int64 `json:"id"`
		AnonymousUser bool  `json:"anonimousUser"`
	} `json:"account"`
	Profile *struct {
		UserID    int64  `json:"userId"`
		Nickname  string `json:"nickname"`
		AvatarURL string `json:"avatarUrl"`
	} `json:"profile"`
}

// CreateQRCode requests a fresh login QR key from NetEase Cloud Music's native EAPI interface,
// renders a crisp quiet-zone PNG via pure Go stdlib, and registers an active session.
func (m *qrAuthCoordinator) CreateQRCode(ctx context.Context, _ string) (*QRCodeCreateResult, error) {
	if m == nil {
		return nil, contract.ErrInternal("网易云音乐扫码登录组件未初始化")
	}
	if ctx == nil {
		ctx = context.Background()
	}

	m.mu.Lock()
	isClosed := m.closed
	m.mu.Unlock()
	if isClosed {
		return nil, contract.ErrInternal("网易云音乐扫码登录服务已关闭")
	}

	if m.createSem != nil {
		select {
		case m.createSem <- struct{}{}:
			defer func() { <-m.createSem }()
		default:
			return nil, contract.ErrTooManyRequests("当前二维码创建请求过多，请稍后重试")
		}
	}

	deviceID := generateNeteaseDeviceID()
	hdrJSON, err := marshalQREAPIHeader(deviceID)
	if err != nil {
		return nil, contract.WrapError(contract.CodeInternalError, "构造网易云请求头失败", err)
	}
	reqPayload := neteaseQRUnikeyRequest{
		Type:         3,
		NoCheckToken: true,
		Header:       hdrJSON,
	}

	body, status, _, err := m.doEAPIPost(ctx, "/eapi/login/qrcode/unikey", reqPayload, anonymousQRClientCookie())
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, contract.WrapError(contract.CodeGatewayTimeout, "请求网易云音乐登录二维码超时", err)
		}
		return nil, contract.WrapError(contract.CodeInternalError, "请求网易云音乐登录二维码失败", err)
	}
	if status == http.StatusPreconditionFailed || status == http.StatusTooManyRequests {
		return nil, contract.ErrTooManyRequests("触发网易云音乐风控或限流，请稍后重试")
	}

	var keyResp neteaseQRUnikeyResponse
	if err := json.Unmarshal(body, &keyResp); err != nil {
		return nil, contract.WrapError(contract.CodeInternalError, "解析网易云音乐二维码响应失败", err)
	}
	if keyResp.Code == -447 || keyResp.Code == 405 {
		return nil, contract.ErrTooManyRequests("触发网易云音乐频率限制，请稍后重试")
	}
	if keyResp.Code != 200 {
		msg := firstNonEmptyNeteaseMsg(keyResp.Message, keyResp.Msg)
		if msg == "" {
			msg = "获取网易云音乐登录二维码失败"
		}
		return nil, contract.ErrInternal(msg)
	}

	unikey := strings.TrimSpace(keyResp.Unikey)
	if unikey == "" {
		return nil, contract.ErrInternal("网易云音乐返回的二维码密钥为空")
	}

	qrURL := "https://music.163.com/login?codekey=" + url.QueryEscape(unikey)
	pngBytes, dataURI, err := qrcode.EncodePNG(qrURL)
	if err != nil {
		return nil, contract.WrapError(contract.CodeInternalError, "生成网易云音乐二维码图像失败", err)
	}

	sessionID, err := generateNeteaseQRSessionID()
	if err != nil {
		return nil, contract.WrapError(contract.CodeInternalError, "生成扫码会话 ID 失败", err)
	}

	now := time.Now()
	qrID := neteaseQRKeyFingerprint(unikey)
	flow := &activeNeteaseQRFlow{
		sessionID:  sessionID,
		qrID:       qrID,
		unikey:     unikey,
		deviceID:   deviceID,
		site:       scopeNetease,
		qrDataURI:  dataURI,
		qrPNGBytes: pngBytes,
		createdAt:  now,
		expiresAt:  now.Add(qrPendingTTL),
	}

	if !m.registerFlow(flow) {
		return nil, contract.ErrInternal("网易云音乐扫码登录服务已关闭")
	}

	return &QRCodeCreateResult{
		SessionID: sessionID,
		QRID:      qrID,
		Site:      scopeNetease,
		Status:    "waiting",
		QRImage:   dataURI,
		ImageURL:  "/api/v1/auth/netease/qrcode/image?session_id=" + url.QueryEscape(sessionID),
		ExpiresIn: int(qrPendingTTL.Seconds()),
		CreatedAt: now.In(contract.ShanghaiZone).Format(contract.PublishTimeLayout),
	}, nil
}

func (m *qrAuthCoordinator) registerFlow(flow *activeNeteaseQRFlow) bool {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return false
	}

	now := time.Now()
	var victims []*activeNeteaseQRFlow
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

func (m *qrAuthCoordinator) lookupFlow(sessionID string) (*activeNeteaseQRFlow, error) {
	if m == nil {
		return nil, contract.ErrInternal("网易云音乐扫码登录组件未初始化")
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

// GetQRCodeStatus polls NetEase Cloud Music's native EAPI login status endpoint without holding
// flow or coordinator mutexes across network I/O, and extracts/persists `MUSIC_U` cookies on confirmation.
func (m *qrAuthCoordinator) GetQRCodeStatus(ctx context.Context, sessionID string) (*QRCodeStatusResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	f, err := m.lookupFlow(sessionID)
	if err != nil {
		return nil, err
	}

	var (
		unikey      string
		deviceID    string
		scannedUser *AuthUserSummary
		pollCh      chan struct{}
	)

	f.mu.Lock()
	for {
		now := time.Now()
		if f.finalStatus != "" {
			res := f.buildTerminalStatusResultLocked(m.store)
			f.mu.Unlock()
			return res, nil
		}
		if now.After(f.expiresAt) || f.unikey == "" {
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
				return nil, contract.WrapError(contract.CodeGatewayTimeout, "查询网易云音乐扫码状态超时", ctx.Err())
			}
		}
		unikey = f.unikey
		deviceID = f.deviceID
		if f.scannedUser != nil {
			uCopy := *f.scannedUser
			scannedUser = &uCopy
		}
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

	hdrJSON, err := marshalQREAPIHeader(deviceID)
	if err != nil {
		return nil, contract.WrapError(contract.CodeInternalError, "构造网易云扫码轮询请求头失败", err)
	}
	checkPayload := neteaseQRCheckRequest{
		Key:          unikey,
		Type:         3,
		NoCheckToken: true,
		Header:       hdrJSON,
	}

	body, status, respHeader, err := m.doEAPIPost(ctx, "/eapi/login/qrcode/client/login", checkPayload, anonymousQRClientCookie())
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, contract.WrapError(contract.CodeGatewayTimeout, "查询网易云音乐扫码状态超时", err)
		}
		return nil, contract.WrapError(contract.CodeInternalError, "查询网易云音乐扫码状态失败", err)
	}
	if status == http.StatusPreconditionFailed || status == http.StatusTooManyRequests {
		return nil, contract.ErrTooManyRequests("触发网易云音乐风控或限流，请稍后重试")
	}

	var pollResp neteaseQRCheckResponse
	if err := json.Unmarshal(body, &pollResp); err != nil {
		return nil, contract.WrapError(contract.CodeInternalError, "解析网易云音乐扫码状态响应失败", err)
	}
	if pollResp.Code == -447 || pollResp.Code == 405 {
		return nil, contract.ErrTooManyRequests("触发网易云音乐频率限制，请稍后重试")
	}

	switch pollResp.Code {
	case neteaseQRCodeWaiting:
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
			Message:   "等待使用网易云音乐 App 扫码",
			LoggedIn:  false,
			ExpiresIn: remSec,
		}, nil

	case neteaseQRCodeScanned:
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
		if nick, avatar := strings.TrimSpace(pollResp.Nickname), upgradeHTTPS(pollResp.AvatarURL); nick != "" || avatar != "" {
			f.scannedUser = &AuthUserSummary{
				Nickname: nick,
				Avatar:   avatar,
			}
		}
		remSec := max(0, int(f.expiresAt.Sub(now).Seconds()))
		return &QRCodeStatusResult{
			SessionID: f.sessionID,
			QRID:      f.qrID,
			Site:      f.site,
			Status:    "scanned",
			Message:   "已扫码，请在手机网易云音乐 App 中点击确认登录",
			LoggedIn:  false,
			ExpiresIn: remSec,
		}, nil

	case neteaseQRCodeExpired:
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.finalStatus == "" {
			f.markTerminalLocked("expired", "二维码已过期，请重新生成")
		}
		return f.buildTerminalStatusResultLocked(m.store), nil

	case neteaseQRCodeRiskBlock, neteaseQRCodeVerifyRequired:
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.finalStatus == "" {
			f.markTerminalLocked("verification_required", "网易云音乐触发安全验证，请在手机 App 完成验证后重新扫码，或改用临时 MUSIC_U Cookie")
		}
		return f.buildTerminalStatusResultLocked(m.store), nil

	case neteaseQRCodeConfirmed:
		now := time.Now()
		cookies := extractNeteasePollCookies(respHeader, pollResp.Cookie, now)
		if !IsAuthenticatedNeteaseCookies(cookies) {
			return nil, contract.ErrInternal("网易云音乐扫码确认成功，但未收到有效 MUSIC_U 凭证")
		}

		// Best-effort: fetch authenticated account profile summary (unlocked!).
		fallbackUser := scannedUser
		if fallbackUser == nil {
			if nick, avatar := strings.TrimSpace(pollResp.Nickname), upgradeHTTPS(pollResp.AvatarURL); nick != "" || avatar != "" {
				fallbackUser = &AuthUserSummary{Nickname: nick, Avatar: avatar}
			}
		}
		userSummary := m.fetchAuthenticatedUserSummary(ctx, cookies, deviceID, fallbackUser)

		f.mu.Lock()
		defer f.mu.Unlock()
		// If Logout(), Close(), or eviction terminated this flow while HTTP enrichment was in flight,
		// do NOT persist credentials or resurrect a logged-out session.
		if f.finalStatus != "" {
			return f.buildTerminalStatusResultLocked(m.store), nil
		}

		var saveErr error
		if m.store != nil {
			saveErr = m.store.Save(cookies, userSummary)
		}

		confirmMsg := "扫码登录成功，会话已在内存生效并完成受限持久化"
		if saveErr != nil {
			confirmMsg = "扫码登录成功，会话已在内存生效，但磁盘持久化失败（重启后需重新扫码）"
		}
		f.markTerminalLocked("confirmed", confirmMsg)
		return f.buildTerminalStatusResultLocked(m.store), nil

	default:
		msg := firstNonEmptyNeteaseMsg(pollResp.Message, pollResp.Msg)
		if msg == "" {
			msg = "等待使用网易云音乐 App 扫码"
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

func (m *qrAuthCoordinator) doEAPIPost(ctx context.Context, eapiPath string, payload any, cookieHeader string) ([]byte, int, http.Header, error) {
	payloadBytes, err := json.Marshal(payload)
	if err != nil {
		return nil, 0, nil, err
	}
	encParams, err := EncryptEAPI(eapiPath, payloadBytes)
	if err != nil {
		return nil, 0, nil, err
	}

	endpoint := m.apiBaseURL + eapiPath
	form := url.Values{"params": {encParams}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, 0, nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("User-Agent", desktopClientUA)
	req.Header.Set("Accept", "application/json, text/plain, */*")
	req.Header.Set("Referer", "https://music.163.com/")
	req.Header.Set("Origin", "https://music.163.com")
	if strings.TrimSpace(cookieHeader) != "" {
		req.Header.Set("Cookie", cookieHeader)
	}

	resp, err := m.client.DoNoRedirect(req)
	if err != nil {
		return nil, 0, nil, err
	}
	body, readErr := httpx.ReadResponseBody(resp, m.client.MaxBodyBytes())
	if readErr != nil {
		return nil, resp.StatusCode, resp.Header, readErr
	}
	return body, resp.StatusCode, resp.Header, nil
}

func (m *qrAuthCoordinator) fetchAuthenticatedUserSummary(ctx context.Context, cookies []StoredCookie, deviceID string, fallback *AuthUserSummary) *AuthUserSummary {
	accountPath := "/eapi/nuser/account/get"
	accountURL := m.apiBaseURL + accountPath
	if shareurl.AllowsCredentials("netease", accountURL) {
		cookieHdr := formatNeteaseCookieHeaderForURL(cookies, accountURL)
		if cookieHdr != "" {
			accCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
			defer cancel()

			hdrJSON, err := marshalQREAPIHeader(deviceID)
			if err == nil {
				payload := struct {
					Header string `json:"header"`
				}{Header: hdrJSON}
				body, status, _, reqErr := m.doEAPIPost(accCtx, accountPath, payload, ensureNeteaseClientDefaults(cookieHdr))
				if reqErr == nil && status >= 200 && status < 300 {
					var acc neteaseAccountResponse
					if json.Unmarshal(body, &acc) == nil && acc.Code == 200 {
						var uid, nick, avatar string
						if acc.Profile != nil {
							if acc.Profile.UserID > 0 {
								uid = strconv.FormatInt(acc.Profile.UserID, 10)
							}
							nick = strings.TrimSpace(acc.Profile.Nickname)
							avatar = upgradeHTTPS(acc.Profile.AvatarURL)
						}
						if uid == "" && acc.Account != nil && acc.Account.ID > 0 && !acc.Account.AnonymousUser {
							uid = strconv.FormatInt(acc.Account.ID, 10)
						}
						if fallback != nil {
							if nick == "" {
								nick = strings.TrimSpace(fallback.Nickname)
							}
							if avatar == "" {
								avatar = upgradeHTTPS(fallback.Avatar)
							}
						}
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
	}

	if fallback != nil {
		uCopy := *fallback
		uCopy.Avatar = upgradeHTTPS(uCopy.Avatar)
		if uCopy.UserID != "" || uCopy.Nickname != "" || uCopy.Avatar != "" {
			return &uCopy
		}
	}
	return nil
}

func extractNeteasePollCookies(respHeader http.Header, fallbackCookieStr string, now time.Time) []StoredCookie {
	var out []StoredCookie
	seen := make(map[string]struct{})

	// 1. Primary source: HTTP Set-Cookie headers from interface3.music.163.com.
	if respHeader != nil {
		dummy := &http.Response{Header: respHeader}
		for _, hc := range dummy.Cookies() {
			if hc == nil || hc.MaxAge < 0 {
				continue
			}
			name := strings.TrimSpace(hc.Name)
			val := unquoteCookieValue(hc.Value)
			if isNeteaseCookieTombstone(val) || !isValidNeteaseCookieToken(name, val) {
				continue
			}
			dom := strings.TrimSpace(hc.Domain)
			if dom == "" {
				dom = ".music.163.com"
			} else {
				// Per RFC 6265, Go's http.Response.Cookies() strips the leading dot from
				// explicit Domain attributes (e.g. `Domain=.music.163.com` -> `music.163.com`).
				dom = "." + strings.TrimPrefix(strings.ToLower(dom), ".")
			}
			if !isNeteaseCookieDomain(dom) {
				continue
			}
			p := strings.TrimSpace(hc.Path)
			if p == "" {
				p = "/"
			}
			if !isValidNeteaseCookiePath(p) {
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

	// 2. Fallback source: optional JSON `cookie` string (semicolon-delimited cookies / attributes).
	if raw := strings.TrimSpace(fallbackCookieStr); raw != "" {
		// Split on ";;" or single ";" while skipping standard Set-Cookie attribute names.
		for _, seg := range strings.Split(raw, ";") {
			seg = strings.TrimSpace(seg)
			if seg == "" {
				continue
			}
			eq := strings.IndexByte(seg, '=')
			if eq <= 0 {
				continue
			}
			name := strings.TrimSpace(seg[:eq])
			switch strings.ToLower(name) {
			case "max-age", "expires", "path", "domain", "samesite", "priority":
				continue
			}
			if _, exists := seen[strings.ToLower(name)]; exists {
				continue
			}
			val := unquoteCookieValue(seg[eq+1:])
			if isNeteaseCookieTombstone(val) || !isValidNeteaseCookieToken(name, val) {
				continue
			}
			out = append(out, StoredCookie{
				Name:     name,
				Value:    val,
				Domain:   ".music.163.com",
				Path:     "/",
				HTTPOnly: strings.EqualFold(name, "MUSIC_U"),
				Secure:   strings.EqualFold(name, "MUSIC_U"),
			})
			seen[strings.ToLower(name)] = struct{}{}
		}
	}

	return sanitizeNeteaseStoredCookies(out)
}

func anonymousQRClientCookie() string {
	return "os=pc; appver=" + neteaseQRClientAppVer
}

func marshalQREAPIHeader(deviceID string) (string, error) {
	if strings.TrimSpace(deviceID) == "" {
		deviceID = generateNeteaseDeviceID()
	}
	b, err := json.Marshal(eapiHeaderConfig{
		OS:        "pc",
		AppVer:    neteaseQRClientAppVer,
		OSVer:     neteaseQRClientOSVer,
		DeviceID:  deviceID,
		RequestID: randomRequestID(),
	})
	if err != nil {
		return "", err
	}
	return string(b), nil
}

func firstNonEmptyNeteaseMsg(values ...string) string {
	for _, v := range values {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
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

func generateNeteaseDeviceID() string {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "omniclip_device_01"
	}
	return hex.EncodeToString(buf[:])
}

func generateNeteaseQRSessionID() (string, error) {
	var buf [12]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	return "wyy_qr_" + hex.EncodeToString(buf[:]), nil
}

func neteaseQRKeyFingerprint(unikey string) string {
	sum := sha256.Sum256([]byte(unikey))
	return hex.EncodeToString(sum[:8])
}
