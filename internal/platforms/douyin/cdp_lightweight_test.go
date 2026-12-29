package douyin

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func buildTestQRDataURI(t *testing.T) string {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 80, 80))
	for y := range 80 {
		for x := range 80 {
			if (x/8+y/8)%2 == 0 {
				img.Set(x, y, color.Black)
			} else {
				img.Set(x, y, color.White)
			}
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode test QR png: %v", err)
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
}

// startMockExternalHeadlessShell simulates an external chromedp/headless-shell HTTP + WS CDP endpoint
// so tests verify zero-local-binary operation deterministically offline.
func startMockExternalHeadlessShell(
	t *testing.T,
	onEval func(expr string) string,
	onGetCookies func() []CDPCookie,
) (endpointURL string, browserCloseCalled *atomic.Bool, targetClosedCount *atomic.Int32) {
	t.Helper()
	var sawBrowserClose atomic.Bool
	var closedTargets atomic.Int32

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/json/version" {
			w.Header().Set("Content-Type", "application/json")
			wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/devtools/browser/dy-lite-1"
			_, _ = fmt.Fprintf(w, `{"Browser":"HeadlessChrome/131.0","webSocketDebuggerUrl":%q}`, wsURL)
			return
		}
		if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			http.NotFound(w, r)
			return
		}
		hj, ok := w.(http.Hijacker)
		if !ok {
			return
		}
		conn, rw, err := hj.Hijack()
		if err != nil {
			return
		}
		defer conn.Close()

		secKey := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key"))
		sum := sha1.Sum([]byte(secKey + cdpWSGUID))
		accept := base64.StdEncoding.EncodeToString(sum[:])
		_, _ = fmt.Fprintf(rw, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", accept)
		_ = rw.Flush()

		serveMockExternalCDPConn(conn, rw.Reader, onEval, onGetCookies, &sawBrowserClose, &closedTargets)
	}))
	t.Cleanup(srv.Close)
	return srv.URL, &sawBrowserClose, &closedTargets
}

func serveMockExternalCDPConn(
	conn net.Conn,
	br *bufio.Reader,
	onEval func(expr string) string,
	onGetCookies func() []CDPCookie,
	sawBrowserClose *atomic.Bool,
	closedTargets *atomic.Int32,
) {
	writeFrame := func(payload []byte) error {
		hdr := []byte{0x81}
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
			ID        int64  `json:"id"`
			SessionID string `json:"sessionId"`
			Method    string `json:"method"`
			Params    struct {
				Expression string `json:"expression"`
			} `json:"params"`
		}
		if json.Unmarshal(payload, &req) != nil {
			continue
		}

		var resp map[string]any
		switch req.Method {
		case "Browser.close":
			sawBrowserClose.Store(true)
			resp = map[string]any{"id": req.ID, "result": map[string]any{}}
		case "Target.createBrowserContext":
			resp = map[string]any{"id": req.ID, "result": map[string]any{"browserContextId": "dy-ctx-1"}}
		case "Target.createTarget":
			resp = map[string]any{"id": req.ID, "result": map[string]any{"targetId": "dy-target-1"}}
		case "Target.attachToTarget":
			resp = map[string]any{"id": req.ID, "result": map[string]any{"sessionId": "dy-sess-1"}}
		case "Target.closeTarget":
			closedTargets.Add(1)
			resp = map[string]any{"id": req.ID, "result": map[string]any{"success": true}}
		case "Network.getCookies":
			var cks []CDPCookie
			if onGetCookies != nil {
				cks = onGetCookies()
			}
			resp = map[string]any{"id": req.ID, "sessionId": req.SessionID, "result": map[string]any{"cookies": cks}}
		case "Runtime.evaluate":
			val := "{}"
			if onEval != nil {
				val = onEval(req.Params.Expression)
			}
			resp = map[string]any{
				"id":        req.ID,
				"sessionId": req.SessionID,
				"result": map[string]any{
					"result": map[string]any{"type": "string", "value": val},
				},
			}
		default:
			resp = map[string]any{"id": req.ID, "sessionId": req.SessionID, "result": map[string]any{}}
		}
		outBytes, _ := json.Marshal(resp)
		if writeFrame(outBytes) != nil {
			return
		}
	}
}

func TestDouyinExternalLightweightCDP_ZeroLocalBinaryQRLoginAndEval(t *testing.T) {
	qrURI := buildTestQRDataURI(t)
	var confirmed atomic.Bool

	cdpURL, sawBrowserClose, closedTargets := startMockExternalHeadlessShell(
		t,
		func(expr string) string {
			if strings.Contains(expr, "hasBdms") {
				return `{"ready":true,"captcha":false}`
			}
			if strings.Contains(expr, "/aweme/v1/web/user/profile/self/") {
				return `{"user_id":"dy_lite_u1","nickname":"轻量无头用户","avatar":"https://p3.douyinpic.com/aweme/avatar.jpeg"}`
			}
			if confirmed.Load() {
				return fmt.Sprintf(`{"href":"https://www.douyin.com/","qr_id":"qr_lite_1","qr_status":"3","qr_image":%q}`, qrURI)
			}
			return fmt.Sprintf(`{"href":"https://www.douyin.com/","qr_id":"qr_lite_1","qr_status":"1","qr_image":%q}`, qrURI)
		},
		func() []CDPCookie {
			if !confirmed.Load() {
				return nil
			}
			return []CDPCookie{
				{Name: "sessionid", Value: "dy_remote_cdp_session_123456", Domain: ".douyin.com", Path: "/", Secure: true, HTTPOnly: true},
				{Name: "ttwid", Value: "dy_remote_ttwid", Domain: ".douyin.com", Path: "/", Secure: true},
			}
		},
	)

	// Configure a nonexistent local BrowserBin + a valid external BrowserCDPURL:
	// OmniClip must report BrowserAvailable=true and complete QR login without any local browser binary.
	p := NewWithOptions(Options{
		EnableBrowserAuth: true,
		SessionDir:        t.TempDir(),
		BrowserBin:        filepath.Join(t.TempDir(), "no-local-chrome-installed"),
		BrowserCDPURL:     cdpURL,
	})
	defer func() { _ = p.Close() }()

	sessInfo, ok := p.GetAuthSession().(AuthSessionInfo)
	if !ok || !sessInfo.BrowserAvailable {
		t.Fatalf("expected BrowserAvailable=true via external BrowserCDPURL with zero local binary, got %+v", p.GetAuthSession())
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	createdRaw, err := p.CreateAuthQRCode(ctx, "")
	if err != nil {
		t.Fatalf("CreateAuthQRCode via external CDP failed: %v", err)
	}
	created := createdRaw.(*QRCodeCreateResult)

	confirmed.Store(true)
	statusRaw, err := p.GetAuthQRCodeStatus(ctx, created.SessionID)
	if err != nil {
		t.Fatalf("GetAuthQRCodeStatus via external CDP failed: %v", err)
	}
	status := statusRaw.(*QRCodeStatusResult)
	if status.Status != "confirmed" || !status.LoggedIn || status.Session == nil || !status.Session.BrowserAvailable {
		t.Fatalf("unexpected confirmed QR status via external CDP: %+v", status)
	}

	// Also verify EvalInDouyinPage works against external CDP without spawning local binaries.
	evalOut, err := EvalInDouyinPage(ctx, CDPEvalConfig{
		BrowserBin:    filepath.Join(t.TempDir(), "no-local-chrome-installed"),
		BrowserCDPURL: cdpURL,
		TargetURL:     "https://www.douyin.com/video/7350000000000000001",
		EvalJS:        `Promise.resolve('{"ok":true}')`,
	})
	if err != nil || strings.TrimSpace(evalOut) == "" {
		t.Fatalf("EvalInDouyinPage via external CDP failed: out=%q err=%v", evalOut, err)
	}

	if sawBrowserClose.Load() {
		t.Fatal("external headless-shell MUST NOT receive Browser.close")
	}
	if closedTargets.Load() < 2 {
		t.Fatalf("expected isolated targets to be closed cleanly for QR + Eval, got count=%d", closedTargets.Load())
	}
}
