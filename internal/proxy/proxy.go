// Package proxy implements a streaming, zero-buffering anti-403 media proxy
// with SSRF IP-pinned dialing, manual cross-hop Referer preservation, Range/206 support,
// HEAD probing, and automatic platform Referer matching.
package proxy

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/httpx"
	"github.com/ZyphrZero/omniclip/internal/ssrf"
)

const (
	defaultMaxRedirects  = 10
	defaultStreamTimeout = 5 * time.Minute
	defaultIdleTimeout   = 30 * time.Second
	magicSniffMaxBytes   = 64
	magicSniffMinBytes   = 12
)

var copyBufPool = sync.Pool{
	New: func() any {
		buf := make([]byte, 32*1024)
		return &buf
	},
}

type platformPreset struct {
	Label   string
	Referer string
}

var presets = map[string]platformPreset{
	"douyin":      {Label: "douyin", Referer: "https://www.douyin.com/"},
	"weibo":       {Label: "weibo", Referer: "https://weibo.com/"},
	"bilibili":    {Label: "bilibili", Referer: "https://www.bilibili.com/"},
	"xiaohongshu": {Label: "xiaohongshu", Referer: "https://www.xiaohongshu.com/"},
	"rednote":     {Label: "xiaohongshu", Referer: "https://www.rednote.com/"},
	"kuaishou":    {Label: "kuaishou", Referer: "https://www.kuaishou.com/"},
	"toutiao":     {Label: "toutiao", Referer: "https://www.toutiao.com/"},
	"pipixia":     {Label: "pipixia", Referer: "https://h5.pipix.com/"},
	"zuiyou":      {Label: "zuiyou", Referer: "https://h5.izuiyou.com/"},
	"netease":     {Label: "netease", Referer: "https://music.163.com/"},
	"doubao":      {Label: "doubao", Referer: "https://www.doubao.com/"},
	"jimeng":      {Label: "jimeng", Referer: "https://jimeng.jianying.com/"},
	"twitter":     {Label: "twitter", Referer: "https://x.com/"},
}

// Config configures the streaming media proxy Handler.
type Config struct {
	// Guard enforces SSRF checks and IP-pinned connections. Defaults to ssrf.DefaultGuard().
	Guard *ssrf.Guard
	// Transport optionally overrides the upstream http.RoundTripper (used in unit tests).
	Transport http.RoundTripper
	// MaxRedirects sets the maximum 3xx redirect hops followed manually (default 10).
	MaxRedirects int
	// StreamTimeout sets the overall transfer deadline per proxy request (default 5m, matching PROXY_TIMEOUT_SEC).
	// When set to a duration shorter than IdleTimeout without an explicit IdleTimeout, IdleTimeout clamps to StreamTimeout.
	StreamTimeout time.Duration
	// IdleTimeout bounds maximum inactivity between upstream data reads (default 30s).
	// Each received header or body chunk resets the idle timer so multi-GB streams are never
	// truncated mid-flight while stalled connections abort promptly.
	IdleTimeout time.Duration
	// UserAgent sets the upstream User-Agent header (default httpx.DesktopUA).
	UserAgent string
	// Logger optionally overrides the structured logger used for post-header stream errors (default slog.Default()).
	Logger *slog.Logger
	// TwitterProxy optionally enables host-scoped outbound proxy routing strictly for X (Twitter) media CDN domains.
	TwitterProxy string
}

// Handler is an http.Handler serving streaming media proxy requests.
type Handler struct {
	guard         *ssrf.Guard
	client        *http.Client
	maxRedirects  int
	streamTimeout time.Duration
	idleTimeout   time.Duration
	userAgent     string
	logger        *slog.Logger
}

// NewHandler creates a streaming anti-hotlink proxy Handler.
func NewHandler(cfg Config) *Handler {
	guard := cfg.Guard
	if guard == nil {
		guard = ssrf.DefaultGuard()
	}
	maxRedir := cfg.MaxRedirects
	if maxRedir <= 0 {
		maxRedir = defaultMaxRedirects
	}
	timeout := cfg.StreamTimeout
	if timeout <= 0 {
		timeout = defaultStreamTimeout
	}
	idleTimeout := cfg.IdleTimeout
	if idleTimeout <= 0 {
		idleTimeout = defaultIdleTimeout
		if cfg.StreamTimeout > 0 && cfg.StreamTimeout < idleTimeout {
			idleTimeout = cfg.StreamTimeout
		}
	}
	ua := cfg.UserAgent
	if ua == "" {
		ua = httpx.DesktopUA
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}

	rt := cfg.Transport
	if rt == nil {
		if strings.TrimSpace(cfg.TwitterProxy) != "" {
			rt = httpx.NewHostScopedProxyTransport(guard, cfg.TwitterProxy, httpx.IsTwitterOutboundHost, 20*time.Second, true)
		} else {
			rt = &http.Transport{
				Proxy:                  nil, // Never allow HTTP_PROXY env vars to bypass SSRF Guard DialContext
				DialContext:            guard.DialContext,
				ForceAttemptHTTP2:      true,
				MaxIdleConns:           200,
				MaxIdleConnsPerHost:    32,
				IdleConnTimeout:        90 * time.Second,
				TLSHandshakeTimeout:    10 * time.Second,
				ResponseHeaderTimeout:  20 * time.Second,
				ExpectContinueTimeout:  1 * time.Second,
				MaxResponseHeaderBytes: 32 << 10,
				DisableCompression:     true, // Stream raw media bytes and preserve Content-Length/Range
				TLSClientConfig: &tls.Config{
					MinVersion: tls.VersionTLS12,
				},
			}
		}
	}

	client := &http.Client{
		Transport: rt,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	return &Handler{
		guard:         guard,
		client:        client,
		maxRedirects:  maxRedir,
		streamTimeout: timeout,
		idleTimeout:   idleTimeout,
		userAgent:     ua,
		logger:        logger,
	}
}

// ServeHTTP handles GET, HEAD, POST, and OPTIONS requests for media proxying.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	setCORSHeaders(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodPost {
		w.Header().Set("Allow", "GET, HEAD, POST, OPTIONS")
		writeProxyError(w, r, http.StatusMethodNotAllowed, contract.CodeBadRequest, "仅支持 GET、HEAD 或 POST 请求")
		return
	}

	params, err := extractProxyParams(r)
	if err != nil {
		writeProxyError(w, r, http.StatusBadRequest, contract.CodeBadRequest, "请求参数解析失败")
		return
	}

	rawInput := strings.TrimSpace(params["url"])
	isBase64Param := false
	if rawInput == "" {
		rawInput = strings.TrimSpace(params["proxyurl"])
		isBase64Param = true
	}
	if rawInput == "" {
		writeProxyError(w, r, http.StatusBadRequest, contract.CodeBadRequest, "参数 url 或 proxyurl 不能为空")
		return
	}

	targetURL, ok := DecodeTargetURL(rawInput, isBase64Param)
	if !ok {
		writeProxyError(w, r, http.StatusBadRequest, contract.CodeBadRequest, "URL 解码失败或格式无效")
		return
	}

	parsedTarget, err := h.guard.ValidateURL(targetURL)
	if err != nil {
		status := http.StatusBadRequest
		code := contract.CodeBadRequest
		msg := "URL 不允许代理：仅支持公网 80/443 端口的 http/https 地址"
		if errors.Is(err, ssrf.ErrDisallowedHost) {
			msg = "目标域名不在允许代理的白名单内"
		}
		writeProxyError(w, r, status, code, msg)
		return
	}

	preset := ResolvePreset(params["type"], parsedTarget.Hostname())
	mediaHint := strings.ToLower(strings.TrimSpace(params["mediatype"]))
	wantDownload := parseDownloadFlag(params["dl"], params["download"])
	customFilename := params["filename"]

	// Optional streaming fMP4 audio+video mux mode (used for Bilibili DASH 1080P/4K downloads).
	rawAudioInput := strings.TrimSpace(params["audio_url"])
	audioIsBase64 := false
	if rawAudioInput == "" {
		rawAudioInput = strings.TrimSpace(params["audioproxyurl"])
		audioIsBase64 = true
	}
	if rawAudioInput != "" {
		audioTargetURL, ok := DecodeTargetURL(rawAudioInput, audioIsBase64)
		if !ok {
			writeProxyError(w, r, http.StatusBadRequest, contract.CodeBadRequest, "音频 URL 解码失败或格式无效")
			return
		}
		parsedAudio, err := h.guard.ValidateURL(audioTargetURL)
		if err != nil {
			status := http.StatusBadRequest
			code := contract.CodeBadRequest
			msg := "音频 URL 不允许代理：仅支持公网 80/443 端口的 http/https 地址"
			if errors.Is(err, ssrf.ErrDisallowedHost) {
				msg = "音频目标域名不在允许代理的白名单内"
			}
			writeProxyError(w, r, status, code, msg)
			return
		}
		audioPreset := ResolvePreset(params["type"], parsedAudio.Hostname())
		h.serveFMP4Mux(w, r, parsedTarget.String(), parsedAudio.String(), preset, audioPreset, wantDownload, customFilename)
		return
	}

	baseCtx := r.Context()
	if h.streamTimeout > 0 {
		var cancelStream context.CancelFunc
		baseCtx, cancelStream = context.WithTimeout(baseCtx, h.streamTimeout)
		defer cancelStream()
	}
	ctx, wd := startIdleWatchdog(baseCtx, h.idleTimeout)
	defer wd.Stop()

	upstreamMethod := http.MethodGet
	if r.Method == http.MethodHead {
		upstreamMethod = http.MethodHead
	}

	resp, finalURL, err := h.fetchWithManualRedirects(ctx, wd, upstreamMethod, parsedTarget.String(), preset, mediaHint, r.Header)
	if err != nil {
		if errors.Is(err, ssrf.ErrBlockedIP) || errors.Is(err, ssrf.ErrDisallowedPort) || errors.Is(err, ssrf.ErrDisallowedScheme) || errors.Is(err, ssrf.ErrInvalidURL) {
			writeProxyError(w, r, http.StatusBadRequest, contract.CodeBadRequest, "重定向目标不允许代理：仅支持公网 80/443 http/https 地址")
			return
		}
		if errors.Is(err, ssrf.ErrDisallowedHost) {
			writeProxyError(w, r, http.StatusBadRequest, contract.CodeBadRequest, "重定向目标域名不在白名单内")
			return
		}
		if isUpstreamTimeout(ctx, r.Context(), err) {
			writeProxyError(w, r, http.StatusGatewayTimeout, contract.CodeGatewayTimeout, "上游媒体响应超时")
			return
		}
		writeProxyError(w, r, http.StatusBadGateway, contract.CodeInternalError, "上游媒体请求失败")
		return
	}
	defer resp.Body.Close()

	// Fallback if upstream CDN rejects HEAD with 405 Method Not Allowed
	if r.Method == http.MethodHead && resp.StatusCode == http.StatusMethodNotAllowed {
		_ = resp.Body.Close()
		probeHdr := r.Header.Clone()
		if probeHdr.Get("Range") == "" {
			probeHdr.Set("Range", "bytes=0-0")
		}
		resp, finalURL, err = h.fetchWithManualRedirects(ctx, wd, http.MethodGet, parsedTarget.String(), preset, mediaHint, probeHdr)
		if err != nil {
			if isUpstreamTimeout(ctx, r.Context(), err) {
				writeProxyError(w, r, http.StatusGatewayTimeout, contract.CodeGatewayTimeout, "上游媒体响应超时")
				return
			}
			writeProxyError(w, r, http.StatusBadGateway, contract.CodeInternalError, "上游媒体探测失败")
			return
		}
		defer resp.Body.Close()
	}

	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent && resp.StatusCode != http.StatusNotModified {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable {
			for _, hdr := range []string{"Content-Range", "ETag", "Last-Modified", "Accept-Ranges"} {
				if v := resp.Header.Get(hdr); v != "" {
					w.Header().Set(hdr, v)
				}
			}
		}
		msg := fmt.Sprintf("请求失败，HTTP状态码: %d", resp.StatusCode)
		if resp.StatusCode == http.StatusForbidden {
			msg += "（上游防盗链拒绝或直链签名已过期）"
		}
		errCode := contract.CodeInternalError
		switch resp.StatusCode {
		case http.StatusBadRequest, http.StatusRequestedRangeNotSatisfiable:
			errCode = contract.CodeBadRequest
		case http.StatusNotFound, http.StatusGone:
			errCode = contract.CodeNotFound
		case http.StatusTooManyRequests:
			errCode = contract.CodeTooManyRequests
		}
		writeProxyError(w, r, resp.StatusCode, errCode, msg)
		return
	}

	if resp.StatusCode == http.StatusNotModified {
		for _, hdr := range []string{"ETag", "Last-Modified", "Cache-Control", "Accept-Ranges"} {
			if v := resp.Header.Get(hdr); v != "" {
				w.Header().Set(hdr, v)
			}
		}
		w.WriteHeader(http.StatusNotModified)
		return
	}

	contentType := strings.TrimSpace(resp.Header.Get("Content-Type"))
	baseCT := baseMediaType(contentType)
	if isNonMediaContentType(baseCT) {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		writeProxyError(w, r, http.StatusBadGateway, contract.CodeInternalError, "上游返回非媒体内容（可能触发防盗链或风控拦截）")
		return
	}

	var streamReader io.Reader = &activityReader{r: resp.Body, wd: wd}

	// Zero-copy 64-byte magic sniffing on offset-0 streams (strictly skipped for HEAD and mid-stream 206 ranges).
	if r.Method != http.MethodHead && shouldSniffLeadingBytes(resp.StatusCode, resp.Header.Get("Content-Range"), r.Header.Get("Range")) {
		var peekBuf [magicSniffMaxBytes]byte
		n, peekErr := readLeadingBytes(streamReader, peekBuf[:])
		if peekErr != nil {
			if isUpstreamTimeout(ctx, r.Context(), peekErr) {
				writeProxyError(w, r, http.StatusGatewayTimeout, contract.CodeGatewayTimeout, "上游媒体响应超时")
				return
			}
			writeProxyError(w, r, http.StatusBadGateway, contract.CodeInternalError, "上游媒体读取失败")
			return
		}
		peeked := peekBuf[:n]
		if looksLikeNonMediaPayload(peeked, baseCT) {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			writeProxyError(w, r, http.StatusBadGateway, contract.CodeInternalError, "上游返回伪媒体错误页（可能触发防盗链或风控拦截）")
			return
		}
		if len(peeked) >= magicSniffMinBytes && isGenericBinaryContentType(baseCT) {
			if sniffedMIME, ok := sniffMediaMagic(peeked); ok {
				if sniffedMIME == "video/mp4" && mediaHint == "audio" {
					sniffedMIME = "audio/mp4"
				}
				contentType = sniffedMIME
				baseCT = sniffedMIME
			}
		}
		if len(peeked) > 0 {
			streamReader = io.MultiReader(bytes.NewReader(peeked), streamReader)
		}
	}

	if isGenericBinaryContentType(baseCT) && hasM4SPath(finalURL) {
		if mediaHint == "audio" {
			contentType = "audio/mp4"
		} else {
			contentType = "video/mp4"
		}
		baseCT = contentType
	}

	resolvedMedia := detectMediaKind(contentType, mediaHint, finalURL)
	if contentType == "" {
		if resolvedMedia == "image" {
			contentType = "image/jpeg"
		} else if resolvedMedia == "audio" {
			contentType = "audio/mpeg"
		} else {
			contentType = "video/mp4"
		}
	}

	w.Header().Set("Content-Type", contentType)
	w.Header().Set("X-Proxy", fmt.Sprintf("%s-%s-proxy", preset.Label, resolvedMedia))

	// Preserve streaming / byte-range negotiation headers
	for _, hdr := range []string{"Content-Length", "Content-Range", "Accept-Ranges", "ETag", "Last-Modified"} {
		if v := resp.Header.Get(hdr); v != "" {
			w.Header().Set(hdr, v)
		}
	}
	if w.Header().Get("Accept-Ranges") == "" {
		w.Header().Set("Accept-Ranges", "bytes")
	}

	if resolvedMedia == "image" && !wantDownload {
		w.Header().Set("Cache-Control", "public, max-age=86400")
	}

	if wantDownload {
		ext := inferFileExtension(contentType, resolvedMedia, finalURL)
		fallbackName := fmt.Sprintf("%s_%s_%s.%s", preset.Label, resolvedMedia, shortSHA256(targetURL), ext)
		w.Header().Set("Content-Disposition", buildAttachmentDisposition(customFilename, fallbackName, ext))
	}

	statusOut := resp.StatusCode
	if r.Method == http.MethodHead && statusOut == http.StatusPartialContent && r.Header.Get("Range") == "" {
		statusOut = http.StatusOK
		w.Header().Del("Content-Range")
	}
	w.WriteHeader(statusOut)

	if r.Method == http.MethodHead {
		return
	}

	bufPtr := copyBufPool.Get().(*[]byte)
	defer copyBufPool.Put(bufPtr)
	_, _ = io.CopyBuffer(w, streamReader, *bufPtr)
}

func isUnsupportedMuxRange(rangeHdr, ifRangeHdr string) bool {
	rangeHdr = strings.TrimSpace(rangeHdr)
	if rangeHdr == "" || strings.TrimSpace(ifRangeHdr) != "" {
		return false
	}
	if len(rangeHdr) < len("bytes=") || !strings.EqualFold(rangeHdr[:len("bytes=")], "bytes=") {
		return true
	}
	spec := strings.TrimSpace(rangeHdr[len("bytes="):])
	if spec == "" || strings.ContainsRune(spec, ',') {
		return true
	}
	dash := strings.IndexByte(spec, '-')
	if dash <= 0 {
		return true
	}
	startStr := strings.TrimSpace(spec[:dash])
	endStr := strings.TrimSpace(spec[dash+1:])
	if startStr != "0" {
		return true
	}
	for i := 0; i < len(endStr); i++ {
		if endStr[i] < '0' || endStr[i] > '9' {
			return true
		}
	}
	return false
}

func (h *Handler) serveFMP4Mux(
	w http.ResponseWriter,
	r *http.Request,
	videoURL string,
	audioURL string,
	videoPreset platformPreset,
	audioPreset platformPreset,
	wantDownload bool,
	customFilename string,
) {
	if isUnsupportedMuxRange(r.Header.Get("Range"), r.Header.Get("If-Range")) {
		w.Header().Set("Accept-Ranges", "none")
		w.Header().Set("Content-Range", "bytes */*")
		writeProxyError(w, r, http.StatusRequestedRangeNotSatisfiable, contract.CodeBadRequest, "音视频实时混流不支持非零字节分段请求（Range）")
		return
	}

	baseCtx := r.Context()
	if h.streamTimeout > 0 {
		var cancelStream context.CancelFunc
		baseCtx, cancelStream = context.WithTimeout(baseCtx, h.streamTimeout)
		defer cancelStream()
	}
	ctx, wd := startIdleWatchdog(baseCtx, h.idleTimeout)
	defer wd.Stop()

	// streamCtx allows fast-fail cancellation of the sibling upstream request if the first track fails,
	// while staying alive through prepareFMP4Mux and streamTo when both upstream tracks succeed.
	streamCtx, cancelStreams := context.WithCancel(ctx)
	defer cancelStreams()

	upstreamMethod := http.MethodGet
	if r.Method == http.MethodHead {
		upstreamMethod = http.MethodHead
	}

	// Never forward byte-range headers to upstream tracks during dual-track muxing.
	emptyHdr := make(http.Header)

	type fetchResult struct {
		label string
		resp  *http.Response
		err   error
	}

	fetchTrack := func(label, targetURL string, preset platformPreset, mediaHint string) fetchResult {
		resp, _, err := h.fetchWithManualRedirects(streamCtx, wd, upstreamMethod, targetURL, preset, mediaHint, emptyHdr)
		if err != nil {
			return fetchResult{label: label, err: err}
		}
		if r.Method == http.MethodHead && resp.StatusCode == http.StatusMethodNotAllowed {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
			probeHdr := make(http.Header)
			probeHdr.Set("Range", "bytes=0-0")
			resp, _, err = h.fetchWithManualRedirects(streamCtx, wd, http.MethodGet, targetURL, preset, mediaHint, probeHdr)
			if err != nil {
				return fetchResult{label: label, err: err}
			}
		}
		return fetchResult{label: label, resp: resp}
	}

	isValidUpstreamStatus := func(code int) bool {
		if code == http.StatusOK {
			return true
		}
		return r.Method == http.MethodHead && code == http.StatusPartialContent
	}

	isFailedTrack := func(res fetchResult) bool {
		if res.err != nil || res.resp == nil {
			return true
		}
		if !isValidUpstreamStatus(res.resp.StatusCode) {
			return true
		}
		return isNonMediaContentType(baseMediaType(res.resp.Header.Get("Content-Type")))
	}

	writeTrackFailure := func(res fetchResult) {
		if res.err != nil {
			if errors.Is(res.err, ssrf.ErrBlockedIP) || errors.Is(res.err, ssrf.ErrDisallowedPort) || errors.Is(res.err, ssrf.ErrDisallowedScheme) || errors.Is(res.err, ssrf.ErrInvalidURL) {
				writeProxyError(w, r, http.StatusBadRequest, contract.CodeBadRequest, res.label+"重定向目标不允许代理：仅支持公网 80/443 http/https 地址")
				return
			}
			if errors.Is(res.err, ssrf.ErrDisallowedHost) {
				writeProxyError(w, r, http.StatusBadRequest, contract.CodeBadRequest, res.label+"重定向目标域名不在白名单内")
				return
			}
			if isUpstreamTimeout(ctx, r.Context(), res.err) {
				writeProxyError(w, r, http.StatusGatewayTimeout, contract.CodeGatewayTimeout, "上游"+res.label+"响应超时")
				return
			}
			msg := "上游" + res.label + "请求失败"
			if r.Method == http.MethodHead {
				msg = "上游" + res.label + "探测失败"
			}
			writeProxyError(w, r, http.StatusBadGateway, contract.CodeInternalError, msg)
			return
		}
		if !isValidUpstreamStatus(res.resp.StatusCode) {
			_, _ = io.Copy(io.Discard, io.LimitReader(res.resp.Body, 4096))
			msg := fmt.Sprintf("上游%s请求失败，HTTP状态码: %d", res.label, res.resp.StatusCode)
			if res.resp.StatusCode == http.StatusForbidden {
				msg += "（上游防盗链拒绝或直链签名已过期）"
			}
			errCode := contract.CodeInternalError
			switch res.resp.StatusCode {
			case http.StatusBadRequest:
				errCode = contract.CodeBadRequest
			case http.StatusNotFound, http.StatusGone:
				errCode = contract.CodeNotFound
			case http.StatusTooManyRequests:
				errCode = contract.CodeTooManyRequests
			}
			writeProxyError(w, r, res.resp.StatusCode, errCode, msg)
			return
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(res.resp.Body, 4096))
		writeProxyError(w, r, http.StatusBadGateway, contract.CodeInternalError, "上游返回非媒体内容（可能触发防盗链或风控拦截）")
	}

	vCh := make(chan fetchResult, 1)
	aCh := make(chan fetchResult, 1)
	go func() {
		vCh <- fetchTrack("视频流", videoURL, videoPreset, "video")
	}()
	go func() {
		aCh <- fetchTrack("音频流", audioURL, audioPreset, "audio")
	}()

	var vRes, aRes fetchResult
	select {
	case vRes = <-vCh:
		if isFailedTrack(vRes) {
			cancelStreams()
			aRes = <-aCh
			if vRes.resp != nil {
				_ = vRes.resp.Body.Close()
			}
			if aRes.resp != nil {
				_ = aRes.resp.Body.Close()
			}
			writeTrackFailure(vRes)
			return
		}
		aRes = <-aCh
	case aRes = <-aCh:
		if isFailedTrack(aRes) {
			cancelStreams()
			vRes = <-vCh
			if aRes.resp != nil {
				_ = aRes.resp.Body.Close()
			}
			if vRes.resp != nil {
				_ = vRes.resp.Body.Close()
			}
			writeTrackFailure(aRes)
			return
		}
		vRes = <-vCh
	}

	if vRes.resp != nil {
		defer vRes.resp.Body.Close()
	}
	if aRes.resp != nil {
		defer aRes.resp.Body.Close()
	}

	if isFailedTrack(vRes) {
		writeTrackFailure(vRes)
		return
	}
	if isFailedTrack(aRes) {
		writeTrackFailure(aRes)
		return
	}

	fallbackName := fmt.Sprintf("%s_video_%s.mp4", videoPreset.Label, shortSHA256(videoURL+"|"+audioURL))

	if r.Method == http.MethodHead {
		_, _ = io.Copy(io.Discard, io.LimitReader(vRes.resp.Body, 64))
		_, _ = io.Copy(io.Discard, io.LimitReader(aRes.resp.Body, 64))
		w.Header().Set("Content-Type", "video/mp4")
		w.Header().Set("Accept-Ranges", "none")
		w.Header().Set("X-Proxy", fmt.Sprintf("%s-video-mux-proxy", videoPreset.Label))
		if wantDownload {
			w.Header().Set("Content-Disposition", buildAttachmentDisposition(customFilename, fallbackName, "mp4"))
		}
		w.WriteHeader(http.StatusOK)
		return
	}

	muxSession, err := prepareFMP4Mux(
		streamCtx,
		&activityReader{r: vRes.resp.Body, wd: wd},
		&activityReader{r: aRes.resp.Body, wd: wd},
	)
	if err != nil {
		if isUpstreamTimeout(ctx, r.Context(), err) {
			writeProxyError(w, r, http.StatusGatewayTimeout, contract.CodeGatewayTimeout, "音视频混流读取上游超时")
			return
		}
		writeProxyError(w, r, http.StatusBadGateway, contract.CodeInternalError, "DASH 音视频混流初始化失败（上游流格式不受支持）")
		return
	}

	w.Header().Set("Content-Type", "video/mp4")
	w.Header().Set("Accept-Ranges", "none")
	w.Header().Set("X-Proxy", fmt.Sprintf("%s-video-mux-proxy", videoPreset.Label))
	if wantDownload {
		w.Header().Set("Content-Disposition", buildAttachmentDisposition(customFilename, fallbackName, "mp4"))
	}
	w.WriteHeader(http.StatusOK)
	if streamErr := muxSession.streamTo(streamCtx, w); streamErr != nil && !errors.Is(r.Context().Err(), context.Canceled) {
		h.logger.Warn("proxy fmp4 mux stream terminated with error",
			slog.String("preset", videoPreset.Label),
			slog.String("error", sanitizeErrorForLog(streamErr)),
		)
	}
}

func (h *Handler) fetchWithManualRedirects(
	ctx context.Context,
	wd *idleWatchdog,
	method string,
	initialURL string,
	preset platformPreset,
	mediaHint string,
	clientHeaders http.Header,
) (*http.Response, string, error) {
	current := initialURL
	for hop := 0; hop <= h.maxRedirects; hop++ {
		if hop > 0 {
			if _, err := h.guard.ValidateURL(current); err != nil {
				return nil, current, err
			}
		}

		req, err := http.NewRequestWithContext(ctx, method, current, nil)
		if err != nil {
			return nil, current, err
		}
		req.Header.Set("User-Agent", h.userAgent)
		req.Header.Set("Accept", acceptHeaderFor(mediaHint))
		req.Header.Set("Accept-Language", "zh-CN,zh;q=0.9")
		if preset.Referer != "" {
			req.Header.Set("Referer", preset.Referer)
		}
		if rng := clientHeaders.Get("Range"); rng != "" {
			req.Header.Set("Range", rng)
		}
		if ifRng := clientHeaders.Get("If-Range"); ifRng != "" {
			req.Header.Set("If-Range", ifRng)
		}

		wd.Touch()
		resp, err := h.client.Do(req)
		if err != nil {
			return nil, current, err
		}
		wd.Touch()

		if httpx.IsRedirectStatus(resp.StatusCode) {
			locs := resp.Header.Values("Location")
			if len(locs) > 1 {
				_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
				_ = resp.Body.Close()
				return nil, current, httpx.ErrMultipleLocations
			}
			loc := ""
			if len(locs) == 1 {
				loc = strings.TrimSpace(locs[0])
			}
			if loc == "" {
				return resp, current, nil
			}
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()

			if hop == h.maxRedirects {
				return nil, current, httpx.ErrTooManyRedirects
			}
			for i := 0; i < len(loc); i++ {
				if loc[i] <= 0x20 || loc[i] == 0x7f || loc[i] == '\\' {
					return nil, current, ssrf.ErrInvalidURL
				}
			}
			nextURL, err := req.URL.Parse(loc)
			if err != nil {
				return nil, current, ssrf.ErrInvalidURL
			}
			current = nextURL.String()
			continue
		}

		return resp, current, nil
	}
	return nil, current, httpx.ErrTooManyRedirects
}

// DecodeTargetURL accepts either a plain HTTP(S) URL or a Base64-encoded URL
// (supporting standard, URL-safe, raw unpadded Base64, and `+` converted to space in query strings).
func DecodeTargetURL(raw string, preferBase64 bool) (string, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", false
	}
	lower := strings.ToLower(raw)
	if strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") {
		return stripControlChars(raw), true
	}
	// Reject explicit non-http schemes immediately (e.g. file:///etc/passwd) so they aren't misread as base64.
	if strings.Contains(lower, "://") {
		return raw, true
	}

	normalized := strings.ReplaceAll(raw, " ", "+")
	normalized = strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || r == '\t' {
			return -1
		}
		return r
	}, normalized)

	encodings := []*base64.Encoding{
		base64.StdEncoding,
		base64.RawStdEncoding,
		base64.URLEncoding,
		base64.RawURLEncoding,
	}
	for _, enc := range encodings {
		if decoded, err := enc.DecodeString(normalized); err == nil && len(decoded) > 0 {
			candidate := stripControlChars(strings.TrimSpace(string(decoded)))
			if candidate != "" {
				return candidate, true
			}
		}
	}
	if !preferBase64 {
		return "", false
	}
	return "", false
}

// ResolvePreset selects the anti-hotlink Referer preset based on explicit `type` or target hostname (`auto`).
func ResolvePreset(typeParam, hostname string) platformPreset {
	key := strings.ToLower(strings.TrimSpace(typeParam))
	switch key {
	case "xhs":
		key = "xiaohongshu"
	case "rednote":
		key = "rednote"
	case "bili":
		key = "bilibili"
	case "ks":
		key = "kuaishou"
	case "wyy":
		key = "netease"
	case "x":
		key = "twitter"
	}
	if key != "" && key != "auto" {
		if p, ok := presets[key]; ok {
			return p
		}
	}

	h := strings.ToLower(strings.TrimSpace(hostname))
	switch {
	case containsAny(h, "weibo", "weibocdn", "sinaimg"):
		return presets["weibo"]
	case containsAny(h, "bilivideo.cn", "bilivideo", "bilibili", "bili2233", "hdslb", "b23", "acgvideo") ||
		(strings.HasPrefix(h, "upos-") && strings.HasSuffix(h, ".akamaized.net")):
		return presets["bilibili"]
	case containsAny(h, "rednotecdn", "rednote"):
		return presets["rednote"]
	case containsAny(h, "xhscdn", "xiaohongshu"):
		return presets["xiaohongshu"]
	case containsAny(h, "kwimgs", "kwaicdn", "yximgs", "kuaishou", "kwai", "wsukwai", "oskwai"):
		return presets["kuaishou"]
	case containsAny(h, "toutiao", "365yg", "ixigua"):
		return presets["toutiao"]
	case containsAny(h, "ppxvod", "pipix"):
		return presets["pipixia"]
	case containsAny(h, "izuiyou", "xiaochuankeji"):
		return presets["zuiyou"]
	case containsAny(h, "126.net", "163.com"):
		return presets["netease"]
	case containsAny(h, "doubaocdn", "doubao"):
		return presets["doubao"]
	case containsAny(h, "jimeng", "dreamina"):
		return presets["jimeng"]
	case isTwitterMediaHost(h):
		return presets["twitter"]
	default:
		return presets["douyin"]
	}
}

func isTwitterMediaHost(h string) bool {
	return h == "x.com" || strings.HasSuffix(h, ".x.com") ||
		h == "twitter.com" || strings.HasSuffix(h, ".twitter.com") ||
		h == "twimg.com" || strings.HasSuffix(h, ".twimg.com")
}

func containsAny(s string, subs ...string) bool {
	for _, sub := range subs {
		if strings.Contains(s, sub) {
			return true
		}
	}
	return false
}

func acceptHeaderFor(mediaHint string) string {
	switch mediaHint {
	case "image":
		return "image/avif,image/webp,image/apng,image/svg+xml,image/*;q=0.9,image/heic;q=0.4,image/heif;q=0.4,*/*;q=0.8"
	case "audio":
		return "audio/*,*/*;q=0.8"
	case "video":
		return "video/mp4,video/quicktime,video/x-m4v,video/*;q=0.9,*/*;q=0.8"
	default:
		return "*/*"
	}
}

func detectMediaKind(contentType, mediaHint, finalURL string) string {
	ct := baseMediaType(contentType)
	switch {
	case strings.HasPrefix(ct, "image/"):
		return "image"
	case strings.HasPrefix(ct, "audio/"):
		return "audio"
	case strings.HasPrefix(ct, "video/"):
		return "video"
	}
	if mediaHint == "image" || mediaHint == "video" || mediaHint == "audio" {
		return mediaHint
	}

	if u, err := url.Parse(finalURL); err == nil {
		if ciExt := extractCIFormatExt(u.RawQuery); ciExt != "" {
			return "image"
		}
		p := strings.ToLower(u.Path)
		for _, ext := range []string{".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif", ".heic", ".heif", ".image"} {
			if strings.HasSuffix(p, ext) {
				return "image"
			}
		}
		for _, ext := range []string{".mp3", ".flac", ".m4a", ".ogg", ".wav", ".aac"} {
			if strings.HasSuffix(p, ext) {
				return "audio"
			}
		}
		for _, ext := range []string{".mp4", ".mov", ".webm", ".m4v"} {
			if strings.HasSuffix(p, ext) {
				return "video"
			}
		}
		if isImageCDNHost(strings.ToLower(u.Hostname())) {
			return "image"
		}
	}

	uLower := strings.ToLower(finalURL)
	for _, ext := range []string{".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif", ".heic", ".heif"} {
		if strings.Contains(uLower, ext) {
			return "image"
		}
	}
	for _, ext := range []string{".mp3", ".flac", ".m4a", ".ogg", ".wav", ".aac"} {
		if strings.Contains(uLower, ext) {
			return "audio"
		}
	}
	return "video"
}

func inferFileExtension(contentType, mediaKind, finalURL string) string {
	ct := baseMediaType(contentType)
	switch ct {
	case "image/jpeg", "image/jpg":
		return "jpg"
	case "image/png":
		return "png"
	case "image/webp":
		return "webp"
	case "image/gif":
		return "gif"
	case "image/avif":
		return "avif"
	case "image/heic", "image/heif", "image/heic-sequence", "image/heif-sequence":
		return "heic"
	case "audio/flac", "audio/x-flac":
		return "flac"
	case "audio/mpeg", "audio/mp3":
		return "mp3"
	case "audio/mp4", "audio/x-m4a", "audio/m4a":
		return "m4a"
	case "audio/ogg":
		return "ogg"
	case "audio/wav", "audio/x-wav":
		return "wav"
	case "audio/aac":
		return "aac"
	case "video/quicktime":
		return "mov"
	case "video/webm":
		return "webm"
	case "video/x-m4v":
		return "m4v"
	case "video/mp4":
		return "mp4"
	}
	if u, err := url.Parse(finalURL); err == nil {
		if ciExt := extractCIFormatExt(u.RawQuery); ciExt != "" {
			return ciExt
		}
		p := strings.ToLower(u.Path)
		switch {
		case strings.HasSuffix(p, ".jpeg"):
			return "jpg"
		case strings.HasSuffix(p, ".heif"):
			return "heic"
		}
		for _, ext := range []string{"mp4", "mov", "webm", "m4v", "flac", "mp3", "m4a", "ogg", "wav", "aac", "heic", "avif", "webp", "png", "jpg", "gif"} {
			if strings.HasSuffix(p, "."+ext) {
				return ext
			}
		}
	}
	switch mediaKind {
	case "image":
		return "jpg"
	case "audio":
		return "mp3"
	default:
		return "mp4"
	}
}

func baseMediaType(contentType string) string {
	ct := contentType
	if semi := strings.IndexByte(ct, ';'); semi >= 0 {
		ct = ct[:semi]
	}
	return strings.ToLower(strings.TrimSpace(ct))
}

func isNonMediaContentType(baseCT string) bool {
	if baseCT == "" {
		return false
	}
	if strings.HasPrefix(baseCT, "text/") {
		return true
	}
	switch baseCT {
	case "application/json", "application/xml", "application/xhtml+xml":
		return true
	}
	return strings.HasSuffix(baseCT, "+json") || strings.HasSuffix(baseCT, "+xml")
}

func isGenericBinaryContentType(baseCT string) bool {
	switch baseCT {
	case "", "application/octet-stream", "binary/octet-stream":
		return true
	default:
		return false
	}
}

func hasM4SPath(rawURL string) bool {
	u, err := url.Parse(rawURL)
	if err != nil || u == nil {
		return false
	}
	return strings.HasSuffix(strings.ToLower(u.Path), ".m4s")
}

func isImageCDNHost(host string) bool {
	if host == "" {
		return false
	}
	if strings.HasPrefix(host, "sns-img-") ||
		strings.HasPrefix(host, "sns-webpic-") ||
		strings.HasPrefix(host, "sns-avatar-") ||
		strings.HasPrefix(host, "sns-na-i") ||
		strings.HasPrefix(host, "sns-web-i") {
		return true
	}
	if host == "douyinpic.com" ||
		strings.HasSuffix(host, ".douyinpic.com") ||
		host == "byteimg.com" ||
		strings.HasSuffix(host, ".byteimg.com") ||
		host == "ibytedtos.com" ||
		strings.HasSuffix(host, ".ibytedtos.com") {
		return true
	}
	switch host {
	case "ci.xiaohongshu.com", "ci.rednote.com", "qimg.xiaohongshu.com", "picasso-static.xiaohongshu.com":
		return true
	default:
		return false
	}
}

// extractCIFormatExt extracts normalized image extensions from Data Infinite / ImageView2 query parameters
// such as `?imageView2/2/w/0/format/png` or `?imageView2/format/heic`.
func extractCIFormatExt(rawQuery string) string {
	if rawQuery == "" {
		return ""
	}
	q := strings.ToLower(rawQuery)
	if !strings.Contains(q, "imageview2") && !strings.Contains(q, "image_process") {
		return ""
	}
	const marker = "/format/"
	idx := strings.LastIndex(q, marker)
	if idx < 0 {
		return ""
	}
	rest := q[idx+len(marker):]
	end := len(rest)
	for i := 0; i < len(rest); i++ {
		c := rest[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) {
			end = i
			break
		}
	}
	switch rest[:end] {
	case "jpg", "jpeg":
		return "jpg"
	case "png":
		return "png"
	case "webp":
		return "webp"
	case "gif":
		return "gif"
	case "avif":
		return "avif"
	case "heic", "heif":
		return "heic"
	default:
		return ""
	}
}

func shouldSniffLeadingBytes(statusCode int, contentRange, reqRange string) bool {
	if statusCode == http.StatusOK {
		return true
	}
	if statusCode != http.StatusPartialContent {
		return false
	}
	cr := strings.ToLower(strings.TrimSpace(contentRange))
	if cr != "" {
		return strings.HasPrefix(cr, "bytes 0-") || strings.HasPrefix(cr, "bytes=0-")
	}
	rr := strings.ToLower(strings.TrimSpace(reqRange))
	return rr == "" || strings.HasPrefix(rr, "bytes=0-")
}

func readLeadingBytes(r io.Reader, buf []byte) (int, error) {
	n, err := io.ReadFull(r, buf)
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return n, nil
	}
	return n, err
}

func looksLikeNonMediaPayload(peeked []byte, baseCT string) bool {
	trimmed := trimLeadingSpaceAndBOM(peeked)
	if len(trimmed) < 5 {
		return false
	}
	for _, prefix := range []string{"<!doctype", "<html", "<?xml", "<error"} {
		if hasASCIIFoldPrefix(trimmed, prefix) {
			return true
		}
	}
	if !strings.HasPrefix(baseCT, "image/") && !strings.HasPrefix(baseCT, "video/") && !strings.HasPrefix(baseCT, "audio/") {
		if bytes.HasPrefix(trimmed, []byte(`{"`)) {
			lower := strings.ToLower(string(trimmed))
			for _, key := range []string{`"code"`, `"error"`, `"msg"`, `"message"`, `"status"`} {
				if strings.Contains(lower, key) {
					return true
				}
			}
		}
	}
	return false
}

func trimLeadingSpaceAndBOM(b []byte) []byte {
	if len(b) >= 3 && b[0] == 0xEF && b[1] == 0xBB && b[2] == 0xBF {
		b = b[3:]
	}
	for len(b) > 0 {
		switch b[0] {
		case ' ', '\t', '\r', '\n':
			b = b[1:]
		default:
			return b
		}
	}
	return b
}

func hasASCIIFoldPrefix(b []byte, lowerPrefix string) bool {
	if len(b) < len(lowerPrefix) {
		return false
	}
	for i := 0; i < len(lowerPrefix); i++ {
		c := b[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		if c != lowerPrefix[i] {
			return false
		}
	}
	return true
}

// sniffMediaMagic inspects up to 64 leading bytes (aligned with Android MediaFileType)
// to determine the exact MIME type for extensionless / application/octet-stream CDN objects.
func sniffMediaMagic(peeked []byte) (string, bool) {
	if len(peeked) < magicSniffMinBytes {
		return "", false
	}
	switch {
	case peeked[0] == 0xFF && peeked[1] == 0xD8 && peeked[2] == 0xFF:
		return "image/jpeg", true
	case bytes.HasPrefix(peeked, []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A}):
		return "image/png", true
	case bytes.HasPrefix(peeked, []byte("GIF87a")) || bytes.HasPrefix(peeked, []byte("GIF89a")):
		return "image/gif", true
	case bytes.Equal(peeked[0:4], []byte("RIFF")) && bytes.Equal(peeked[8:12], []byte("WEBP")):
		return "image/webp", true
	case bytes.Equal(peeked[4:8], []byte("ftyp")):
		major := string(peeked[8:12])
		ftypEnd := len(peeked)
		if boxSize := binary.BigEndian.Uint32(peeked[0:4]); boxSize >= 12 && uint64(boxSize) < uint64(ftypEnd) {
			ftypEnd = int(boxSize)
		}
		if major == "avif" || major == "avis" || bytes.Contains(peeked[8:ftypEnd], []byte("avif")) {
			return "image/avif", true
		}
		switch major {
		case "heic", "heix", "hevc", "hevx", "mif1", "msf1":
			return "image/heic", true
		case "qt  ":
			return "video/quicktime", true
		case "M4A ":
			return "audio/mp4", true
		default:
			return "video/mp4", true
		}
	case bytes.HasPrefix(peeked, []byte{0x1A, 0x45, 0xDF, 0xA3}):
		return "video/webm", true
	default:
		return "", false
	}
}

type idleWatchdog struct {
	mu      sync.Mutex
	timer   *time.Timer
	timeout time.Duration
	cancel  context.CancelCauseFunc
	stopped bool
}

func startIdleWatchdog(parent context.Context, idleTimeout time.Duration) (context.Context, *idleWatchdog) {
	ctx, cancel := context.WithCancelCause(parent)
	wd := &idleWatchdog{
		timeout: idleTimeout,
		cancel:  cancel,
	}
	wd.mu.Lock()
	wd.timer = time.AfterFunc(idleTimeout, func() {
		cancel(context.DeadlineExceeded)
	})
	wd.mu.Unlock()
	return ctx, wd
}

func (wd *idleWatchdog) Touch() {
	if wd == nil {
		return
	}
	wd.mu.Lock()
	if !wd.stopped && wd.timer != nil {
		wd.timer.Reset(wd.timeout)
	}
	wd.mu.Unlock()
}

func (wd *idleWatchdog) Stop() {
	if wd == nil {
		return
	}
	wd.mu.Lock()
	wd.stopped = true
	if wd.timer != nil {
		wd.timer.Stop()
	}
	cancel := wd.cancel
	wd.mu.Unlock()
	if cancel != nil {
		cancel(nil)
	}
}

func isUpstreamTimeout(ctx context.Context, parentCtx context.Context, err error) bool {
	if parentCtx != nil && parentCtx.Err() != nil {
		return errors.Is(parentCtx.Err(), context.DeadlineExceeded)
	}
	return errors.Is(err, context.DeadlineExceeded) || errors.Is(context.Cause(ctx), context.DeadlineExceeded)
}

type activityReader struct {
	r  io.Reader
	wd *idleWatchdog
}

func (ar *activityReader) Read(p []byte) (int, error) {
	ar.wd.Touch()
	n, err := ar.r.Read(p)
	if n > 0 {
		ar.wd.Touch()
	}
	return n, err
}

func parseDownloadFlag(dlParam, downloadParam string) bool {
	for _, v := range []string{dlParam, downloadParam} {
		s := strings.ToLower(strings.TrimSpace(v))
		switch s {
		case "1", "true", "yes", "attachment":
			return true
		case "0", "false", "no", "inline":
			return false
		}
	}
	return false
}

func extractProxyParams(r *http.Request) (map[string]string, error) {
	out := make(map[string]string)
	if rawQ := r.URL.RawQuery; rawQ != "" {
		// Locate any unencoded http(s):// spans for `url=` and `audio_url=` individually so:
		// 1) per-parameter unencoded `&` and literal `+` are preserved intact,
		// 2) query-less URL paths (e.g. `/v.mp4&_t=123`) are never corrupted,
		// 3) properly percent-encoded URLs / Base64 proxyurl params are untouched, and
		// 4) colliding inner CDN query keys (`&type=1`, `&key=...`, `&filename=...`) inside an
		//    unencoded URL span never pollute outer proxy params.
		type urlSpan struct {
			key        string
			paramStart int
			valEnd     int
			value      string
		}
		var spans []urlSpan
		for _, urlKey := range []string{"url", "audio_url"} {
			paramStart, valStart, valEnd, extracted := extractUnencodedURLSpan(rawQ, urlKey+"=")
			if paramStart < 0 || extracted == "" {
				continue
			}
			rawVal := rawQ[valStart:valEnd]
			lowerRaw := strings.ToLower(rawVal)
			isLiteralHTTP := strings.HasPrefix(lowerRaw, "http://") || strings.HasPrefix(lowerRaw, "https://")
			if isLiteralHTTP && (strings.ContainsRune(rawVal, '&') || strings.ContainsRune(rawVal, '+')) {
				spans = append(spans, urlSpan{
					key:        urlKey,
					paramStart: paramStart,
					valEnd:     valEnd,
					value:      extracted,
				})
			}
		}

		if len(spans) == 0 {
			for k, vals := range r.URL.Query() {
				if len(vals) > 0 {
					out[strings.ToLower(k)] = vals[0]
				}
			}
		} else {
			// Sort spans (at most 2: "url" and "audio_url") by paramStart and parse only outer segments.
			if len(spans) == 2 && spans[1].paramStart < spans[0].paramStart {
				spans[0], spans[1] = spans[1], spans[0]
			}
			var outerParts []string
			cursor := 0
			for _, sp := range spans {
				if sp.paramStart > cursor {
					if part := strings.Trim(rawQ[cursor:sp.paramStart], "&"); part != "" {
						outerParts = append(outerParts, part)
					}
				}
				if sp.valEnd > cursor {
					cursor = sp.valEnd
				}
			}
			if cursor < len(rawQ) {
				if part := strings.Trim(rawQ[cursor:], "&"); part != "" {
					outerParts = append(outerParts, part)
				}
			}
			if len(outerParts) > 0 {
				outerVals, _ := url.ParseQuery(strings.Join(outerParts, "&"))
				for k, vals := range outerVals {
					if len(vals) > 0 {
						out[strings.ToLower(k)] = vals[0]
					}
				}
			}
			for _, sp := range spans {
				out[sp.key] = sp.value
			}
		}
	}

	if r.Method == http.MethodPost && r.Body != nil {
		ct := strings.ToLower(r.Header.Get("Content-Type"))
		body, err := httpx.ReadBodyLimit(r.Body, 64*1024)
		if err != nil {
			return nil, err
		}
		if len(body) > 0 {
			if strings.Contains(ct, "application/json") {
				var m map[string]any
				if err := json.Unmarshal(body, &m); err != nil {
					return nil, err
				}
				for k, v := range m {
					lk := strings.ToLower(k)
					if out[lk] != "" {
						continue
					}
					switch tv := v.(type) {
					case string:
						out[lk] = tv
					case bool:
						if tv {
							out[lk] = "true"
						} else {
							out[lk] = "false"
						}
					}
				}
			} else {
				vals, err := url.ParseQuery(string(body))
				if err == nil {
					for k, list := range vals {
						if len(list) > 0 && out[strings.ToLower(k)] == "" {
							out[strings.ToLower(k)] = list[0]
						}
					}
				}
			}
		}
	}
	return out, nil
}

func findProxyQueryParamBounds(rawQuery, keyPrefix string) (paramStart, valStart int) {
	lower := strings.ToLower(rawQuery)
	needle := strings.ToLower(strings.TrimSuffix(keyPrefix, "=")) + "="
	if needle == "=" {
		return -1, -1
	}
	offset := 0
	for offset <= len(lower) {
		idx := strings.Index(lower[offset:], needle)
		if idx < 0 {
			return -1, -1
		}
		abs := offset + idx
		if abs == 0 || lower[abs-1] == '&' {
			return abs, abs + len(needle)
		}
		offset = abs + 1
	}
	return -1, -1
}

func isValidPresetTypeParam(val string) bool {
	switch strings.ToLower(strings.TrimSpace(val)) {
	case "auto", "xhs", "rednote", "bili", "ks", "wyy", "x":
		return true
	default:
		_, ok := presets[strings.ToLower(strings.TrimSpace(val))]
		return ok
	}
}

func looksLikeHTTPURLParam(rawVal string) bool {
	s := strings.ToLower(strings.TrimSpace(unescapePercentOnly(rawVal)))
	return strings.HasPrefix(s, "http://") || strings.HasPrefix(s, "https://")
}

func isURLProxyBoundary(currentKey, key, rawVal string) bool {
	switch key {
	case "proxyurl", "audioproxyurl":
		return strings.TrimSpace(rawVal) != ""
	case "audio_url", "url":
		return key != currentKey && looksLikeHTTPURLParam(rawVal)
	default:
		return false
	}
}

func isValidScalarProxyParam(key, rawVal string) bool {
	val := strings.TrimSpace(unescapePercentOnly(rawVal))
	lowerVal := strings.ToLower(val)
	switch key {
	case "type":
		return isValidPresetTypeParam(lowerVal)
	case "mediatype":
		switch lowerVal {
		case "video", "audio", "image", "auto":
			return true
		default:
			return false
		}
	case "dl", "download":
		switch lowerVal {
		case "1", "0", "true", "false", "yes", "no", "attachment", "inline":
			return true
		default:
			return false
		}
	case "filename", "key":
		return val != ""
	default:
		return false
	}
}

func allRemainingAreOuterProxyParams(currentKey, rest string) bool {
	for rest != "" {
		var seg string
		if amp := strings.IndexByte(rest, '&'); amp >= 0 {
			seg = rest[:amp]
			rest = rest[amp+1:]
		} else {
			seg = rest
			rest = ""
		}
		if seg == "" {
			continue
		}
		eq := strings.IndexByte(seg, '=')
		if eq <= 0 {
			return false
		}
		k := strings.ToLower(strings.TrimSpace(seg[:eq]))
		v := seg[eq+1:]
		if isURLProxyBoundary(currentKey, k, v) {
			// A subsequent sibling URL parameter owns its own query tail.
			return true
		}
		if (k == "audio_url" || k == "url") && k != currentKey && strings.TrimSpace(v) != "" {
			// Base64-encoded url/audio_url without unencoded inner '&'.
			continue
		}
		if k == "_" || k == "_t" {
			continue
		}
		if !isValidScalarProxyParam(k, v) {
			return false
		}
	}
	return true
}

func extractUnencodedURLSpan(rawQuery, keyPrefix string) (paramStart, valStart, valEnd int, extracted string) {
	paramStart, valStart = findProxyQueryParamBounds(rawQuery, keyPrefix)
	if valStart < 0 {
		return -1, -1, -1, ""
	}
	currentKey := strings.ToLower(strings.TrimSuffix(keyPrefix, "="))
	tail := rawQuery[valStart:]

	// If the URL value itself is percent-encoded (e.g. `https%3A%2F%2F`), or has no literal `?`
	// before the first `&` (e.g. query-less `/v.mp4&_t=123`), stop immediately at the first `&`.
	if amp := strings.IndexByte(tail, '&'); amp >= 0 {
		lowerFirst := strings.ToLower(tail[:amp])
		if (!strings.HasPrefix(lowerFirst, "http://") && !strings.HasPrefix(lowerFirst, "https://")) ||
			!strings.ContainsRune(lowerFirst, '?') {
			tail = tail[:amp]
			return paramStart, valStart, valStart + len(tail), strings.TrimSpace(unescapePercentOnly(tail))
		}
	}

	// Stop case-insensitively before trailing explicit outer proxy parameters (`&<key>=<val>`).
	search := 0
	for search < len(tail) {
		amp := strings.IndexByte(tail[search:], '&')
		if amp < 0 {
			break
		}
		ampIdx := search + amp
		segStart := ampIdx + 1
		nextAmp := strings.IndexByte(tail[segStart:], '&')
		var seg, afterSeg string
		if nextAmp < 0 {
			seg = tail[segStart:]
		} else {
			seg = tail[segStart : segStart+nextAmp]
			afterSeg = tail[segStart+nextAmp+1:]
		}
		if eq := strings.IndexByte(seg, '='); eq > 0 {
			key := strings.ToLower(strings.TrimSpace(seg[:eq]))
			val := seg[eq+1:]
			if isURLProxyBoundary(currentKey, key, val) ||
				(isValidScalarProxyParam(key, val) && allRemainingAreOuterProxyParams(currentKey, afterSeg)) ||
				((key == "audio_url" || key == "url") && key != currentKey && strings.TrimSpace(val) != "" && allRemainingAreOuterProxyParams(currentKey, afterSeg)) {
				tail = tail[:ampIdx]
				break
			}
		}
		search = segStart
	}

	return paramStart, valStart, valStart + len(tail), strings.TrimSpace(unescapePercentOnly(tail))
}

func extractUnencodedURLQuery(rawQuery, keyPrefix string) string {
	_, _, _, extracted := extractUnencodedURLSpan(rawQuery, keyPrefix)
	return extracted
}

func unescapePercentOnly(s string) string {
	if !strings.ContainsRune(s, '%') {
		return s
	}
	buf := make([]byte, 0, len(s))
	for i := 0; i < len(s); i++ {
		if s[i] == '%' && i+2 < len(s) {
			hi := fromHexChar(s[i+1])
			lo := fromHexChar(s[i+2])
			if hi >= 0 && lo >= 0 {
				buf = append(buf, byte((hi<<4)|lo))
				i += 2
				continue
			}
		}
		buf = append(buf, s[i])
	}
	return string(buf)
}

func fromHexChar(c byte) int {
	switch {
	case c >= '0' && c <= '9':
		return int(c - '0')
	case c >= 'a' && c <= 'f':
		return int(c-'a') + 10
	case c >= 'A' && c <= 'F':
		return int(c-'A') + 10
	default:
		return -1
	}
}

func shortSHA256(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:8])
}

const (
	maxFilenameStemBytes = 160
	maxFilenameStemRunes = 100
)

var windowsReservedDeviceNames = map[string]struct{}{
	"CON": {}, "PRN": {}, "AUX": {}, "NUL": {},
	"COM1": {}, "COM2": {}, "COM3": {}, "COM4": {}, "COM5": {}, "COM6": {}, "COM7": {}, "COM8": {}, "COM9": {},
	"LPT1": {}, "LPT2": {}, "LPT3": {}, "LPT4": {}, "LPT5": {}, "LPT6": {}, "LPT7": {}, "LPT8": {}, "LPT9": {},
}

// buildAttachmentDisposition formats a Content-Disposition attachment header.
// When rawFilename is empty or sanitizes to empty, it preserves the legacy ASCII fallback header.
// When rawFilename sanitizes to a non-empty name, it emits both an ASCII fallback `filename="..."`
// and an RFC 5987 `filename*=UTF-8”...` parameter.
func buildAttachmentDisposition(rawFilename, fallbackASCII, ext string) string {
	sanitized := sanitizeDownloadFilename(rawFilename, ext)
	if sanitized == "" {
		return fmt.Sprintf(`attachment; filename="%s"`, fallbackASCII)
	}
	asciiName := fallbackASCII
	if isSafeHeaderASCIIFilename(sanitized) {
		asciiName = sanitized
	}
	return fmt.Sprintf(`attachment; filename="%s"; filename*=UTF-8''%s`, asciiName, encodeRFC5987(sanitized))
}

var knownMediaDownloadExtensions = []string{
	".jpeg", ".webp", ".avif", ".heic", ".heif", ".flac", ".webm",
	".mp4", ".mkv", ".m4a", ".m4s", ".m4v", ".mov", ".flv",
	".mp3", ".wav", ".ogg", ".aac", ".jpg", ".png", ".gif",
}

// sanitizeDownloadFilename strictly neutralizes header injection, path traversal, Windows-illegal
// characters, and excessive lengths, returning "" when no safe filename stem remains.
func sanitizeDownloadFilename(raw, ext string) string {
	if strings.TrimSpace(raw) == "" {
		return ""
	}
	ext = strings.ToLower(strings.TrimLeft(strings.TrimSpace(ext), "."))

	var b strings.Builder
	b.Grow(len(raw))
	prevSpace := false
	for _, r := range raw {
		if r == utf8.RuneError || r < 0x20 || r == 0x7f || unicode.IsControl(r) || isBidiControlRune(r) {
			continue
		}
		switch r {
		case '/', '\\', ':', '*', '?', '"', '\'', '<', '>', '|', ';':
			if !prevSpace {
				b.WriteByte(' ')
				prevSpace = true
			}
			continue
		}
		if unicode.IsSpace(r) {
			if !prevSpace {
				b.WriteByte(' ')
				prevSpace = true
			}
			continue
		}
		b.WriteRune(r)
		prevSpace = false
	}

	s := b.String()
	// Collapse/neutralize any ".." traversal tokens anywhere in the filename.
	for strings.Contains(s, "..") {
		s = strings.ReplaceAll(s, "..", "")
	}
	s = collapseSpaces(s)
	s = strings.TrimLeft(s, ". ")
	s = strings.TrimRight(s, ". ")
	if s == "" {
		return ""
	}

	// Strip trailing matching or known media extension before appending "."+ext to prevent double extensions.
	stem := s
	suffix := ""
	if ext != "" {
		suffix = "." + ext
		lower := strings.ToLower(s)
		if strings.HasSuffix(lower, "."+ext) {
			stem = s[:len(s)-len(ext)-1]
		} else {
			for _, knownExt := range knownMediaDownloadExtensions {
				if strings.HasSuffix(lower, knownExt) {
					stem = s[:len(s)-len(knownExt)]
					break
				}
			}
		}
	}

	stem = strings.Trim(stem, ". ")
	if stem == "" {
		return ""
	}

	// Neutralize Windows reserved device names (e.g. CON, NUL, COM1) before first dot.
	firstSeg := stem
	if dot := strings.IndexByte(stem, '.'); dot >= 0 {
		firstSeg = stem[:dot]
	}
	if _, reserved := windowsReservedDeviceNames[strings.ToUpper(strings.TrimSpace(firstSeg))]; reserved {
		stem = "_" + stem
	}

	stem = truncateUTF8Safe(stem, maxFilenameStemBytes, maxFilenameStemRunes)
	stem = strings.TrimRight(stem, ". ")
	if stem == "" {
		return ""
	}
	return stem + suffix
}

func isBidiControlRune(r rune) bool {
	return (r >= 0x202A && r <= 0x202E) || (r >= 0x2066 && r <= 0x2069) || r == 0x200E || r == 0x200F || r == 0xFEFF
}

func collapseSpaces(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	prevSpace := false
	for _, r := range s {
		if r == ' ' {
			if !prevSpace {
				b.WriteByte(' ')
				prevSpace = true
			}
			continue
		}
		b.WriteRune(r)
		prevSpace = false
	}
	return strings.TrimSpace(b.String())
}

func truncateUTF8Safe(s string, maxBytes, maxRunes int) string {
	if maxBytes <= 0 || maxRunes <= 0 || s == "" {
		return ""
	}
	if utf8.ValidString(s) && len(s) <= maxBytes && utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	var (
		bytesUsed int
		runesUsed int
		cut       int
	)
	for i := 0; i < len(s); {
		_, rl := utf8.DecodeRuneInString(s[i:])
		if bytesUsed+rl > maxBytes || runesUsed+1 > maxRunes {
			break
		}
		bytesUsed += rl
		runesUsed++
		i += rl
		cut = i
	}
	return s[:cut]
}

func isSafeHeaderASCIIFilename(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < 0x20 || c > 0x7e || c == '"' || c == '\\' || c == ';' || c == '/' {
			return false
		}
	}
	return true
}

// encodeRFC5987 percent-encodes s per RFC 5987 Section 3.2.1 (`attr-char`).
func encodeRFC5987(s string) string {
	const hexUpper = "0123456789ABCDEF"
	var b strings.Builder
	b.Grow(len(s) * 2)
	for i := 0; i < len(s); i++ {
		c := s[i]
		if isRFC5987AttrChar(c) {
			b.WriteByte(c)
		} else {
			b.WriteByte('%')
			b.WriteByte(hexUpper[c>>4])
			b.WriteByte(hexUpper[c&0x0f])
		}
	}
	return b.String()
}

func isRFC5987AttrChar(c byte) bool {
	if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') {
		return true
	}
	switch c {
	case '!', '#', '$', '&', '+', '-', '.', '^', '_', '`', '|', '~':
		return true
	default:
		return false
	}
}

func sanitizeErrorForLog(err error) string {
	if err == nil {
		return ""
	}
	var urlErr *url.Error
	if errors.As(err, &urlErr) && urlErr != nil {
		if urlErr.Err != nil {
			return urlErr.Op + ": " + sanitizeErrorForLog(urlErr.Err)
		}
		return urlErr.Op + ": upstream error"
	}
	return err.Error()
}

func stripControlChars(s string) string {
	return strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, s)
}

func setCORSHeaders(w http.ResponseWriter) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-API-Key, Range, If-Range")
	w.Header().Set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified, Content-Disposition, X-Proxy")
}

func writeProxyError(w http.ResponseWriter, r *http.Request, httpStatus int, code int, msg string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(httpStatus)
	if r != nil && r.Method == http.MethodHead {
		return
	}
	raw, _ := contract.Marshal(contract.Fail(code, msg))
	_, _ = w.Write(raw)
}
