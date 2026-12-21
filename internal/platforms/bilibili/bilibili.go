// Package bilibili implements the unified Bilibili (哔哩哔哩) video and collection parser
// merging legacy cookie-free `bilibili.php` and `BilibiliParser.php` into Unified Video Parsing JSON Format 3.0.
package bilibili

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/httpx"
	"github.com/ZyphrZero/omniclip/internal/registry"
	"github.com/ZyphrZero/omniclip/internal/shareurl"
)

const (
	defaultAPIBaseURL = "https://api.bilibili.com"
	buvidCacheTTL     = 1 * time.Hour
	buvidFailCooldown = 30 * time.Second
)

var (
	reExactBVID        = regexp.MustCompile(`(?i)^BV[0-9A-Za-z]{10}$`)
	reBareAVID         = regexp.MustCompile(`(?i)^av([1-9][0-9]{0,19})$`)
	reVideoPathID      = regexp.MustCompile(`(?i)^/video/(BV[0-9A-Za-z]{10}|av[1-9][0-9]{0,19})/?$`)
	rePositiveDigitsID = regexp.MustCompile(`^[1-9][0-9]{0,19}$`)
	reHasBuvid3        = regexp.MustCompile(`(?i)(?:^|;)\s*buvid3=`)
	reHasBuvid4        = regexp.MustCompile(`(?i)(?:^|;)\s*buvid4=`)
	reStripBuvid       = regexp.MustCompile(`(?i)(?:^|;)\s*buvid[34]=[^;]*`)
)

// Options configures endpoints, optional native Web QR-code login, and local session persistence
// for the Bilibili parser.
type Options struct {
	Client          *httpx.Client
	APIBaseURL      string
	PassportBaseURL string
	EnableQRAuth    bool
	SessionDir      string
}

// Parser parses Bilibili short links (b23.tv / bili2233.cn / bili.im), BV/av identifiers,
// multi-part episodes (?p=N), and UGC season collections with cookie-free buvid3 fallback,
// native Passport QR-code login session persistence, and optional BILIBILI_COOKIE high-bitrate enhancement.
type Parser struct {
	client          *httpx.Client
	apiBaseURL      string
	passportBaseURL string
	enableQRAuth    bool
	sessionStore    *SessionStore
	qrAuth          *qrAuthCoordinator
	hostHealth      *HostHealth

	wbiMu          sync.Mutex
	wbiMixinKey    string
	wbiExpiresAt   time.Time
	wbiLastAttempt time.Time
	wbiFailCount   int
	wbiGen         uint64
	wbiInFlight    chan struct{}

	ticketMu          sync.Mutex
	biliTicket        string
	ticketExpiresAt   time.Time
	ticketLastAttempt time.Time
	ticketFailCount   int
	ticketInFlight    chan struct{}

	spiMu          sync.Mutex
	spiBuvid3      string
	spiBuvid4      string
	spiExpiresAt   time.Time
	spiLastAttempt time.Time
	spiFailCount   int
	spiInFlight    chan struct{}
}

// New constructs a hermetic unified Bilibili Parser backed by client (or httpx.NewDefaultClient() if nil).
func New(client *httpx.Client) *Parser {
	return NewWithOptions(Options{Client: client})
}

// NewWithBaseURL constructs a Bilibili Parser targeting a custom API base URL (used in offline httptest suites).
func NewWithBaseURL(client *httpx.Client, apiBaseURL string) *Parser {
	return NewWithOptions(Options{
		Client:     client,
		APIBaseURL: apiBaseURL,
	})
}

// NewWithOptions constructs a Bilibili Parser with custom endpoints, QR login, and session persistence options.
func NewWithOptions(opts Options) *Parser {
	client := opts.Client
	if client == nil {
		client = httpx.NewDefaultClient()
	}
	apiBase := strings.TrimRight(strings.TrimSpace(opts.APIBaseURL), "/")
	if apiBase == "" {
		apiBase = defaultAPIBaseURL
	}
	passportBase := strings.TrimRight(strings.TrimSpace(opts.PassportBaseURL), "/")
	if passportBase == "" {
		passportBase = defaultPassportBaseURL
	}

	var store *SessionStore
	if opts.EnableQRAuth || strings.TrimSpace(opts.SessionDir) != "" {
		store = newSessionStore(opts.SessionDir)
	}
	var qrAuth *qrAuthCoordinator
	if opts.EnableQRAuth {
		qrAuth = newQRAuthCoordinator(client, apiBase, passportBase, store)
	}

	return &Parser{
		client:          client,
		apiBaseURL:      apiBase,
		passportBaseURL: passportBase,
		enableQRAuth:    opts.EnableQRAuth,
		sessionStore:    store,
		qrAuth:          qrAuth,
		hostHealth:      NewHostHealth(),
	}
}

// Close releases background timers held by active Bilibili QR-code login sessions.
func (p *Parser) Close() error {
	if p != nil && p.qrAuth != nil {
		return p.qrAuth.Close()
	}
	return nil
}

// SessionStore exposes the Bilibili Web SessionStore (nil when QR auth and SessionDir are disabled).
func (p *Parser) SessionStore() *SessionStore {
	if p == nil {
		return nil
	}
	return p.sessionStore
}

// CreateAuthQRCode starts a Bilibili Web QR-code login session via the native Passport HTTP API.
func (p *Parser) CreateAuthQRCode(ctx context.Context, site string) (any, error) {
	if p == nil || !p.enableQRAuth || p.qrAuth == nil {
		return nil, contract.ErrInternal("当前实例未启用哔哩哔哩扫码登录能力")
	}
	return p.qrAuth.CreateQRCode(ctx, site)
}

// GetAuthQRCodeStatus polls the active Bilibili QR-code login session and persists credentials upon confirmation.
func (p *Parser) GetAuthQRCodeStatus(ctx context.Context, sessionID string) (any, error) {
	if p == nil || !p.enableQRAuth || p.qrAuth == nil {
		return nil, contract.ErrInternal("当前实例未启用哔哩哔哩扫码登录能力")
	}
	return p.qrAuth.GetQRCodeStatus(ctx, sessionID)
}

// GetAuthQRCodeImage returns raw quiet-zone padded PNG bytes for an active Bilibili QR-code login session.
func (p *Parser) GetAuthQRCodeImage(sessionID string) ([]byte, error) {
	if p == nil || !p.enableQRAuth || p.qrAuth == nil {
		return nil, contract.ErrInternal("当前实例未启用哔哩哔哩扫码登录能力")
	}
	return p.qrAuth.GetQRCodeImage(sessionID)
}

// GetAuthSession returns non-sensitive metadata for the current authenticated Bilibili Web session.
func (p *Parser) GetAuthSession() any {
	if p == nil || p.sessionStore == nil {
		return AuthSessionInfo{
			Scopes:           []string{},
			CookieNames:      []string{},
			BrowserAvailable: true,
		}
	}
	return p.sessionStore.Info()
}

// LogoutAuthSession cancels active QR sessions and clears both in-memory and disk persisted Bilibili credentials.
func (p *Parser) LogoutAuthSession() error {
	if p == nil {
		return nil
	}
	if p.qrAuth != nil {
		return p.qrAuth.Logout()
	}
	if p.sessionStore != nil {
		return p.sessionStore.Clear()
	}
	return nil
}

func (p *Parser) resolveCookieForURL(targetURL string, req *registry.ParseRequest) string {
	var reqCookie string
	if req != nil {
		reqCookie = req.Cookie
	}
	var store *SessionStore
	if p != nil {
		store = p.sessionStore
	}
	return ResolveBilibiliCookieHeader(targetURL, reqCookie, store, os.Getenv("BILIBILI_COOKIE"))
}

// Info returns Bilibili platform metadata and routing rules.
func (p *Parser) Info() registry.PlatformInfo {
	return registry.PlatformInfo{
		Name:           "bilibili",
		Label:          "哔哩哔哩",
		Domains:        shareurl.PlatformHosts("bilibili"),
		RequiresCookie: false,
		SupportedTypes: []string{contract.MediaTypeVideo},
	}
}

func hasAuthenticatedSessData(cookie string) bool {
	jar := parseBiliSafeCookies(cookie)
	for k, v := range jar.values {
		if strings.EqualFold(k, "SESSDATA") && v != "" && !isBiliCookieTombstone(v) && isValidBiliCookieToken("SESSDATA", v) {
			return true
		}
	}
	return false
}

// Parse resolves Bilibili UGC videos, multi-P, ugc_season, festival, Bangumi/PGC, Cheese courses,
// favlists, collections/series, and UP space URLs/IDs into strict 3.0 MediaData.
func (p *Parser) Parse(ctx context.Context, req *registry.ParseRequest) (*registry.ParseResult, error) {
	if req == nil {
		return nil, contract.ErrBadRequest("链接不能为空")
	}

	target, err := p.resolveBiliTarget(ctx, req)
	if err != nil {
		return nil, err
	}

	baseCookie := p.resolveCookieForURL(p.apiBaseURL+"/x/web-interface/view", req)
	hasAuthCookie := hasAuthenticatedSessData(baseCookie)
	return p.parseResolvedTarget(ctx, req, target, baseCookie, hasAuthCookie, true)
}

func (p *Parser) parseResolvedTarget(
	ctx context.Context,
	req *registry.ParseRequest,
	target *parsedBiliTarget,
	baseCookie string,
	hasAuthCookie bool,
	allowRedirect bool,
) (*registry.ParseResult, error) {
	switch target.kind {
	case ContentTypeUGC:
		return p.parseUGC(ctx, req, target, baseCookie, hasAuthCookie, allowRedirect)
	case ContentTypeBangumi:
		return p.parseBangumi(ctx, req, target, baseCookie, hasAuthCookie)
	case ContentTypeCheese:
		return p.parseCheese(ctx, req, target, baseCookie, hasAuthCookie)
	case ContentTypeFavlist, ContentTypeSeasonList, ContentTypeSeriesList, ContentTypeSpace:
		return p.parseCollection(ctx, req, target, baseCookie, hasAuthCookie, allowRedirect)
	default:
		return nil, contract.ErrBadRequest("无效的哔哩哔哩视频链接或标识")
	}
}

func (p *Parser) fetchUGCView(ctx context.Context, target *parsedBiliTarget, baseCookie string) (*biliViewData, string, error) {
	if target.bvid == "" && target.aid == "" {
		return nil, baseCookie, contract.ErrBadRequest("无效的哔哩哔哩视频链接或BV/av号")
	}
	viewQ := url.Values{}
	if target.bvid != "" {
		viewQ.Set("bvid", target.bvid)
	} else {
		viewQ.Set("aid", target.aid)
	}
	viewEndpoint := p.apiBaseURL + "/x/web-interface/view?" + viewQ.Encode()

	var viewResp biliViewResponse
	activeCookie, status, err := p.biliGetJSON(ctx, viewEndpoint, baseCookie, &viewResp)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, activeCookie, contract.WrapError(contract.CodeGatewayTimeout, "哔哩哔哩接口请求超时", err)
		}
		return nil, activeCookie, contract.WrapError(contract.CodeInternalError, "哔哩哔哩详情接口请求失败", err)
	}
	if status == http.StatusPreconditionFailed || viewResp.Code == -412 || viewResp.Code == -352 {
		return nil, activeCookie, contract.ErrTooManyRequests("触发哔哩哔哩风控限制，请稍后重试、完成扫码登录或配置 BILIBILI_COOKIE")
	}
	if viewResp.Code != 0 || viewResp.Data == nil {
		return nil, activeCookie, mapBiliAPIError(viewResp.Code, viewResp.Message)
	}
	return viewResp.Data, activeCookie, nil
}

func selectUGCPage(vd *biliViewData, pageNum int) (biliPage, error) {
	if pageNum <= 0 {
		pageNum = 1
	}
	pages := vd.Pages
	var selectedPage biliPage
	if len(pages) > 0 {
		if pageNum > len(pages) {
			return biliPage{}, contract.ErrBadRequest(fmt.Sprintf("请求的分P不存在（共 %d P，请求第 %d P）", len(pages), pageNum))
		}
		selectedPage = pages[pageNum-1]
	} else {
		selectedPage = biliPage{
			Cid:       vd.Cid,
			Page:      1,
			Part:      vd.Title,
			Duration:  vd.Duration,
			Dimension: vd.Dimension,
		}
	}
	if selectedPage.Cid <= 0 {
		return biliPage{}, contract.ErrNotFound("未获取到有效的视频分集 CID")
	}
	return selectedPage, nil
}

func (p *Parser) parseUGC(
	ctx context.Context,
	req *registry.ParseRequest,
	target *parsedBiliTarget,
	baseCookie string,
	hasAuthCookie bool,
	allowRedirect bool,
) (*registry.ParseResult, error) {
	if target.page <= 0 {
		target.page = 1
	}
	vd, activeCookie, err := p.fetchUGCView(ctx, target, baseCookie)
	if err != nil {
		return nil, err
	}

	// Follow UGC redirect_url (e.g. anime video redirecting to /bangumi/play/ep...).
	if allowRedirect {
		if redirTarget := parseRedirectTarget(vd.RedirectURL); redirTarget != nil {
			return p.parseResolvedTarget(ctx, req, redirTarget, activeCookie, hasAuthCookie, false)
		}
	}

	selectedPage, err := selectUGCPage(vd, target.page)
	if err != nil {
		return nil, err
	}

	requestedQN, explicitQN := resolveTargetQNWithExplicit(req, hasAuthCookie)
	preferredCodec := normalizePreferredCodec(req.Param("codec", ""))
	preferFormat := strings.ToLower(strings.TrimSpace(firstNonEmpty(req.Param("format", ""), req.Param("stream_mode", ""))))
	wantDASH := preferFormat == "dash" || (preferFormat != "mp4" && preferFormat != "durl" && preferFormat != "progressive" && hasAuthCookie)
	initialQN := requestedQN
	if wantDASH && hasAuthCookie {
		initialQN = 127
	}
	playData, err := p.fetchUGCPlayData(ctx, req, vd, target, selectedPage.Cid, activeCookie, hasAuthCookie, initialQN, requestedQN, explicitQN)
	if err != nil {
		return nil, err
	}

	media, ok := buildBilibiliMedia(vd, selectedPage, target.page, playData, requestedQN, explicitQN, preferredCodec, hasAuthCookie)
	if !ok || media == nil {
		return nil, contract.ErrNotFound("无法获取哔哩哔哩视频直链")
	}
	media.Normalize()
	return registry.NewMediaResult(media), nil
}

func (p *Parser) parseBangumi(
	ctx context.Context,
	req *registry.ParseRequest,
	target *parsedBiliTarget,
	baseCookie string,
	hasAuthCookie bool,
) (*registry.ParseResult, error) {
	sr, activeCookie, err := p.fetchBangumiSeason(ctx, target, baseCookie)
	if err != nil {
		return nil, err
	}
	rawEps, unifiedEps := flattenBangumiEpisodes(sr)
	ep, pageIdx, err := selectBangumiEpisode(rawEps, target)
	if err != nil {
		return nil, err
	}

	requestedQN, explicitQN := resolveTargetQNWithExplicit(req, hasAuthCookie)
	preferredCodec := normalizePreferredCodec(req.Param("codec", ""))
	preferFormat := strings.ToLower(strings.TrimSpace(firstNonEmpty(req.Param("format", ""), req.Param("stream_mode", ""))))
	wantDASH := preferFormat != "mp4" && preferFormat != "durl" && preferFormat != "progressive"
	initialQN := requestedQN
	if wantDASH && hasAuthCookie {
		initialQN = 127
	}
	pd, err := p.fetchBangumiPlayData(ctx, ep, activeCookie, initialQN, requestedQN, explicitQN, preferFormat)
	if err != nil {
		return nil, err
	}

	media, ok := buildBangumiMedia(sr, ep, pageIdx, len(rawEps), unifiedEps, pd, requestedQN, explicitQN, preferredCodec, hasAuthCookie)
	if !ok || media == nil {
		return nil, contract.ErrNotFound("无法获取哔哩哔哩番剧视频直链")
	}
	media.Normalize()
	return registry.NewMediaResult(media), nil
}

func (p *Parser) parseCheese(
	ctx context.Context,
	req *registry.ParseRequest,
	target *parsedBiliTarget,
	baseCookie string,
	hasAuthCookie bool,
) (*registry.ParseResult, error) {
	cs, activeCookie, err := p.fetchCheeseSeason(ctx, target, baseCookie)
	if err != nil {
		return nil, err
	}
	unifiedEps := flattenCheeseEpisodes(cs)
	ep, pageIdx, err := selectCheeseEpisode(cs, target)
	if err != nil {
		return nil, err
	}

	requestedQN, explicitQN := resolveTargetQNWithExplicit(req, hasAuthCookie)
	preferredCodec := normalizePreferredCodec(req.Param("codec", ""))
	preferFormat := strings.ToLower(strings.TrimSpace(firstNonEmpty(req.Param("format", ""), req.Param("stream_mode", ""))))
	wantDASH := preferFormat != "mp4" && preferFormat != "durl" && preferFormat != "progressive"
	initialQN := requestedQN
	if wantDASH && hasAuthCookie {
		initialQN = 127
	}
	pd, err := p.fetchCheesePlayData(ctx, ep, activeCookie, initialQN, requestedQN, explicitQN, preferFormat)
	if err != nil {
		return nil, err
	}

	media, ok := buildCheeseMedia(cs, ep, pageIdx, unifiedEps, pd, requestedQN, explicitQN, preferredCodec, hasAuthCookie)
	if !ok || media == nil {
		return nil, contract.ErrNotFound("无法获取哔哩哔哩课程视频直链")
	}
	media.Normalize()
	return registry.NewMediaResult(media), nil
}

func (p *Parser) parseCollection(
	ctx context.Context,
	req *registry.ParseRequest,
	target *parsedBiliTarget,
	baseCookie string,
	hasAuthCookie bool,
	allowRedirect bool,
) (*registry.ParseResult, error) {
	col, err := p.expandNonUGCTarget(ctx, target, baseCookie, max(1, target.collectionPage), target.pageSize)
	if err != nil {
		return nil, err
	}
	epTarget, err := pickCollectionTargetEpisode(target, col)
	if err != nil {
		return nil, err
	}
	res, err := p.parseUGC(ctx, req, epTarget, baseCookie, hasAuthCookie, allowRedirect)
	if err != nil {
		return nil, err
	}
	if res != nil && res.Media != nil {
		res.Media.Extra["content_type"] = string(col.ContentType)
		res.Media.Extra["episodes"] = col.Episodes
		res.Media.Extra["collection"] = map[string]any{
			"id":        col.ID,
			"title":     col.Title,
			"cover":     col.Cover,
			"author":    col.Author,
			"author_id": col.AuthorID,
			"page":      col.Page,
			"page_size": col.PageSize,
			"total":     col.Total,
			"has_more":  col.HasMore,
		}
		res.Media.Extra["has_more"] = col.HasMore
		res.Media.Extra["total_episodes"] = col.Total
	}
	return res, nil
}

func (p *Parser) fetchUGCPlayData(
	ctx context.Context,
	req *registry.ParseRequest,
	vd *biliViewData,
	target *parsedBiliTarget,
	cid int64,
	activeCookie string,
	hasAuthCookie bool,
	initialQN int,
	targetQN int,
	explicitQN bool,
) (*biliPlayData, error) {
	preferFormat := strings.ToLower(strings.TrimSpace(firstNonEmpty(req.Param("format", ""), req.Param("stream_mode", ""))))
	wantDASH := preferFormat == "dash" || (preferFormat != "mp4" && preferFormat != "durl" && preferFormat != "progressive" && hasAuthCookie)

	playCookie := appendPlayURLPreferenceCookies(activeCookie)

	buildBaseQuery := func(qn int, dashMode bool) url.Values {
		q := url.Values{}
		q.Set("otype", "json")
		q.Set("fnver", "0")
		q.Set("qn", strconv.Itoa(qn))
		q.Set("cid", strconv.FormatInt(cid, 10))
		if vd.Bvid != "" {
			q.Set("bvid", vd.Bvid)
		} else if vd.Aid > 0 {
			q.Set("aid", strconv.FormatInt(vd.Aid, 10))
		} else if target.bvid != "" {
			q.Set("bvid", target.bvid)
		} else {
			q.Set("aid", target.aid)
		}
		if dashMode {
			q.Set("fnval", "4048")
			q.Set("fourk", "1")
		} else {
			q.Set("fnval", "1")
			q.Set("player", "3")
			q.Set("platform", "html5")
			q.Set("high_quality", "1")
		}
		return q
	}

	fetchOnce := func(endpoint string) (*biliPlayResponse, int, error) {
		var resp biliPlayResponse
		_, status, err := p.biliGetJSON(ctx, endpoint, playCookie, &resp)
		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				return nil, status, contract.WrapError(contract.CodeGatewayTimeout, "哔哩哔哩播放地址请求超时", err)
			}
			return nil, status, contract.WrapError(contract.CodeInternalError, "哔哩哔哩播放地址获取失败", err)
		}
		if status == http.StatusPreconditionFailed || resp.Code == -412 || resp.Code == -352 {
			return nil, status, contract.ErrTooManyRequests("触发哔哩哔哩风控限制，请稍后重试、完成扫码登录或配置 BILIBILI_COOKIE")
		}
		if resp.Data != nil && resp.Data.IsDRM {
			return nil, status, contract.ErrBadRequest("该视频受 DRM 版权保护，暂不支持解析下载")
		}
		return &resp, status, nil
	}

	fetchDASHWithQN := func(qn int) (*biliPlayData, *biliPlayResponse, error) {
		dashQ := buildBaseQuery(qn, true)

		// 1. Prefer official WBI-signed `/x/player/wbi/playurl` when WBI keys are available.
		// On `-403` / HTTP 403 (expired WBI key), invalidate the failed key and retry once with a refreshed key.
		for attempt := 0; attempt < 2; attempt++ {
			mixinKey := p.getWBIMixinKey(ctx, activeCookie)
			if mixinKey == "" {
				break
			}
			wbiEndpoint := p.apiBaseURL + "/x/player/wbi/playurl?" + signWBIQuery(dashQ, mixinKey, time.Now())
			wbiResp, wbiStatus, wbiErr := fetchOnce(wbiEndpoint)
			if wbiErr != nil {
				var appErr *contract.AppError
				if errors.As(wbiErr, &appErr) && (appErr.Code == contract.CodeTooManyRequests || appErr.Code == contract.CodeGatewayTimeout || appErr.Code == contract.CodeBadRequest) {
					return nil, nil, wbiErr
				}
				break
			}
			if wbiStatus >= 200 && wbiStatus < 300 && wbiResp.Code == 0 && hasPlayableStream(wbiResp.Data) {
				return wbiResp.Data, wbiResp, nil
			}
			if wbiResp != nil && (wbiResp.Code == -403 || wbiStatus == http.StatusForbidden) {
				p.invalidateWBIMixinKey(mixinKey)
				if attempt == 0 {
					continue
				}
			}
			break
		}

		// 2. Fallback to unsigned `/x/player/playurl` with DASH flags (preserves offline test compatibility).
		fallbackQN := qn
		if qn == 127 && targetQN > 0 && !explicitQN {
			fallbackQN = targetQN
		}
		fallbackQ := buildBaseQuery(fallbackQN, true)
		dashResp, dashStatus, err := fetchOnce(p.apiBaseURL + "/x/player/playurl?" + fallbackQ.Encode())
		if err != nil {
			return nil, nil, err
		}
		if dashStatus >= 200 && dashStatus < 300 && dashResp.Code == 0 && hasPlayableStream(dashResp.Data) {
			return dashResp.Data, dashResp, nil
		}
		return nil, dashResp, nil
	}

	if wantDASH {
		pd, dashResp, err := fetchDASHWithQN(initialQN)
		if err != nil {
			return nil, err
		}
		if pd != nil {
			// On-demand second playurl(qn=targetQN) supplement for re-transcoded videos whose initial
			// high-qn DASH response omits lower advertised eligible tiers.
			if explicitQN && targetQN > 0 && targetQN != initialQN &&
				targetQN <= highestDashVideoID(pd) && !hasDashVideoQN(pd, targetQN) && isQNAdvertised(pd, targetQN) {
				if sup, _, supErr := fetchDASHWithQN(targetQN); supErr == nil && sup != nil {
					mergeSupplementPlayData(pd, sup)
				}
			}
			return pd, nil
		}
		if dashResp != nil && dashResp.Code != 0 && preferFormat == "dash" {
			return nil, mapBiliAPIError(dashResp.Code, dashResp.Message)
		}
	}

	// 3. Progressive MP4 (`fnval=1&platform=html5&high_quality=1`): primary path for guest requests and fallback for DASH.
	progQ := buildBaseQuery(targetQN, false)
	progResp, _, err := fetchOnce(p.apiBaseURL + "/x/player/playurl?" + progQ.Encode())
	if err != nil {
		return nil, err
	}
	if progResp.Code != 0 || progResp.Data == nil {
		return nil, mapBiliAPIError(progResp.Code, progResp.Message)
	}
	return progResp.Data, nil
}

func extractInputURL(req *registry.ParseRequest) (rawURL string, invalidScheme bool) {
	if req == nil {
		return "", false
	}
	if raw := strings.TrimSpace(req.URL); raw != "" {
		lower := strings.ToLower(raw)
		if (strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://")) && !strings.ContainsAny(raw, " \t\r\n") {
			return raw, false
		}
		if u, ok := httpx.ExtractURL(raw); ok {
			return u, false
		}
		if strings.Contains(raw, "://") {
			return "", true
		}
		if bare, ok := shareurl.ExtractBareURL(raw, "bilibili"); ok && bare != nil {
			return bare.URL, false
		}
	}
	if rawText := strings.TrimSpace(req.RawText); rawText != "" {
		if u, ok := httpx.ExtractURL(rawText); ok {
			return u, false
		}
		if bare, ok := shareurl.ExtractBareURL(rawText, "bilibili"); ok && bare != nil {
			return bare.URL, false
		}
	}
	return "", false
}

func isBadShareURLError(err error) bool {
	return errors.Is(err, shareurl.ErrInvalidURL) ||
		errors.Is(err, shareurl.ErrUnsupportedHost) ||
		errors.Is(err, shareurl.ErrPlatformMismatch) ||
		errors.Is(err, shareurl.ErrInvalidShortPath) ||
		errors.Is(err, shareurl.ErrRedirectLoop) ||
		errors.Is(err, shareurl.ErrTooManyHops) ||
		errors.Is(err, shareurl.ErrMultipleLocations) ||
		errors.Is(err, shareurl.ErrNotRedirect)
}

func resolveExplicitPage(req *registry.ParseRequest) int {
	if req == nil {
		return 0
	}
	if req.Page > 0 {
		return req.Page
	}
	for _, key := range []string{"p", "page"} {
		if v := req.Param(key, ""); v != "" {
			if n, err := strconv.Atoi(v); err == nil && n > 0 {
				return n
			}
		}
	}
	return 0
}

func extractPageFromURL(rawURL string) int {
	u, err := url.Parse(rawURL)
	if err != nil {
		return 0
	}
	if pStr := strings.TrimSpace(u.Query().Get("p")); pStr != "" {
		if n, convErr := strconv.Atoi(pStr); convErr == nil && n > 0 {
			return n
		}
	}
	return 0
}

func extractIDFromParsedURL(u *url.URL) (bvid, aid string) {
	if u == nil {
		return "", ""
	}
	q := u.Query()
	if bv := matchBVID(q.Get("bvid")); bv != "" {
		return bv, ""
	}
	if av := strings.TrimSpace(q.Get("aid")); rePositiveDigitsID.MatchString(av) {
		return "", av
	}
	if u.Path != u.EscapedPath() {
		return "", ""
	}
	if m := reVideoPathID.FindStringSubmatch(u.Path); len(m) == 2 {
		token := m[1]
		if len(token) == 12 && strings.EqualFold(token[:2], "BV") {
			return "BV" + token[2:], ""
		}
		if len(token) > 2 && strings.EqualFold(token[:2], "av") {
			return "", token[2:]
		}
	}
	return "", ""
}

func parseBareIdentifier(text string) (bvid, aid string) {
	s := strings.TrimSpace(text)
	if s == "" {
		return "", ""
	}
	if bv := matchBVID(s); bv != "" {
		return bv, ""
	}
	if m := reBareAVID.FindStringSubmatch(s); len(m) == 2 {
		return "", m[1]
	}
	return "", ""
}

func matchBVID(text string) string {
	s := strings.TrimSpace(text)
	if !reExactBVID.MatchString(s) {
		return ""
	}
	// Canonicalize prefix to uppercase "BV" while preserving exact case of the 10 Base58 characters.
	return "BV" + s[2:]
}

func resolveTargetQN(req *registry.ParseRequest, hasAuthCookie bool) int {
	qn, _ := resolveTargetQNWithExplicit(req, hasAuthCookie)
	return qn
}

func resolveTargetQNWithExplicit(req *registry.ParseRequest, hasAuthCookie bool) (qn int, explicit bool) {
	raw := ""
	if req != nil {
		raw = strings.ToLower(strings.TrimSpace(firstNonEmpty(req.Quality, req.Param("qn", ""))))
	}
	switch raw {
	case "127", "8k":
		return 127, true
	case "126", "dolby", "dolby_vision", "dolby vision":
		return 126, true
	case "125", "hdr":
		return 125, true
	case "122", "4ksdr", "4k_sdr", "4k sdr", "4k-sdr":
		return 122, true
	case "120", "4k", "2160p":
		return 120, true
	case "116", "1080p60":
		return 116, true
	case "112", "1080p+", "high":
		return 112, true
	case "100", "ai", "ai_repair":
		return 100, true
	case "original":
		// "original" asks for the highest unlocked tier rather than clamping to 112.
		return 127, false
	case "80", "1080p":
		return 80, true
	case "74", "720p60":
		return 74, true
	case "64", "720p":
		return 64, true
	case "32", "480p":
		return 32, true
	case "16", "360p":
		return 16, true
	case "6", "240p":
		return 6, true
	}
	if n, err := strconv.Atoi(raw); err == nil && n > 0 {
		return n, true
	}
	if hasAuthCookie {
		return 112, false
	}
	return 80, false
}

func normalizePreferredCodec(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "h264", "avc", "avc1":
		return "h264"
	case "h265", "hevc", "hev1", "hvc1":
		return "h265"
	case "av1", "av01":
		return "av1"
	default:
		return ""
	}
}

// biliGetJSON performs a Bilibili API GET with ensured buvid3 (plus cached bili_ticket when available)
// and automatically retries once using real buvid3/buvid4 from `/x/frontend/finger/spi` and best-effort
// `bili_ticket` from `GenWebTicket` if datacenter risk-control (412 / -352 / -412) triggers.
func (p *Parser) biliGetJSON(ctx context.Context, endpoint, baseCookie string, dst any) (usedCookie string, status int, err error) {
	cookie := p.applyCachedOrDefaultBuvidCookie(baseCookie)
	if tok := p.cachedBiliTicket(); tok != "" {
		cookie = appendBiliTicketCookie(cookie, tok)
	}
	body, status, err := p.doBiliGet(ctx, endpoint, cookie)
	if err != nil {
		return cookie, status, err
	}

	if status == http.StatusPreconditionFailed || isBiliRiskBody(body) {
		retriedCookie := cookie
		changed := false
		if realCookie := p.fetchRealBuvidCookie(ctx, retriedCookie); realCookie != "" && realCookie != retriedCookie {
			retriedCookie = realCookie
			changed = true
		}
		if tok := p.EnsureBiliTicket(ctx, retriedCookie); tok != "" {
			next := appendBiliTicketCookie(retriedCookie, tok)
			if next != retriedCookie {
				retriedCookie = next
				changed = true
			}
		}
		if changed {
			cookie = retriedCookie
			body, status, err = p.doBiliGet(ctx, endpoint, cookie)
			if err != nil {
				return cookie, status, err
			}
		}
	}

	if err := json.Unmarshal(body, dst); err != nil {
		return cookie, status, err
	}
	return cookie, status, nil
}

func (p *Parser) doBiliGet(ctx context.Context, endpoint, cookie string) ([]byte, int, error) {
	headers := map[string]string{
		"User-Agent": httpx.DesktopUA,
		"Accept":     "application/json, text/plain, */*",
		"Referer":    "https://www.bilibili.com/",
		"Origin":     "https://www.bilibili.com",
	}
	if cookie != "" && shareurl.AllowsCredentials("bilibili", endpoint) {
		headers["Cookie"] = cookie
	}
	body, status, _, err := p.client.GetBytes(ctx, endpoint, headers, p.client.MaxBodyBytes())
	return body, status, err
}

func isBiliRiskBody(body []byte) bool {
	var probe struct {
		Code int `json:"code"`
	}
	if err := json.Unmarshal(body, &probe); err != nil {
		return false
	}
	return probe.Code == -352 || probe.Code == -412
}

func (p *Parser) cachedRealBuvid() (b3, b4 string) {
	if p == nil {
		return "", ""
	}
	p.spiMu.Lock()
	defer p.spiMu.Unlock()
	if p.spiBuvid3 != "" && time.Now().Before(p.spiExpiresAt) {
		return p.spiBuvid3, p.spiBuvid4
	}
	return "", ""
}

func (p *Parser) applyCachedOrDefaultBuvidCookie(cookie string) string {
	cookie = strings.Trim(cookie, " ;\t\r\n")
	if reHasBuvid3.MatchString(cookie) {
		return cookie
	}
	if b3, b4 := p.cachedRealBuvid(); b3 != "" {
		var parts []string
		if cookie != "" {
			parts = append(parts, cookie)
		}
		parts = append(parts, "buvid3="+b3)
		if b4 != "" && !reHasBuvid4.MatchString(cookie) {
			parts = append(parts, "buvid4="+b4)
		}
		return strings.Join(parts, "; ")
	}
	return ensureBuvidCookie(cookie)
}

func (p *Parser) ensureRealBuvid(ctx context.Context) (string, string) {
	if p == nil || p.client == nil {
		return "", ""
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return "", ""
	}

	for {
		p.spiMu.Lock()
		now := time.Now()
		if p.spiBuvid3 != "" && now.Before(p.spiExpiresAt) {
			b3, b4 := p.spiBuvid3, p.spiBuvid4
			p.spiMu.Unlock()
			return b3, b4
		}
		if p.spiInFlight != nil {
			ch := p.spiInFlight
			p.spiMu.Unlock()
			select {
			case <-ch:
				continue
			case <-ctx.Done():
				return "", ""
			}
		}
		if p.spiFailCount >= 2 && !p.spiLastAttempt.IsZero() && now.Sub(p.spiLastAttempt) < buvidFailCooldown {
			p.spiMu.Unlock()
			return "", ""
		}

		ch := make(chan struct{})
		p.spiInFlight = ch
		p.spiMu.Unlock()

		bgCtx := context.WithoutCancel(ctx)
		go func() {
			b3, b4 := p.fetchRealBuvidRemote(bgCtx)

			p.spiMu.Lock()
			if b3 != "" {
				p.spiBuvid3 = b3
				p.spiBuvid4 = b4
				p.spiExpiresAt = time.Now().Add(buvidCacheTTL)
				p.spiFailCount = 0
				p.spiLastAttempt = time.Time{}
			} else {
				p.spiFailCount++
				p.spiLastAttempt = time.Now()
			}
			p.spiInFlight = nil
			close(ch)
			p.spiMu.Unlock()
		}()

		select {
		case <-ch:
			return p.cachedRealBuvid()
		case <-ctx.Done():
			return "", ""
		}
	}
}

func (p *Parser) fetchRealBuvidRemote(ctx context.Context) (string, string) {
	spiCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()

	spiURL := p.apiBaseURL + "/x/frontend/finger/spi"
	body, status, err := p.doBiliGet(spiCtx, spiURL, "")
	if err != nil || status < 200 || status >= 300 {
		return "", ""
	}
	var spi struct {
		Code int `json:"code"`
		Data struct {
			B3 string `json:"b_3"`
			B4 string `json:"b_4"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &spi); err != nil {
		return "", ""
	}
	b3 := unquoteCookieValue(spi.Data.B3)
	b4 := unquoteCookieValue(spi.Data.B4)
	if isBiliCookieTombstone(b3) || !isValidBiliCookieToken("buvid3", b3) {
		return "", ""
	}
	if isBiliCookieTombstone(b4) || !isValidBiliCookieToken("buvid4", b4) {
		b4 = ""
	}
	return b3, b4
}

func (p *Parser) fetchRealBuvidCookie(ctx context.Context, baseCookie string) string {
	b3, b4 := p.ensureRealBuvid(ctx)
	if b3 == "" {
		return ""
	}
	cleaned := strings.Trim(reStripBuvid.ReplaceAllString(baseCookie, ""), " ;\t\r\n")
	var parts []string
	if cleaned != "" {
		parts = append(parts, cleaned)
	}
	parts = append(parts, "buvid3="+b3)
	if b4 != "" {
		parts = append(parts, "buvid4="+b4)
	}
	return strings.Join(parts, "; ")
}

func ensureBuvidCookie(cookie string) string {
	cookie = strings.Trim(cookie, " ;\t\r\n")
	if reHasBuvid3.MatchString(cookie) {
		return cookie
	}
	buvid := randomBuvid3()
	if cookie == "" {
		return "buvid3=" + buvid
	}
	return cookie + "; buvid3=" + buvid
}

func randomBuvid3() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("%08X-%04X-%04X-%04X-%012Xinfoc",
		uint32(b[0])<<24|uint32(b[1])<<16|uint32(b[2])<<8|uint32(b[3]),
		uint16(b[4])<<8|uint16(b[5]),
		uint16(b[6])<<8|uint16(b[7]),
		uint16(b[8])<<8|uint16(b[9]),
		uint64(b[10])<<40|uint64(b[11])<<32|uint64(b[12])<<24|uint64(b[13])<<16|uint64(b[14])<<8|uint64(b[15]),
	)
}

func mapBiliAPIError(code int, message string) *contract.AppError {
	msg := strings.TrimSpace(message)
	switch code {
	case -400:
		if msg == "" {
			msg = "哔哩哔哩请求参数错误"
		}
		return contract.ErrBadRequest(msg)
	case -403, -404, 62002, 62004, 62012:
		if msg == "" {
			msg = "未找到该哔哩哔哩视频或稿件不可见"
		}
		return contract.ErrNotFound(msg)
	case -412, -352:
		return contract.ErrTooManyRequests("触发哔哩哔哩风控限制，请稍后重试")
	default:
		if msg == "" {
			msg = "哔哩哔哩解析失败"
		}
		return contract.ErrInternal(msg)
	}
}

type biliViewResponse struct {
	Code    int           `json:"code"`
	Message string        `json:"message"`
	Data    *biliViewData `json:"data"`
}

type biliViewData struct {
	Bvid        string         `json:"bvid"`
	Aid         int64          `json:"aid"`
	Videos      int            `json:"videos"`
	Pic         string         `json:"pic"`
	Title       string         `json:"title"`
	Pubdate     int64          `json:"pubdate"`
	Ctime       int64          `json:"ctime"`
	Desc        string         `json:"desc"`
	Duration    int64          `json:"duration"`
	Cid         int64          `json:"cid"`
	RedirectURL string         `json:"redirect_url"`
	Dimension   biliDimension  `json:"dimension"`
	Owner       biliOwner      `json:"owner"`
	Stat        *biliStat      `json:"stat"`
	Pages       []biliPage     `json:"pages"`
	SeasonID    int64          `json:"season_id"`
	UgcSeason   *biliUgcSeason `json:"ugc_season"`
}

type biliDimension struct {
	Width  int `json:"width"`
	Height int `json:"height"`
}

type biliOwner struct {
	Mid  int64  `json:"mid"`
	Name string `json:"name"`
	Face string `json:"face"`
}

type biliStat struct {
	View     *int64 `json:"view"`
	Danmaku  *int64 `json:"danmaku"`
	Reply    *int64 `json:"reply"`
	Favorite *int64 `json:"favorite"`
	Coin     *int64 `json:"coin"`
	Share    *int64 `json:"share"`
	Like     *int64 `json:"like"`
}

type biliPage struct {
	Cid       int64         `json:"cid"`
	Page      int           `json:"page"`
	Part      string        `json:"part"`
	Duration  int64         `json:"duration"`
	Dimension biliDimension `json:"dimension"`
}

type biliUgcSeason struct {
	ID       int64               `json:"id"`
	Title    string              `json:"title"`
	Cover    string              `json:"cover"`
	Intro    string              `json:"intro"`
	EpCount  int                 `json:"ep_count"`
	Sections []biliSeasonSection `json:"sections"`
}

type biliSeasonSection struct {
	ID       int64               `json:"id"`
	Title    string              `json:"title"`
	Episodes []biliSeasonEpisode `json:"episodes"`
}

type biliSeasonEpisode struct {
	ID    int64    `json:"id"`
	Aid   int64    `json:"aid"`
	Bvid  string   `json:"bvid"`
	Cid   int64    `json:"cid"`
	Title string   `json:"title"`
	Page  biliPage `json:"page"`
}

type biliPlayResponse struct {
	Code    int           `json:"code"`
	Message string        `json:"message"`
	Data    *biliPlayData `json:"data"`
}

type biliPlayData struct {
	Quality           int                 `json:"quality"`
	Format            string              `json:"format"`
	Timelength        int64               `json:"timelength"`
	IsPreview         int                 `json:"is_preview"`
	IsDRM             bool                `json:"is_drm"`
	AcceptQuality     []int               `json:"accept_quality"`
	AcceptDescription []string            `json:"accept_description"`
	SupportFormats    []biliSupportFormat `json:"support_formats"`
	Durl              []biliDurl          `json:"durl"`
	Dash              *biliDash           `json:"dash"`
}

type biliDurl struct {
	Order     int      `json:"order"`
	Length    int64    `json:"length"`
	Size      int64    `json:"size"`
	URL       string   `json:"url"`
	BackupURL []string `json:"backup_url"`
}

type biliDash struct {
	Duration int64            `json:"duration"`
	Video    []biliDashStream `json:"video"`
	Audio    []biliDashStream `json:"audio"`
	Dolby    *biliDashDolby   `json:"dolby"`
	Flac     *biliDashFlac    `json:"flac"`
}

type biliDashDolby struct {
	Type  int              `json:"type"`
	Audio []biliDashStream `json:"audio"`
}

type biliDashFlac struct {
	Display bool            `json:"display"`
	Audio   *biliDashStream `json:"audio"`
}

type biliDashStream struct {
	ID         int      `json:"id"`
	BaseURL    string   `json:"baseUrl"`
	BaseURL2   string   `json:"base_url"`
	BackupURL  []string `json:"backupUrl"`
	Backup2    []string `json:"backup_url"`
	Bandwidth  int64    `json:"bandwidth"`
	Codecs     string   `json:"codecs"`
	Width      int      `json:"width"`
	Height     int      `json:"height"`
	FrameRate  string   `json:"frameRate"`
	FrameRate2 string   `json:"frame_rate"`
	CodecID    int      `json:"codecid"`
}

// DashAudioMeta represents a Bilibili DASH audio track under `extra.dash_audio`.
type DashAudioMeta struct {
	ID        int      `json:"id"`
	Label     string   `json:"label"`
	URL       string   `json:"url"`
	BackupURL []string `json:"backup_url,omitempty"`
	Bandwidth int64    `json:"bandwidth,omitempty"`
	Codec     string   `json:"codec,omitempty"`
	Format    string   `json:"format"`
}

// EpisodeMeta represents an episode in multi-P `extra.pages`.
type EpisodeMeta struct {
	Index          int    `json:"index"`
	Page           int    `json:"page"`
	Cid            string `json:"cid"`
	Title          string `json:"title"`
	Duration       int64  `json:"duration"`
	DurationFormat string `json:"duration_format"`
	Width          int    `json:"width,omitempty"`
	Height         int    `json:"height,omitempty"`
}

// SeasonMeta represents structured Bilibili UGC collection metadata under `extra.season`.
type SeasonMeta struct {
	ID       string              `json:"id"`
	Title    string              `json:"title"`
	Cover    string              `json:"cover,omitempty"`
	Intro    string              `json:"intro,omitempty"`
	EpCount  int                 `json:"ep_count"`
	Episodes []SeasonEpisodeMeta `json:"episodes,omitempty"`
}

// SeasonEpisodeMeta represents a single work inside a Bilibili UGC collection.
type SeasonEpisodeMeta struct {
	Section        string `json:"section,omitempty"`
	Bvid           string `json:"bvid"`
	Aid            string `json:"aid"`
	Cid            string `json:"cid"`
	Title          string `json:"title"`
	Duration       int64  `json:"duration"`
	DurationFormat string `json:"duration_format"`
}

func buildBilibiliMedia(vd *biliViewData, selectedPage biliPage, pageIndex int, pd *biliPlayData, targetQN int, explicitQN bool, preferredCodec string, hasAuthCookie bool) (*contract.MediaData, bool) {
	primaryURL, qualityLabel, size, durationSec, backups, dashVideos, audioTracks, streamMode := extractPlayStreams(pd, selectedPage.Dimension, targetQN, explicitQN, preferredCodec)
	if primaryURL == "" {
		return nil, false
	}

	media := contract.NewMediaData()
	media.Type = contract.MediaTypeVideo
	media.Title = strings.TrimSpace(vd.Title)
	media.Desc = strings.TrimSpace(vd.Desc)

	authorID := ""
	if vd.Owner.Mid > 0 {
		authorID = strconv.FormatInt(vd.Owner.Mid, 10)
	}
	media.Author = contract.Author{
		Name:   strings.TrimSpace(vd.Owner.Name),
		ID:     authorID,
		Avatar: toHTTPS(vd.Owner.Face),
	}
	media.Cover = toHTTPS(vd.Pic)
	media.URL = primaryURL
	media.Quality = qualityLabel
	media.Size = size
	if durationSec > 0 {
		media.Duration = contract.DurationSeconds(durationSec)
	} else if selectedPage.Duration > 0 {
		media.Duration = contract.DurationSeconds(float64(selectedPage.Duration))
	} else if vd.Duration > 0 {
		media.Duration = contract.DurationSeconds(float64(vd.Duration))
	}
	media.CreateTime = vd.Pubdate
	if media.CreateTime <= 0 {
		media.CreateTime = vd.Ctime
	}
	attachCommonPlayExtras(media, pd, backups, dashVideos, audioTracks, streamMode, ContentTypeUGC, targetQN, explicitQN, hasAuthCookie)

	// Populate rich `extra` metadata (multi-P episodes, UGC collection, IDs as strings, statistics).
	bvid := vd.Bvid
	if bvid == "" && vd.Aid > 0 {
		bvid = AIDToBVID(vd.Aid)
	}
	if bvid != "" {
		media.Extra["bvid"] = bvid
	}
	if vd.Aid > 0 {
		media.Extra["aid"] = strconv.FormatInt(vd.Aid, 10)
	}
	if selectedPage.Cid > 0 {
		media.Extra["cid"] = strconv.FormatInt(selectedPage.Cid, 10)
	}
	media.Extra["page"] = pageIndex
	if strings.TrimSpace(selectedPage.Part) != "" {
		media.Extra["part"] = strings.TrimSpace(selectedPage.Part)
	}

	totalPages := len(vd.Pages)
	if totalPages == 0 {
		totalPages = 1
	}
	media.Extra["total_pages"] = totalPages

	if len(vd.Pages) > 0 {
		epList := make([]EpisodeMeta, 0, len(vd.Pages))
		for idx, pg := range vd.Pages {
			pNum := pg.Page
			if pNum <= 0 {
				pNum = idx + 1
			}
			epList = append(epList, EpisodeMeta{
				Index:          idx + 1,
				Page:           pNum,
				Cid:            strconv.FormatInt(pg.Cid, 10),
				Title:          strings.TrimSpace(pg.Part),
				Duration:       pg.Duration,
				DurationFormat: formatDurationHMS(pg.Duration),
				Width:          pg.Dimension.Width,
				Height:         pg.Dimension.Height,
			})
		}
		media.Extra["pages"] = epList
	}
	if eps := buildUGCEpisodes(vd); len(eps) > 0 {
		media.Extra["episodes"] = eps
	}

	if vd.UgcSeason != nil && vd.UgcSeason.ID > 0 {
		media.Extra["season"] = buildSeasonMeta(vd.UgcSeason)
	}

	if vd.Stat != nil {
		if stats, ok := buildBiliStats(vd.Stat); ok {
			media.Extra["statistics"] = stats
		}
		if vd.Stat.Coin != nil && *vd.Stat.Coin >= 0 {
			media.Extra["coin_count"] = *vd.Stat.Coin
		}
		if vd.Stat.Danmaku != nil && *vd.Stat.Danmaku >= 0 {
			media.Extra["danmaku_count"] = *vd.Stat.Danmaku
		}
	}

	return media, true
}

func buildBangumiMedia(sr *pgcSeasonResult, ep pgcEpisode, pageIndex, totalEpisodes int, unifiedEps []UnifiedEpisode, pd *biliPlayData, targetQN int, explicitQN bool, preferredCodec string, hasAuthCookie bool) (*contract.MediaData, bool) {
	dim := biliDimension{Width: ep.Dimension.Width, Height: ep.Dimension.Height}
	primaryURL, qualityLabel, size, durationSec, backups, dashVideos, audioTracks, streamMode := extractPlayStreams(pd, dim, targetQN, explicitQN, preferredCodec)
	if primaryURL == "" {
		return nil, false
	}

	media := contract.NewMediaData()
	media.Type = contract.MediaTypeVideo
	seriesTitle := firstNonEmpty(strings.TrimSpace(sr.SeasonTitle), strings.TrimSpace(sr.Title))
	media.Title = firstNonEmpty(formatBangumiEpisodeTitle(ep), seriesTitle)
	media.Desc = strings.TrimSpace(sr.Evaluate)
	if sr.UpInfo != nil {
		media.Author = contract.Author{
			Name:   strings.TrimSpace(sr.UpInfo.Uname),
			ID:     int64ToNonZeroString(sr.UpInfo.Mid),
			Avatar: toHTTPS(sr.UpInfo.Avatar),
		}
	}
	media.Cover = toHTTPS(firstNonEmpty(ep.Cover, sr.Cover))
	media.URL = primaryURL
	media.Quality = qualityLabel
	media.Size = size
	if durationSec > 0 {
		media.Duration = contract.DurationSeconds(durationSec)
	} else if ep.Duration > 0 {
		epSec := float64(ep.Duration)
		if epSec >= 10000 {
			epSec = epSec / 1000.0
		}
		media.Duration = contract.DurationSeconds(epSec)
	}
	media.CreateTime = ep.PubTime

	attachCommonPlayExtras(media, pd, backups, dashVideos, audioTracks, streamMode, ContentTypeBangumi, targetQN, explicitQN, hasAuthCookie)
	if sr.SeasonID > 0 {
		media.Extra["season_id"] = strconv.FormatInt(sr.SeasonID, 10)
	}
	if ep.ID > 0 {
		media.Extra["ep_id"] = strconv.FormatInt(ep.ID, 10)
	}
	if ep.Bvid != "" {
		media.Extra["bvid"] = ep.Bvid
	} else if ep.Aid > 0 {
		media.Extra["bvid"] = AIDToBVID(ep.Aid)
	}
	if ep.Aid > 0 {
		media.Extra["aid"] = strconv.FormatInt(ep.Aid, 10)
	}
	if ep.Cid > 0 {
		media.Extra["cid"] = strconv.FormatInt(ep.Cid, 10)
	}
	media.Extra["page"] = pageIndex
	media.Extra["total_pages"] = max(1, totalEpisodes)
	if seriesTitle != "" {
		media.Extra["series_title"] = seriesTitle
	}
	if len(unifiedEps) > 0 {
		media.Extra["episodes"] = unifiedEps
	}
	if sr.Stat != nil {
		st := &biliStat{
			View:     sr.Stat.Views,
			Like:     sr.Stat.Likes,
			Reply:    sr.Stat.Reply,
			Favorite: sr.Stat.Favorites,
			Coin:     sr.Stat.Coins,
			Danmaku:  sr.Stat.Danmakus,
			Share:    sr.Stat.Share,
		}
		if stats, ok := buildBiliStats(st); ok {
			media.Extra["statistics"] = stats
		}
	}
	return media, true
}

func buildCheeseMedia(cs *cheeseSeasonResult, ep cheeseEpisode, pageIndex int, unifiedEps []UnifiedEpisode, pd *biliPlayData, targetQN int, explicitQN bool, preferredCodec string, hasAuthCookie bool) (*contract.MediaData, bool) {
	primaryURL, qualityLabel, size, durationSec, backups, dashVideos, audioTracks, streamMode := extractPlayStreams(pd, biliDimension{}, targetQN, explicitQN, preferredCodec)
	if primaryURL == "" {
		return nil, false
	}

	media := contract.NewMediaData()
	media.Type = contract.MediaTypeVideo
	media.Title = firstNonEmpty(strings.TrimSpace(ep.Title), strings.TrimSpace(cs.Title))
	media.Desc = strings.TrimSpace(cs.Subtitle)
	if cs.UpInfo != nil {
		media.Author = contract.Author{
			Name:   strings.TrimSpace(cs.UpInfo.Uname),
			ID:     int64ToNonZeroString(cs.UpInfo.Mid),
			Avatar: toHTTPS(cs.UpInfo.Avatar),
		}
	}
	media.Cover = toHTTPS(firstNonEmpty(ep.Cover, cs.Cover))
	media.URL = primaryURL
	media.Quality = qualityLabel
	media.Size = size
	if durationSec > 0 {
		media.Duration = contract.DurationSeconds(durationSec)
	} else if ep.Duration > 0 {
		media.Duration = contract.DurationSeconds(float64(ep.Duration))
	}
	media.CreateTime = ep.ReleaseDate

	attachCommonPlayExtras(media, pd, backups, dashVideos, audioTracks, streamMode, ContentTypeCheese, targetQN, explicitQN, hasAuthCookie)
	if cs.SeasonID > 0 {
		media.Extra["season_id"] = strconv.FormatInt(cs.SeasonID, 10)
	}
	if ep.ID > 0 {
		media.Extra["ep_id"] = strconv.FormatInt(ep.ID, 10)
	}
	if ep.Aid > 0 {
		media.Extra["aid"] = strconv.FormatInt(ep.Aid, 10)
		media.Extra["bvid"] = AIDToBVID(ep.Aid)
	}
	if ep.Cid > 0 {
		media.Extra["cid"] = strconv.FormatInt(ep.Cid, 10)
	}
	media.Extra["page"] = pageIndex
	media.Extra["total_pages"] = max(1, len(cs.Episodes))
	if strings.TrimSpace(cs.Title) != "" {
		media.Extra["series_title"] = strings.TrimSpace(cs.Title)
	}
	if len(unifiedEps) > 0 {
		media.Extra["episodes"] = unifiedEps
	}
	if cs.Stat != nil && cs.Stat.Play != nil && *cs.Stat.Play >= 0 {
		media.Extra["statistics"] = contract.Statistics{PlayCount: contract.Int64(*cs.Stat.Play)}
	}
	return media, true
}

func attachCommonPlayExtras(
	media *contract.MediaData,
	pd *biliPlayData,
	backups []contract.VideoBackupItem,
	dashVideos []DashVideoMeta,
	audioTracks []DashAudioMeta,
	streamMode string,
	contentType ContentType,
	targetQN int,
	explicitQN bool,
	hasAuthCookie bool,
) {
	if len(backups) > 0 {
		media.VideoBackup = backups
	}
	if len(dashVideos) > 0 {
		media.Extra["dash_video"] = dashVideos
	}
	if len(audioTracks) > 0 {
		media.Music = contract.Music{
			Title:  media.Title,
			Author: media.Author.Name,
			Cover:  media.Cover,
			URL:    audioTracks[0].URL,
		}
		media.Extra["dash_audio"] = audioTracks
	}
	if streamMode != "" {
		media.Extra["stream_mode"] = streamMode
	}
	media.Extra["content_type"] = string(contentType)

	if len(pd.AcceptQuality) > 0 {
		media.Extra["accept_quality"] = pd.AcceptQuality
	}
	if len(pd.AcceptDescription) > 0 {
		media.Extra["accept_description"] = pd.AcceptDescription
	}
	qualities, codecs, isVIP := buildQualityDiscovery(pd, targetQN, explicitQN, hasAuthCookie)
	if len(qualities) > 0 {
		media.Extra["available_qualities"] = qualities
	}
	if len(codecs) > 0 {
		media.Extra["available_codecs"] = codecs
	}
	media.Extra["is_vip_required"] = isVIP
}

func extractDashVideoStreams(dash *biliDash, targetQN int, explicitQN bool, preferredCodec string) []DashVideoMeta {
	if dash == nil || len(dash.Video) == 0 {
		return nil
	}
	videos := slices.Clone(dash.Video)
	slices.SortStableFunc(videos, func(a, b biliDashStream) int {
		if explicitQN && targetQN > 0 {
			ra, rb := dashQualityRank(a.ID, targetQN), dashQualityRank(b.ID, targetQN)
			if c := cmp.Compare(ra, rb); c != 0 {
				return c
			}
		}
		if c := cmp.Compare(b.ID, a.ID); c != 0 {
			return c
		}
		ca, cb := dashCodecRank(normalizeDashCodecWithID(a.Codecs, a.CodecID), preferredCodec), dashCodecRank(normalizeDashCodecWithID(b.Codecs, b.CodecID), preferredCodec)
		if c := cmp.Compare(ca, cb); c != 0 {
			return c
		}
		return cmp.Compare(b.Bandwidth, a.Bandwidth)
	})

	seen := make(map[string]bool, len(videos))
	out := make([]DashVideoMeta, 0, len(videos))
	for _, v := range videos {
		rawURLs := make([]string, 0, 2+len(v.BackupURL)+len(v.Backup2))
		if u := strings.TrimSpace(v.BaseURL); u != "" {
			rawURLs = append(rawURLs, u)
		}
		if u2 := strings.TrimSpace(v.BaseURL2); u2 != "" {
			rawURLs = append(rawURLs, u2)
		}
		rawURLs = append(rawURLs, v.BackupURL...)
		rawURLs = append(rawURLs, v.Backup2...)

		filtered := FilterStreamURLs(rawURLs)
		if len(filtered) == 0 {
			continue
		}
		primary := filtered[0]
		if seen[primary] {
			continue
		}
		seen[primary] = true

		var bks []string
		if len(filtered) > 1 {
			bks = filtered[1:]
		}
		codec := normalizeDashCodecWithID(v.Codecs, v.CodecID)
		out = append(out, DashVideoMeta{
			ID:        v.ID,
			Label:     qnToLabel(v.ID),
			URL:       primary,
			BackupURL: bks,
			Bandwidth: v.Bandwidth,
			Width:     v.Width,
			Height:    v.Height,
			FrameRate: firstNonEmpty(v.FrameRate, v.FrameRate2),
			Codec:     codec,
			CodecID:   codecToID(codec, v.CodecID),
			Format:    "m4s",
		})
	}
	return out
}

func extractPlayStreams(pd *biliPlayData, dim biliDimension, targetQN int, explicitQN bool, preferredCodec string) (primaryURL, quality string, size int64, durationSec float64, backups []contract.VideoBackupItem, dashVideos []DashVideoMeta, audioTracks []DashAudioMeta, streamMode string) {
	if pd == nil {
		return "", "", 0, 0, nil, nil, nil, ""
	}
	quality = qnToLabel(pd.Quality)
	fmtName := normalizeBiliFormat(pd.Format)

	// DASH separated video + audio streams (supports 1080P / 1080P+ / 1080P60 / 4K / HDR / 8K)
	if pd.Dash != nil && len(pd.Dash.Video) > 0 {
		dashVideos = extractDashVideoStreams(pd.Dash, targetQN, explicitQN, preferredCodec)
		for _, dv := range dashVideos {
			if primaryURL == "" {
				primaryURL = dv.URL
				if dv.Label != "" {
					quality = dv.Label
				}
				if pd.Dash.Duration > 0 {
					durationSec = float64(pd.Dash.Duration)
				}
			}
			item := contract.VideoBackupItem{
				Label:   dv.Label,
				Quality: dv.Label,
				URL:     dv.URL,
				BitRate: dv.Bandwidth,
				Width:   dv.Width,
				Height:  dv.Height,
				Format:  "m4s",
				Codec:   dv.Codec,
			}
			item.Normalize()
			backups = append(backups, item)
		}
		if len(backups) <= 1 {
			backups = nil
		}
		audioTracks = extractDashAudioTracks(pd.Dash)
		if primaryURL != "" {
			return primaryURL, quality, size, durationSec, backups, dashVideos, audioTracks, "dash"
		}
	}

	// Progressive MP4 / FLV (`durl`)
	if len(pd.Durl) > 0 && strings.TrimSpace(pd.Durl[0].URL) != "" {
		d0 := pd.Durl[0]
		rawURLs := append([]string{d0.URL}, d0.BackupURL...)
		filtered := FilterStreamURLs(rawURLs)
		if len(filtered) == 0 {
			return "", quality, 0, 0, nil, nil, nil, ""
		}
		primaryURL = filtered[0]
		size = d0.Size
		if d0.Length > 0 {
			durationSec = float64(d0.Length) / 1000.0
		} else if pd.Timelength > 0 {
			durationSec = float64(pd.Timelength) / 1000.0
		}

		for _, buHTTPS := range filtered[1:] {
			item := contract.VideoBackupItem{
				Label:   quality,
				Quality: quality,
				URL:     buHTTPS,
				Width:   dim.Width,
				Height:  dim.Height,
				Format:  fmtName,
				Codec:   "h264",
				Size:    d0.Size,
			}
			item.Normalize()
			backups = append(backups, item)
		}
		return primaryURL, quality, size, durationSec, backups, nil, nil, "progressive"
	}

	return primaryURL, quality, size, durationSec, backups, nil, nil, ""
}

func dashQualityRank(id, targetQN int) int {
	if id == targetQN {
		return 0
	}
	if id < targetQN {
		// Closest lower quality preferred over higher-than-requested streams.
		return 1000 - id
	}
	return 2000 + id
}

func dashCodecRank(codec, preferred string) int {
	if preferred != "" && codec == preferred {
		return 0
	}
	// Default browser compatibility preference: H.264 > H.265 > AV1.
	switch codec {
	case "h264":
		return 1
	case "h265":
		return 2
	case "av1":
		return 3
	default:
		return 4
	}
}

func extractDashAudioTracks(dash *biliDash) []DashAudioMeta {
	if dash == nil {
		return nil
	}
	var raw []biliDashStream
	raw = append(raw, dash.Audio...)
	if dash.Dolby != nil {
		raw = append(raw, dash.Dolby.Audio...)
	}
	if dash.Flac != nil && dash.Flac.Audio != nil {
		raw = append(raw, *dash.Flac.Audio)
	}
	if len(raw) == 0 {
		return nil
	}

	// Prefer browser-compatible AAC (`mp4a.*`) over FLAC/Dolby as primary track, highest bitrate first.
	audioCompatRank := func(s biliDashStream) int {
		id := normalizeDashAudioID(s.ID)
		c := strings.ToLower(strings.TrimSpace(s.Codecs))
		if strings.Contains(c, "mp4a") || id == 30280 || id == 30232 || id == 30216 {
			return 0
		}
		if strings.Contains(c, "flac") || id == 30251 {
			return 1
		}
		return 2
	}
	slices.SortStableFunc(raw, func(a, b biliDashStream) int {
		if c := cmp.Compare(audioCompatRank(a), audioCompatRank(b)); c != 0 {
			return c
		}
		if c := cmp.Compare(normalizeDashAudioID(b.ID), normalizeDashAudioID(a.ID)); c != 0 {
			return c
		}
		return cmp.Compare(b.Bandwidth, a.Bandwidth)
	})

	seen := make(map[string]bool, len(raw))
	out := make([]DashAudioMeta, 0, len(raw))
	for _, a := range raw {
		rawURLs := make([]string, 0, 2+len(a.BackupURL)+len(a.Backup2))
		if u := strings.TrimSpace(a.BaseURL); u != "" {
			rawURLs = append(rawURLs, u)
		}
		if u2 := strings.TrimSpace(a.BaseURL2); u2 != "" {
			rawURLs = append(rawURLs, u2)
		}
		rawURLs = append(rawURLs, a.BackupURL...)
		rawURLs = append(rawURLs, a.Backup2...)

		filtered := FilterStreamURLs(rawURLs)
		if len(filtered) == 0 {
			continue
		}
		u := filtered[0]
		if seen[u] {
			continue
		}
		seen[u] = true

		var bks []string
		if len(filtered) > 1 {
			bks = filtered[1:]
		}
		normID := normalizeDashAudioID(a.ID)
		codec := normalizeDashAudioCodec(a.Codecs)
		out = append(out, DashAudioMeta{
			ID:        normID,
			Label:     dashAudioIDToLabel(normID),
			URL:       u,
			BackupURL: bks,
			Bandwidth: a.Bandwidth,
			Codec:     codec,
			Format:    audioFormatForID(normID, codec),
		})
	}
	return out
}

func dashAudioIDToLabel(id int) string {
	switch normalizeDashAudioID(id) {
	case 30280:
		return "192K AAC"
	case 30232:
		return "132K AAC"
	case 30216:
		return "64K AAC"
	case 30250:
		return "Dolby Atmos"
	case 30251:
		return "Hi-Res FLAC"
	default:
		if id > 0 {
			return strconv.Itoa(id)
		}
		return "AAC"
	}
}

func normalizeDashAudioCodec(codecs string) string {
	lower := strings.ToLower(strings.TrimSpace(codecs))
	switch {
	case strings.Contains(lower, "mp4a"):
		return "aac"
	case strings.Contains(lower, "flac"):
		return "flac"
	case strings.Contains(lower, "ec-3") || strings.Contains(lower, "ac-3"):
		return "dolby"
	default:
		return lower
	}
}

func buildSeasonMeta(us *biliUgcSeason) SeasonMeta {
	sm := SeasonMeta{
		ID:      strconv.FormatInt(us.ID, 10),
		Title:   strings.TrimSpace(us.Title),
		Cover:   toHTTPS(us.Cover),
		Intro:   strings.TrimSpace(us.Intro),
		EpCount: us.EpCount,
	}
	for _, sec := range us.Sections {
		secTitle := strings.TrimSpace(sec.Title)
		for _, ep := range sec.Episodes {
			aidStr := ""
			if ep.Aid > 0 {
				aidStr = strconv.FormatInt(ep.Aid, 10)
			}
			cidStr := ""
			if ep.Cid > 0 {
				cidStr = strconv.FormatInt(ep.Cid, 10)
			}
			dur := ep.Page.Duration
			sm.Episodes = append(sm.Episodes, SeasonEpisodeMeta{
				Section:        secTitle,
				Bvid:           ep.Bvid,
				Aid:            aidStr,
				Cid:            cidStr,
				Title:          strings.TrimSpace(ep.Title),
				Duration:       dur,
				DurationFormat: formatDurationHMS(dur),
			})
		}
	}
	if sm.EpCount <= 0 {
		sm.EpCount = len(sm.Episodes)
	}
	return sm
}

func buildBiliStats(st *biliStat) (contract.Statistics, bool) {
	if st == nil {
		return contract.Statistics{}, false
	}
	var s contract.Statistics
	has := false
	if st.View != nil && *st.View >= 0 {
		s.PlayCount = contract.Int64(*st.View)
		has = true
	}
	if st.Like != nil && *st.Like >= 0 {
		s.DiggCount = contract.Int64(*st.Like)
		has = true
	}
	if st.Reply != nil && *st.Reply >= 0 {
		s.CommentCount = contract.Int64(*st.Reply)
		has = true
	}
	if st.Favorite != nil && *st.Favorite >= 0 {
		s.CollectCount = contract.Int64(*st.Favorite)
		has = true
	}
	if st.Share != nil && *st.Share >= 0 {
		s.ShareCount = contract.Int64(*st.Share)
		has = true
	}
	return s, has
}

func qnToLabel(qn int) string {
	switch qn {
	case 127:
		return "8K"
	case 126:
		return "Dolby"
	case 125:
		return "HDR"
	case 122:
		return "4K SDR"
	case 120:
		return "4K"
	case 116:
		return "1080p60"
	case 112:
		return "1080p+"
	case 100:
		return "AI"
	case 80:
		return "1080p"
	case 74:
		return "720p60"
	case 64:
		return "720p"
	case 32:
		return "480p"
	case 16:
		return "360p"
	case 6:
		return "240p"
	default:
		if qn > 0 {
			return strconv.Itoa(qn)
		}
		return ""
	}
}

func normalizeBiliFormat(raw string) string {
	lower := strings.ToLower(strings.TrimSpace(raw))
	switch {
	case strings.Contains(lower, "mp4"):
		return "mp4"
	case strings.Contains(lower, "flv"):
		return "flv"
	default:
		if lower == "" {
			return "mp4"
		}
		return lower
	}
}

func normalizeDashCodec(codecs string) string {
	lower := strings.ToLower(strings.TrimSpace(codecs))
	switch {
	case strings.Contains(lower, "hev") || strings.Contains(lower, "hvc") || strings.Contains(lower, "dvh") || strings.Contains(lower, "265"):
		return "h265"
	case strings.Contains(lower, "av01") || strings.Contains(lower, "av1"):
		return "av1"
	case strings.Contains(lower, "avc") || strings.Contains(lower, "264"):
		return "h264"
	default:
		return lower
	}
}

// formatDurationHMS formats duration seconds into HH:MM:SS without the legacy `duration - 1` off-by-one bug
// or 24-hour `gmdate` wraparound on long courses.
func formatDurationHMS(sec int64) string {
	if sec <= 0 {
		return "00:00:00"
	}
	hours := sec / 3600
	minutes := (sec % 3600) / 60
	seconds := sec % 60
	return fmt.Sprintf("%02d:%02d:%02d", hours, minutes, seconds)
}

func toHTTPS(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	if strings.HasPrefix(raw, "//") {
		return "https:" + raw
	}
	if strings.HasPrefix(raw, "http://") {
		return "https://" + strings.TrimPrefix(raw, "http://")
	}
	return raw
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}
