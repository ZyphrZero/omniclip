package headlesscdp

import (
	"bufio"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestIsHeadlessShellBinaryAndBuildLaunchArgs(t *testing.T) {
	shellBins := []string{
		"chrome-headless-shell",
		"chrome-headless-shell.exe",
		"/headless-shell/headless-shell",
		`C:\tools\chrome-headless-shell\chrome-headless-shell.exe`,
		"/usr/lib/chromium/chromium-headless-shell",
		"/usr/bin/headless_shell",
	}
	for _, b := range shellBins {
		if !IsHeadlessShellBinary(b) {
			t.Errorf("IsHeadlessShellBinary(%q) = false, want true", b)
		}
	}

	fullBins := []string{
		"",
		"google-chrome",
		"chromium",
		`C:\Program Files\Google\Chrome\Application\chrome.exe`,
		"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
	}
	for _, b := range fullBins {
		if IsHeadlessShellBinary(b) {
			t.Errorf("IsHeadlessShellBinary(%q) = true, want false", b)
		}
	}

	t.Setenv("BROWSER_NO_SANDBOX", "false")
	shellArgs := BuildLaunchArgs("/headless-shell/chrome-headless-shell", 9222, "/tmp/prof", []string{"--no-proxy-server"}, "")
	if !slices.Contains(shellArgs, "--headless") {
		t.Fatalf("expected --headless for chrome-headless-shell, got %v", shellArgs)
	}
	if slices.Contains(shellArgs, "--headless=new") {
		t.Fatalf("chrome-headless-shell must NOT receive --headless=new, got %v", shellArgs)
	}
	if !slices.Contains(shellArgs, "--disable-dev-shm-usage") {
		t.Fatalf("expected --disable-dev-shm-usage in launch args, got %v", shellArgs)
	}
	if shellArgs[len(shellArgs)-1] != "about:blank" {
		t.Fatalf("expected default trailing URL about:blank, got %q", shellArgs[len(shellArgs)-1])
	}

	fullArgs := BuildLaunchArgs("/usr/bin/google-chrome", 9223, "/tmp/prof2", nil, "https://example.com")
	if !slices.Contains(fullArgs, "--headless=new") {
		t.Fatalf("expected --headless=new for full desktop Chrome binary, got %v", fullArgs)
	}
	if !slices.Contains(fullArgs, "--disable-extensions") {
		t.Fatalf("expected --disable-extensions for full desktop Chrome binary, got %v", fullArgs)
	}

	t.Setenv("BROWSER_NO_SANDBOX", "true")
	sandboxOffArgs := BuildLaunchArgs("/headless-shell/headless-shell", 9224, "/tmp/prof3", nil, "about:blank")
	if !slices.Contains(sandboxOffArgs, "--no-sandbox") || !slices.Contains(sandboxOffArgs, "--disable-setuid-sandbox") {
		t.Fatalf("expected --no-sandbox when BROWSER_NO_SANDBOX=true, got %v", sandboxOffArgs)
	}
}

func TestDiscoverBinaryPrefersHeadlessShellAndHonorsEnvPrecedence(t *testing.T) {
	dir := t.TempDir()
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	makeExec := func(name string) string {
		p := filepath.Join(dir, name+ext)
		if err := os.WriteFile(p, []byte("mock-bin"), 0o755); err != nil {
			t.Fatalf("write %s: %v", p, err)
		}
		return p
	}

	shellPath := makeExec("chrome-headless-shell")
	_ = makeExec("chromium")
	globalOverride := makeExec("custom-global-shell")
	platformOverride := makeExec("custom-platform-shell")

	t.Setenv("PATH", dir)
	t.Setenv("BROWSER_BIN", "")
	t.Setenv("TEST_PLATFORM_BROWSER_BIN", "")

	// 1. With both chrome-headless-shell and chromium in PATH, lightweight chrome-headless-shell wins.
	got, err := DiscoverBinary("", "TEST_PLATFORM_BROWSER_BIN")
	if err != nil {
		t.Fatalf("DiscoverBinary from PATH failed: %v", err)
	}
	if !strings.EqualFold(filepath.Clean(got), filepath.Clean(shellPath)) {
		t.Fatalf("expected lightweight chrome-headless-shell %q to win over chromium, got %q", shellPath, got)
	}

	// 2. Global BROWSER_BIN overrides PATH auto-detection.
	t.Setenv("BROWSER_BIN", globalOverride)
	gotGlobal, err := DiscoverBinary("", "TEST_PLATFORM_BROWSER_BIN")
	if err != nil || filepath.Clean(gotGlobal) != filepath.Clean(globalOverride) {
		t.Fatalf("expected BROWSER_BIN %q, got %q err=%v", globalOverride, gotGlobal, err)
	}

	// 3. Platform-specific env var overrides global BROWSER_BIN.
	t.Setenv("TEST_PLATFORM_BROWSER_BIN", platformOverride)
	gotPlat, err := DiscoverBinary("", "TEST_PLATFORM_BROWSER_BIN")
	if err != nil || filepath.Clean(gotPlat) != filepath.Clean(platformOverride) {
		t.Fatalf("expected TEST_PLATFORM_BROWSER_BIN %q, got %q err=%v", platformOverride, gotPlat, err)
	}

	// 4. Explicit nonexistent path fails fast without silent fallback.
	if _, err := DiscoverBinary(filepath.Join(dir, "missing-shell"), "TEST_PLATFORM_BROWSER_BIN"); !errors.Is(err, ErrBinaryNotFound) {
		t.Fatalf("expected ErrBinaryNotFound for explicit missing binary, got %v", err)
	}
}

func TestValidateAndSanitizeEndpointURL_SecurityBounds(t *testing.T) {
	// Sanitize strips userinfo, query tokens, and fragments.
	rawWithSecrets := "wss://admin:super_secret_pw@127.0.0.1:9222/devtools/browser/abc?token=secret_api_key#frag"
	sanitized := SanitizeEndpointURL(rawWithSecrets)
	if strings.Contains(sanitized, "super_secret_pw") || strings.Contains(sanitized, "secret_api_key") || strings.Contains(sanitized, "frag") {
		t.Fatalf("SanitizeEndpointURL leaked credentials: %q", sanitized)
	}
	if sanitized != "wss://127.0.0.1:9222/devtools/browser/abc" {
		t.Fatalf("unexpected SanitizeEndpointURL output: %q", sanitized)
	}

	// Unencrypted ws:// or http:// to public IP must be rejected.
	for _, pubPlain := range []string{
		"ws://8.8.8.8:9222/devtools/browser/1",
		"http://1.1.1.1:9222",
	} {
		if _, err := ValidateEndpointURL(pubPlain); !errors.Is(err, ErrInsecurePublicEndpoint) {
			t.Fatalf("ValidateEndpointURL(%q) expected ErrInsecurePublicEndpoint, got %v", pubPlain, err)
		}
	}

	// Cloud metadata link-local, unspecified, multicast, and bad schemes must be rejected even over TLS.
	for _, bad := range []string{
		"http://169.254.169.254:9222",
		"https://169.254.169.254:9222",
		"ws://[fe80::1]:9222",
		"http://0.0.0.0:9222",
		"ws://[::]:9222",
		"file:///etc/passwd",
		"ftp://127.0.0.1:9222",
	} {
		if _, err := ValidateEndpointURL(bad); err == nil {
			t.Fatalf("ValidateEndpointURL(%q) unexpectedly succeeded", bad)
		}
	}

	// Loopback, RFC1918 private container IPs, and TLS wss/https endpoints pass validation.
	for _, okURL := range []string{
		"http://127.0.0.1:9222",
		"ws://[::1]:9222/devtools/browser/1",
		"http://172.18.0.5:9222",
		"http://headless-shell:9222",
		"wss://93.184.216.34:443/cdp",
	} {
		if _, err := ValidateEndpointURL(okURL); err != nil {
			t.Fatalf("ValidateEndpointURL(%q) failed unexpectedly: %v", okURL, err)
		}
	}
}

// mockRemoteCDPServer simulates an external chromedp/headless-shell instance over HTTP + RFC 6455 WebSocket.
type mockRemoteCDPServer struct {
	mu                     sync.Mutex
	requireLocalhostHeader bool
	unsupportedBrowserCtx  bool
	methods                []string
	sessionMethods         []string
	sawBrowserClose        atomic.Bool
	closedTargets          []string
	disposedContexts       []string
	storedCookies          []Cookie
}

func (m *mockRemoteCDPServer) handler(t *testing.T) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if m.requireLocalhostHeader && r.Host != "localhost" {
			http.Error(w, "Host header is specified and is not an IP address or localhost.", http.StatusInternalServerError)
			return
		}

		if r.URL.Path == "/json/version" {
			w.Header().Set("Content-Type", "application/json")
			// Intentionally return a hostile host in webSocketDebuggerUrl to verify host-pinning SSRF protection.
			_, _ = io.WriteString(w, `{"Browser":"HeadlessChrome/131.0","webSocketDebuggerUrl":"ws://evil.attacker.invalid:9999/devtools/browser/mock-b1"}`)
			return
		}

		if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			http.NotFound(w, r)
			return
		}
		if r.URL.Path != "/devtools/browser/mock-b1" {
			http.Error(w, "unexpected ws path: "+r.URL.Path, http.StatusNotFound)
			return
		}

		hj, ok := w.(http.Hijacker)
		if !ok {
			t.Errorf("ResponseWriter does not support Hijacker")
			return
		}
		conn, rw, err := hj.Hijack()
		if err != nil {
			return
		}
		defer conn.Close()

		secKey := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key"))
		sum := sha1.Sum([]byte(secKey + wsGUID))
		accept := base64.StdEncoding.EncodeToString(sum[:])
		_, _ = fmt.Fprintf(rw, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", accept)
		_ = rw.Flush()

		m.serveWSLoop(conn, rw.Reader)
	})
}

func (m *mockRemoteCDPServer) serveWSLoop(conn net.Conn, br *bufio.Reader) {
	writeFrame := func(opcode byte, payload []byte) error {
		hdr := []byte{0x80 | opcode}
		n := len(payload)
		switch {
		case n < 126:
			hdr = append(hdr, byte(n))
		case n <= 65535:
			hdr = append(hdr, 126, byte(n>>8), byte(n))
		default:
			var ext [8]byte
			binary.BigEndian.PutUint64(ext[:], uint64(n))
			hdr = append(hdr, 127)
			hdr = append(hdr, ext[:]...)
		}
		if _, err := conn.Write(hdr); err != nil {
			return err
		}
		_, err := conn.Write(payload)
		return err
	}

	for {
		var h [2]byte
		if _, err := io.ReadFull(br, h[:]); err != nil {
			return
		}
		opcode := h[0] & 0x0F
		masked := (h[1] & 0x80) != 0
		length := uint64(h[1] & 0x7F)
		switch length {
		case 126:
			var ext [2]byte
			if _, err := io.ReadFull(br, ext[:]); err != nil {
				return
			}
			length = uint64(binary.BigEndian.Uint16(ext[:]))
		case 127:
			var ext [8]byte
			if _, err := io.ReadFull(br, ext[:]); err != nil {
				return
			}
			length = binary.BigEndian.Uint64(ext[:])
		}
		var mask [4]byte
		if masked {
			if _, err := io.ReadFull(br, mask[:]); err != nil {
				return
			}
		}
		payload := make([]byte, int(length))
		if _, err := io.ReadFull(br, payload); err != nil {
			return
		}
		if masked {
			for i := range payload {
				payload[i] ^= mask[i%4]
			}
		}
		if opcode == 0x8 {
			return
		}
		if opcode != 0x1 {
			continue
		}

		var req struct {
			ID        int64           `json:"id"`
			SessionID string          `json:"sessionId"`
			Method    string          `json:"method"`
			Params    json.RawMessage `json:"params"`
		}
		if json.Unmarshal(payload, &req) != nil {
			continue
		}

		m.mu.Lock()
		if req.SessionID == "" {
			m.methods = append(m.methods, req.Method)
		} else {
			m.sessionMethods = append(m.sessionMethods, req.SessionID+":"+req.Method)
		}

		var resp map[string]any
		switch req.Method {
		case "Browser.close":
			m.sawBrowserClose.Store(true)
			resp = map[string]any{"id": req.ID, "result": map[string]any{}}
		case "Target.createBrowserContext":
			if m.unsupportedBrowserCtx {
				resp = map[string]any{
					"id":    req.ID,
					"error": map[string]any{"code": -32601, "message": "'Target.createBrowserContext' wasn't found"},
				}
			} else {
				resp = map[string]any{"id": req.ID, "result": map[string]any{"browserContextId": "ctx-iso-1"}}
			}
		case "Target.createTarget":
			resp = map[string]any{"id": req.ID, "result": map[string]any{"targetId": "target-page-1"}}
		case "Target.attachToTarget":
			resp = map[string]any{"id": req.ID, "result": map[string]any{"sessionId": "flat-sess-1"}}
		case "Target.closeTarget":
			var p struct {
				TargetID string `json:"targetId"`
			}
			_ = json.Unmarshal(req.Params, &p)
			m.closedTargets = append(m.closedTargets, p.TargetID)
			resp = map[string]any{"id": req.ID, "result": map[string]any{"success": true}}
		case "Target.disposeBrowserContext":
			var p struct {
				BrowserContextID string `json:"browserContextId"`
			}
			_ = json.Unmarshal(req.Params, &p)
			m.disposedContexts = append(m.disposedContexts, p.BrowserContextID)
			resp = map[string]any{"id": req.ID, "result": map[string]any{}}
		case "Network.setCookies":
			var p struct {
				Cookies []Cookie `json:"cookies"`
			}
			_ = json.Unmarshal(req.Params, &p)
			m.storedCookies = append([]Cookie(nil), p.Cookies...)
			resp = map[string]any{"id": req.ID, "sessionId": req.SessionID, "result": map[string]any{}}
		case "Network.getCookies":
			resp = map[string]any{"id": req.ID, "sessionId": req.SessionID, "result": map[string]any{"cookies": m.storedCookies}}
		case "Runtime.evaluate":
			resp = map[string]any{
				"id":        req.ID,
				"sessionId": req.SessionID,
				"result": map[string]any{
					"result": map[string]any{"type": "string", "value": "remote-eval-ok"},
				},
			}
		default:
			resp = map[string]any{"id": req.ID, "sessionId": req.SessionID, "result": map[string]any{}}
		}
		m.mu.Unlock()

		outBytes, _ := json.Marshal(resp)
		if writeFrame(0x1, outBytes) != nil {
			return
		}
	}
}

func TestConnectRemotePage_IsolatedContextHostPinningAndCleanDispose(t *testing.T) {
	mockCDP := &mockRemoteCDPServer{
		requireLocalhostHeader: true, // Simulates Docker headless-shell rejecting non-localhost Host headers
	}
	srv := httptest.NewServer(mockCDP.handler(t))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// Connect via http://127.0.0.1:<port> (and test ws:// root fallback on a second session).
	sess, err := ConnectRemotePage(ctx, srv.URL, "https://www.douyin.com/")
	if err != nil {
		t.Fatalf("ConnectRemotePage via HTTP endpoint failed: %v", err)
	}

	if err := sess.SetCookies(ctx, []Cookie{{Name: "sessionid", Value: "iso_tok_1", Domain: ".douyin.com", Path: "/", Secure: true}}); err != nil {
		t.Fatalf("SetCookies failed: %v", err)
	}
	gotCookies, err := sess.GetCookies(ctx, []string{"https://www.douyin.com/"})
	if err != nil || len(gotCookies) != 1 || gotCookies[0].Value != "iso_tok_1" {
		t.Fatalf("GetCookies unexpected: %+v err=%v", gotCookies, err)
	}
	val, err := sess.EvalString(ctx, "window.location.href", false)
	if err != nil || val != "remote-eval-ok" {
		t.Fatalf("EvalString unexpected: val=%q err=%v", val, err)
	}

	sess.Close()

	if mockCDP.sawBrowserClose.Load() {
		t.Fatal("RemoteSession.Close() MUST NOT send Browser.close to shared external headless-shell")
	}

	mockCDP.mu.Lock()
	closedTargets := slices.Clone(mockCDP.closedTargets)
	disposedCtx := slices.Clone(mockCDP.disposedContexts)
	sessMethods := slices.Clone(mockCDP.sessionMethods)
	mockCDP.mu.Unlock()

	if !slices.Equal(closedTargets, []string{"target-page-1"}) {
		t.Fatalf("expected Target.closeTarget for target-page-1, got %v", closedTargets)
	}
	if !slices.Equal(disposedCtx, []string{"ctx-iso-1"}) {
		t.Fatalf("expected Target.disposeBrowserContext for ctx-iso-1, got %v", disposedCtx)
	}
	for _, want := range []string{
		"flat-sess-1:Page.enable",
		"flat-sess-1:Network.enable",
		"flat-sess-1:Page.addScriptToEvaluateOnNewDocument",
		"flat-sess-1:Page.navigate",
		"flat-sess-1:Runtime.evaluate",
	} {
		if !slices.Contains(sessMethods, want) {
			t.Errorf("missing expected flattened session method %q in %v", want, sessMethods)
		}
	}

	// Also verify ws://127.0.0.1:<port> root URL fallback + graceful fallback when createBrowserContext is unsupported.
	mockFallback := &mockRemoteCDPServer{unsupportedBrowserCtx: true}
	srvFallback := httptest.NewServer(mockFallback.handler(t))
	defer srvFallback.Close()

	wsRootURL := "ws" + strings.TrimPrefix(srvFallback.URL, "http")
	sess2, err := ConnectRemotePage(ctx, wsRootURL, "about:blank")
	if err != nil {
		t.Fatalf("ConnectRemotePage via ws:// root fallback failed: %v", err)
	}
	sess2.Close()

	mockFallback.mu.Lock()
	defer mockFallback.mu.Unlock()
	if len(mockFallback.closedTargets) != 1 || len(mockFallback.disposedContexts) != 0 {
		t.Fatalf("expected target cleanup without browserContext disposal on fallback, closed=%v disposed=%v",
			mockFallback.closedTargets, mockFallback.disposedContexts)
	}
}
