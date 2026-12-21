package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/httpx"
	"github.com/ZyphrZero/omniclip/internal/platforms/bilibili"
)

const (
	downloadCreateRateLimitRPS   = 1.0
	downloadCreateRateLimitBurst = 10
)

// SetBilibiliDownloadManager injects or replaces the Bilibili DownloadManager on Server (primarily for tests).
func (s *Server) SetBilibiliDownloadManager(dm *bilibili.DownloadManager) {
	if s == nil {
		return
	}
	s.biliDownloadsMu.Lock()
	s.biliDownloads = dm
	s.biliDownloadsMu.Unlock()
}

// BilibiliDownloadManager returns the active Bilibili DownloadManager, or nil if unconfigured.
func (s *Server) BilibiliDownloadManager() *bilibili.DownloadManager {
	if s == nil {
		return nil
	}
	s.biliDownloadsMu.RLock()
	dm := s.biliDownloads
	s.biliDownloadsMu.RUnlock()
	return dm
}

func isBilibiliDownloadPath(p string) bool {
	cleaned := path.Clean(p)
	return cleaned == "/api/v1/bilibili/downloads" || strings.HasPrefix(cleaned, "/api/v1/bilibili/downloads/")
}

// isDisallowedCrossOrigin reports whether r carries a cross-site Fetch Metadata header or a
// cross-origin / opaque-origin ("null") Origin header (including cross-port local origins such as
// http://127.0.0.1:3000 -> 127.0.0.1:8080 where browsers send Sec-Fetch-Site: same-site).
func isDisallowedCrossOrigin(r *http.Request) bool {
	if r == nil {
		return false
	}
	if strings.EqualFold(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")), "cross-site") {
		return true
	}
	if origin := strings.TrimSpace(r.Header.Get("Origin")); origin != "" {
		if strings.EqualFold(origin, "null") {
			return true
		}
		originURL, err := url.Parse(origin)
		if err != nil || (originURL.Scheme != "http" && originURL.Scheme != "https") || !sameOriginHostMatch(originURL, r.Host) {
			return true
		}
	}
	return false
}

// assertSafeBrowserMutation blocks cross-site browser mutations (CSRF / DNS-rebinding / opaque-origin requests)
// when API_KEY is not configured. Non-browser clients (no Origin/Sec-Fetch-Site), same-origin browser requests,
// and requests already authenticated via API_KEY are allowed.
func (s *Server) assertSafeBrowserMutation(w http.ResponseWriter, r *http.Request) bool {
	if s != nil && s.cfg.APIKey != "" {
		return true
	}
	if isDisallowedCrossOrigin(r) {
		setNoStoreHeaders(w)
		writeJSON(w, http.StatusForbidden, contract.Fail(contract.CodeUnauthorized, "禁止跨站修改下载任务，请同源调用或配置 API_KEY"))
		return false
	}
	return true
}

func sameOriginHostMatch(originURL *url.URL, reqHost string) bool {
	if originURL == nil {
		return false
	}
	reqHost = strings.TrimSpace(reqHost)
	if reqHost == "" {
		return false
	}
	origHost, origPort := splitHostPortDefault(originURL.Host, originURL.Scheme)
	targetHost, targetPort := splitHostPortDefault(reqHost, originURL.Scheme)
	if origHost == "" || targetHost == "" {
		return false
	}
	return strings.EqualFold(origHost, targetHost) && origPort == targetPort
}

func splitHostPortDefault(hostport, scheme string) (string, string) {
	defaultPort := ""
	switch strings.ToLower(scheme) {
	case "http":
		defaultPort = "80"
	case "https":
		defaultPort = "443"
	}
	if h, p, err := net.SplitHostPort(hostport); err == nil {
		if p == "" {
			p = defaultPort
		}
		return strings.Trim(h, "[]"), p
	}
	return strings.Trim(hostport, "[]"), defaultPort
}

func (s *Server) handleBilibiliDownloadConfig(w http.ResponseWriter, r *http.Request) {
	setNoStoreHeaders(w)
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusOK, contract.Fail(contract.CodeBadRequest, "仅支持 GET 请求"))
		return
	}
	dm := s.BilibiliDownloadManager()
	if dm == nil {
		writeJSON(w, http.StatusOK, contract.OK(bilibili.DownloadConfigInfo{}, "ok"))
		return
	}
	writeJSON(w, http.StatusOK, contract.OK(dm.ConfigInfo(), "ok"))
}

func (s *Server) handleBilibiliDownloads(w http.ResponseWriter, r *http.Request) {
	setNoStoreHeaders(w)
	switch r.Method {
	case http.MethodGet:
		s.handleBilibiliDownloadList(w, r)
	case http.MethodPost:
		s.handleBilibiliDownloadCreate(w, r)
	default:
		writeJSON(w, http.StatusOK, contract.Fail(contract.CodeBadRequest, "仅支持 GET 或 POST 请求"))
	}
}

func (s *Server) handleBilibiliDownloadList(w http.ResponseWriter, r *http.Request) {
	dm := s.BilibiliDownloadManager()
	if dm == nil {
		writeJSON(w, http.StatusOK, contract.FromError(contract.ErrInternal("哔哩哔哩下载管理器未初始化")))
		return
	}
	tasks, summary := dm.ListTasks(r.URL.Query().Get("status"))
	if tasks == nil {
		tasks = []*bilibili.DownloadTask{}
	}
	writeJSON(w, http.StatusOK, contract.OK(map[string]any{
		"summary": summary,
		"tasks":   tasks,
	}, "ok"))
}

func (s *Server) handleBilibiliDownloadCreate(w http.ResponseWriter, r *http.Request) {
	if !s.assertSafeBrowserMutation(w, r) {
		return
	}
	if s.downloadCreateLimiter != nil {
		clientIP := extractClientIP(r, s.cfg.TrustProxyHeaders)
		if !s.downloadCreateLimiter.Allow(clientIP, time.Now()) {
			w.Header().Set("Retry-After", "1")
			writeJSON(w, http.StatusOK, contract.Fail(contract.CodeTooManyRequests, "下载任务创建过于频繁，请稍后重试"))
			return
		}
	}
	dm := s.BilibiliDownloadManager()
	if dm == nil {
		writeJSON(w, http.StatusOK, contract.FromError(contract.ErrInternal("哔哩哔哩下载管理器未初始化")))
		return
	}
	if r.Body == nil {
		writeJSON(w, http.StatusOK, contract.Fail(contract.CodeBadRequest, "请求体不能为空"))
		return
	}

	maxLimit := s.maxBodyBytes()
	body, err := httpx.ReadBodyLimit(r.Body, maxLimit)
	if err != nil {
		if errors.Is(err, httpx.ErrBodyTooLarge) {
			writeJSON(w, http.StatusOK, contract.Fail(contract.CodeBadRequest, fmt.Sprintf("请求体超过大小限制（当前上限 %s，可通过环境变量 MAX_PARSE_BODY_BYTES 调整）", contract.FormatSize(maxLimit))))
			return
		}
		writeJSON(w, http.StatusOK, contract.Fail(contract.CodeBadRequest, "请求体读取失败"))
		return
	}
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		writeJSON(w, http.StatusOK, contract.Fail(contract.CodeBadRequest, "请求体不能为空"))
		return
	}

	var req bilibili.CreateDownloadRequest
	if err := json.Unmarshal(trimmed, &req); err != nil {
		writeJSON(w, http.StatusOK, contract.Fail(contract.CodeBadRequest, "JSON 请求体格式不正确"))
		return
	}
	if strings.TrimSpace(req.Cookie) == "" {
		req.Cookie = firstNonEmpty(
			r.Header.Get("X-Platform-Cookie"),
			r.Header.Get("X-Cookie"),
		)
	}

	tasks, err := dm.CreateTasks(r.Context(), req)
	if err != nil {
		writeJSON(w, http.StatusOK, contract.FromError(err))
		return
	}
	if tasks == nil {
		tasks = []*bilibili.DownloadTask{}
	}
	var firstTask *bilibili.DownloadTask
	if len(tasks) > 0 {
		firstTask = tasks[0]
	}
	writeJSON(w, http.StatusOK, contract.OK(map[string]any{
		"task":  firstTask,
		"tasks": tasks,
	}, "ok"))
}

func (s *Server) handleBilibiliDownloadByID(w http.ResponseWriter, r *http.Request) {
	setNoStoreHeaders(w)
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeJSON(w, http.StatusOK, contract.Fail(contract.CodeBadRequest, "缺少下载任务 ID"))
		return
	}

	switch r.Method {
	case http.MethodGet:
		dm := s.BilibiliDownloadManager()
		if dm == nil {
			writeJSON(w, http.StatusOK, contract.FromError(contract.ErrInternal("哔哩哔哩下载管理器未初始化")))
			return
		}
		task, err := dm.GetTask(id)
		if err != nil {
			writeJSON(w, http.StatusOK, contract.FromError(err))
			return
		}
		writeJSON(w, http.StatusOK, contract.OK(task, "ok"))

	case http.MethodDelete:
		if !s.assertSafeBrowserMutation(w, r) {
			return
		}
		dm := s.BilibiliDownloadManager()
		if dm == nil {
			writeJSON(w, http.StatusOK, contract.FromError(contract.ErrInternal("哔哩哔哩下载管理器未初始化")))
			return
		}
		deleteFiles := true
		if rawDF := strings.TrimSpace(r.URL.Query().Get("delete_files")); rawDF != "" {
			switch strings.ToLower(rawDF) {
			case "1", "true", "yes", "on":
				deleteFiles = true
			case "0", "false", "no", "off":
				deleteFiles = false
			default:
				writeJSON(w, http.StatusOK, contract.Fail(contract.CodeBadRequest, "参数 delete_files 仅支持 true 或 false"))
				return
			}
		}
		filesRemoved, err := dm.DeleteTask(id, deleteFiles)
		if err != nil {
			writeJSON(w, http.StatusOK, contract.FromError(err))
			return
		}
		writeJSON(w, http.StatusOK, contract.OK(map[string]any{
			"id":            id,
			"deleted":       true,
			"files_removed": filesRemoved,
		}, "ok"))

	default:
		writeJSON(w, http.StatusOK, contract.Fail(contract.CodeBadRequest, "仅支持 GET 或 DELETE 请求"))
	}
}

func (s *Server) handleBilibiliDownloadPause(w http.ResponseWriter, r *http.Request) {
	setNoStoreHeaders(w)
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusOK, contract.Fail(contract.CodeBadRequest, "仅支持 POST 请求"))
		return
	}
	if !s.assertSafeBrowserMutation(w, r) {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeJSON(w, http.StatusOK, contract.Fail(contract.CodeBadRequest, "缺少下载任务 ID"))
		return
	}
	dm := s.BilibiliDownloadManager()
	if dm == nil {
		writeJSON(w, http.StatusOK, contract.FromError(contract.ErrInternal("哔哩哔哩下载管理器未初始化")))
		return
	}
	task, err := dm.PauseTask(id)
	if err != nil {
		writeJSON(w, http.StatusOK, contract.FromError(err))
		return
	}
	writeJSON(w, http.StatusOK, contract.OK(task, "ok"))
}

func (s *Server) handleBilibiliDownloadResume(w http.ResponseWriter, r *http.Request) {
	setNoStoreHeaders(w)
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusOK, contract.Fail(contract.CodeBadRequest, "仅支持 POST 请求"))
		return
	}
	if !s.assertSafeBrowserMutation(w, r) {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeJSON(w, http.StatusOK, contract.Fail(contract.CodeBadRequest, "缺少下载任务 ID"))
		return
	}
	dm := s.BilibiliDownloadManager()
	if dm == nil {
		writeJSON(w, http.StatusOK, contract.FromError(contract.ErrInternal("哔哩哔哩下载管理器未初始化")))
		return
	}

	var cookie string
	if r.Body != nil {
		maxLimit := s.maxBodyBytes()
		body, err := httpx.ReadBodyLimit(r.Body, maxLimit)
		if err != nil {
			if errors.Is(err, httpx.ErrBodyTooLarge) {
				writeJSON(w, http.StatusOK, contract.Fail(contract.CodeBadRequest, fmt.Sprintf("请求体超过大小限制（当前上限 %s，可通过环境变量 MAX_PARSE_BODY_BYTES 调整）", contract.FormatSize(maxLimit))))
				return
			}
			writeJSON(w, http.StatusOK, contract.Fail(contract.CodeBadRequest, "请求体读取失败"))
			return
		}
		trimmed := bytes.TrimSpace(body)
		if len(trimmed) > 0 {
			var payload struct {
				Cookie string `json:"cookie"`
			}
			if err := json.Unmarshal(trimmed, &payload); err != nil {
				writeJSON(w, http.StatusOK, contract.Fail(contract.CodeBadRequest, "JSON 请求体格式不正确"))
				return
			}
			cookie = strings.TrimSpace(payload.Cookie)
		}
	}
	if cookie == "" {
		cookie = firstNonEmpty(
			r.Header.Get("X-Platform-Cookie"),
			r.Header.Get("X-Cookie"),
		)
	}

	task, err := dm.ResumeTask(id, cookie)
	if err != nil {
		writeJSON(w, http.StatusOK, contract.FromError(err))
		return
	}
	writeJSON(w, http.StatusOK, contract.OK(task, "ok"))
}

func (s *Server) handleBilibiliDownloadFile(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		writeDownloadBinaryError(w, r, http.StatusMethodNotAllowed, contract.Fail(contract.CodeBadRequest, "仅支持 GET 或 HEAD 请求"))
		return
	}

	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		badErr := contract.ErrBadRequest("缺少下载任务 ID")
		writeDownloadBinaryError(w, r, httpStatusForAuthBinaryError(badErr), contract.FromError(badErr))
		return
	}
	dm := s.BilibiliDownloadManager()
	if dm == nil {
		intErr := contract.ErrInternal("哔哩哔哩下载管理器未初始化")
		writeDownloadBinaryError(w, r, httpStatusForAuthBinaryError(intErr), contract.FromError(intErr))
		return
	}

	assetName := strings.TrimSpace(r.URL.Query().Get("asset"))
	inline := parseBoolFlag(r.URL.Query().Get("inline"))

	absPath, downloadName, contentType, err := dm.ResolveTaskFile(id, assetName)
	if err != nil {
		writeDownloadBinaryError(w, r, httpStatusForAuthBinaryError(err), contract.FromError(err))
		return
	}

	f, err := os.Open(absPath)
	if err != nil {
		nfErr := contract.ErrNotFound("下载文件不存在或无法读取")
		writeDownloadBinaryError(w, r, httpStatusForAuthBinaryError(nfErr), contract.FromError(nfErr))
		return
	}
	defer func() { _ = f.Close() }()

	stat, err := f.Stat()
	if err != nil || stat.IsDir() || !stat.Mode().IsRegular() {
		nfErr := contract.ErrNotFound("下载文件不存在或类型无效")
		writeDownloadBinaryError(w, r, httpStatusForAuthBinaryError(nfErr), contract.FromError(nfErr))
		return
	}

	if strings.TrimSpace(contentType) == "" {
		contentType = "application/octet-stream"
	}
	disposition := "attachment"
	if inline {
		disposition = "inline"
	}

	w.Header().Set("Content-Type", contentType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("Content-Disposition", buildDownloadContentDisposition(disposition, downloadName))

	iw := &serveContent416Interceptor{
		ResponseWriter: w,
		method:         r.Method,
		size:           stat.Size(),
	}
	http.ServeContent(iw, r, downloadName, stat.ModTime(), f)
}

// serveContent416Interceptor translates http.ServeContent's plain-text 416 Range error into a
// Unified JSON Format 3.0 ErrorResponse (and suppresses body bytes on HEAD requests).
type serveContent416Interceptor struct {
	http.ResponseWriter
	method      string
	size        int64
	intercepted bool
	wroteHeader bool
}

func (iw *serveContent416Interceptor) WriteHeader(status int) {
	if iw.wroteHeader {
		return
	}
	iw.wroteHeader = true
	if status == http.StatusRequestedRangeNotSatisfiable {
		iw.intercepted = true
		h := iw.ResponseWriter.Header()
		h.Set("Content-Type", "application/json; charset=utf-8")
		h.Set("Cache-Control", "private, no-store")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Accept-Ranges", "bytes")
		if h.Get("Content-Range") == "" {
			h.Set("Content-Range", fmt.Sprintf("bytes */%d", iw.size))
		}
		h.Del("Content-Disposition")
		iw.ResponseWriter.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
		if iw.method != http.MethodHead {
			raw, mErr := contract.Marshal(contract.Fail(contract.CodeBadRequest, "请求的 Range 字节范围无效或超出文件大小"))
			if mErr != nil {
				_, _ = iw.ResponseWriter.Write([]byte(`{"code":400,"msg":"请求的 Range 字节范围无效或超出文件大小","data":[]}`))
			} else {
				_, _ = iw.ResponseWriter.Write(raw)
			}
		}
		return
	}
	iw.ResponseWriter.WriteHeader(status)
}

func (iw *serveContent416Interceptor) Write(p []byte) (int, error) {
	if !iw.wroteHeader {
		iw.WriteHeader(http.StatusOK)
	}
	if iw.intercepted {
		return len(p), nil
	}
	return iw.ResponseWriter.Write(p)
}

func (iw *serveContent416Interceptor) Flush() {
	if fl, ok := iw.ResponseWriter.(http.Flusher); ok {
		fl.Flush()
	}
}

func writeDownloadBinaryError(w http.ResponseWriter, r *http.Request, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	if r != nil && r.Method == http.MethodHead {
		return
	}
	raw, mErr := contract.Marshal(payload)
	if mErr != nil {
		_, _ = w.Write([]byte(`{"code":500,"msg":"响应序列化失败","data":[]}`))
		return
	}
	_, _ = w.Write(raw)
}

func buildDownloadContentDisposition(disposition, rawName string) string {
	if disposition != "inline" {
		disposition = "attachment"
	}
	cleanName := sanitizeServedFilename(rawName)
	if cleanName == "" {
		cleanName = "download.bin"
	}
	asciiFallback := buildSafeASCIIFallbackFilename(cleanName)
	return fmt.Sprintf(`%s; filename="%s"; filename*=UTF-8''%s`, disposition, asciiFallback, encodeRFC5987Value(cleanName))
}

func sanitizeServedFilename(raw string) string {
	var b strings.Builder
	b.Grow(len(raw))
	for _, r := range raw {
		if r == utf8.RuneError || r < 0x20 || r == 0x7f || unicode.IsControl(r) || isBidiRune(r) {
			continue
		}
		switch r {
		case '/', '\\', '"', ';':
			b.WriteByte('_')
		default:
			b.WriteRune(r)
		}
	}
	s := strings.TrimSpace(b.String())
	for strings.Contains(s, "..") {
		s = strings.ReplaceAll(s, "..", "_")
	}
	return strings.Trim(s, ". ")
}

func isBidiRune(r rune) bool {
	return (r >= 0x202A && r <= 0x202E) || (r >= 0x2066 && r <= 0x2069) || r == 0x200E || r == 0x200F || r == 0xFEFF
}

func buildSafeASCIIFallbackFilename(cleanName string) string {
	ext := filepath.Ext(cleanName)
	stem := strings.TrimSuffix(cleanName, ext)

	var asciiExt strings.Builder
	for i := 0; i < len(ext); i++ {
		c := ext[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' {
			asciiExt.WriteByte(c)
		}
	}
	safeExt := asciiExt.String()

	var asciiStem strings.Builder
	prevUnderscore := false
	for i := 0; i < len(stem); i++ {
		c := stem[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '.' || c == ' ' {
			asciiStem.WriteByte(c)
			prevUnderscore = false
		} else if c == '_' {
			if !prevUnderscore {
				asciiStem.WriteByte('_')
				prevUnderscore = true
			}
		} else if !prevUnderscore {
			asciiStem.WriteByte('_')
			prevUnderscore = true
		}
	}
	safeStem := strings.Trim(asciiStem.String(), " ._")
	if safeStem == "" {
		safeStem = "download"
	}
	return safeStem + safeExt
}

func encodeRFC5987Value(s string) string {
	const hexUpper = "0123456789ABCDEF"
	var b strings.Builder
	b.Grow(len(s) * 2)
	for i := 0; i < len(s); i++ {
		c := s[i]
		if isRFC5987Char(c) {
			b.WriteByte(c)
		} else {
			b.WriteByte('%')
			b.WriteByte(hexUpper[c>>4])
			b.WriteByte(hexUpper[c&0x0f])
		}
	}
	return b.String()
}

func isRFC5987Char(c byte) bool {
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
