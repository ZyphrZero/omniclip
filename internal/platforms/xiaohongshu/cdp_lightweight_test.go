package xiaohongshu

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

func buildTestXHSQRDataURI(t *testing.T) string {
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
		t.Fatalf("encode test XHS QR png: %v", err)
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
}

func TestXiaohongshuExternalLightweightCDP_ZeroLocalBinaryQRLogin(t *testing.T) {
	qrURI := buildTestXHSQRDataURI(t)
	var confirmed atomic.Bool
	var sawBrowserClose atomic.Bool
	var closedTargets atomic.Int32

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/json/version" {
			w.Header().Set("Content-Type", "application/json")
			wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/devtools/browser/xhs-lite-1"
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
		sum := sha1.Sum([]byte(secKey + wsGUID))
		accept := base64.StdEncoding.EncodeToString(sum[:])
		_, _ = fmt.Fprintf(rw, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", accept)
		_ = rw.Flush()

		serveMockXHSExternalCDPConn(conn, rw.Reader, qrURI, &confirmed, &sawBrowserClose, &closedTargets)
	}))
	defer srv.Close()

	p := NewWithOptions(Options{
		EnableBrowserAuth: true,
		SessionDir:        t.TempDir(),
		BrowserBin:        filepath.Join(t.TempDir(), "no-local-chrome-installed"),
		BrowserCDPURL:     srv.URL,
	})
	defer func() { _ = p.Close() }()

	info := p.GetAuthSessionInfo()
	if !info.BrowserAvailable {
		t.Fatalf("expected Xiaohongshu BrowserAvailable=true via external BrowserCDPURL with zero local binary, got %+v", info)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	created, err := p.CreateLoginQRCode(ctx, "xiaohongshu")
	if err != nil {
		t.Fatalf("CreateLoginQRCode via external CDP failed: %v", err)
	}

	confirmed.Store(true)
	status, err := p.GetLoginQRCodeStatus(ctx, created.SessionID)
	if err != nil {
		t.Fatalf("GetLoginQRCodeStatus via external CDP failed: %v", err)
	}
	if status.Status != "confirmed" || !status.LoggedIn || status.Session == nil || !status.Session.BrowserAvailable {
		t.Fatalf("unexpected Xiaohongshu QR status via external CDP: %+v", status)
	}
	if sawBrowserClose.Load() {
		t.Fatal("external headless-shell MUST NOT receive Browser.close")
	}
	if closedTargets.Load() < 1 {
		t.Fatalf("expected isolated remote target to be closed on QR confirmation, got %d", closedTargets.Load())
	}
}

func serveMockXHSExternalCDPConn(
	conn net.Conn,
	br *bufio.Reader,
	qrURI string,
	confirmed *atomic.Bool,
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
			resp = map[string]any{"id": req.ID, "result": map[string]any{"browserContextId": "xhs-ctx-1"}}
		case "Target.createTarget":
			resp = map[string]any{"id": req.ID, "result": map[string]any{"targetId": "xhs-target-1"}}
		case "Target.attachToTarget":
			resp = map[string]any{"id": req.ID, "result": map[string]any{"sessionId": "xhs-sess-1"}}
		case "Target.closeTarget":
			closedTargets.Add(1)
			resp = map[string]any{"id": req.ID, "result": map[string]any{"success": true}}
		case "Network.getCookies":
			var cks []cdpCookie
			if confirmed.Load() {
				cks = []cdpCookie{
					{Name: "web_session", Value: "0400698c1234567890abcdef1234567890", Domain: ".xiaohongshu.com", Path: "/", Secure: true, HTTPOnly: true},
					{Name: "a1", Value: "xhs_a1_lite_test", Domain: ".xiaohongshu.com", Path: "/"},
				}
			}
			resp = map[string]any{"id": req.ID, "sessionId": req.SessionID, "result": map[string]any{"cookies": cks}}
		case "Runtime.evaluate":
			val := fmt.Sprintf(`{"href":"https://www.xiaohongshu.com/explore","qr_id":"xhs_qr_lite_1","qr_status":"1","qr_image":%q}`, qrURI)
			if confirmed.Load() {
				val = fmt.Sprintf(`{"href":"https://www.xiaohongshu.com/explore","qr_id":"xhs_qr_lite_1","qr_status":"2","qr_image":%q,"logged_in":true,"is_guest":false,"user_id":"xhs_u_lite","nickname":"小红书轻量无头"}`, qrURI)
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
