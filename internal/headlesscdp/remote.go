package headlesscdp

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	wsGUID            = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
	MaxFrameBytes     = 16 << 20 // 16 MiB cap for large comment trees
	DefaultStartupTTL = 12 * time.Second
)

var (
	// ErrClosed indicates the underlying CDP WebSocket connection is closed.
	ErrClosed = errors.New("headlesscdp: CDP websocket connection closed")
	// ErrNonLoopback indicates a local-only CDP dial rejected a non-loopback host.
	ErrNonLoopback = errors.New("headlesscdp: refusing non-loopback CDP host")
	// ErrInsecurePublicEndpoint indicates an unencrypted ws:// or http:// CDP endpoint resolved to a public IP.
	ErrInsecurePublicEndpoint = errors.New("headlesscdp: refusing unencrypted ws/http CDP connection to public IP (use loopback/private network or wss/https)")
)

// Cookie represents a browser cookie transferred via CDP Network.getCookies / Network.setCookies.
type Cookie struct {
	Name     string  `json:"name"`
	Value    string  `json:"value"`
	Domain   string  `json:"domain"`
	Path     string  `json:"path"`
	Expires  float64 `json:"expires,omitempty"`
	HTTPOnly bool    `json:"httpOnly,omitempty"`
	Secure   bool    `json:"secure,omitempty"`
	SameSite string  `json:"sameSite,omitempty"`
}

// ResolveConfiguredCDPURL returns the configured external CDP endpoint URL in precedence order:
// explicit option -> platformEnvKey (e.g. DOUYIN_CDP_URL / XHS_CDP_URL) -> global BROWSER_CDP_URL.
func ResolveConfiguredCDPURL(explicit string, platformEnvKey string) string {
	if v := strings.TrimSpace(explicit); v != "" {
		return v
	}
	if platformEnvKey != "" {
		if v := strings.TrimSpace(os.Getenv(platformEnvKey)); v != "" {
			return v
		}
	}
	return strings.TrimSpace(os.Getenv("BROWSER_CDP_URL"))
}

// IsRuntimeAvailable reports whether either a valid external CDP endpoint URL is configured
// or a local lightweight headless-shell / browser binary can be discovered.
func IsRuntimeAvailable(explicitBin, explicitCDPURL, binEnvKey, cdpEnvKey string) bool {
	if cdpURL := ResolveConfiguredCDPURL(explicitCDPURL, cdpEnvKey); cdpURL != "" {
		_, err := ValidateEndpointURL(cdpURL)
		return err == nil
	}
	_, err := DiscoverBinary(explicitBin, binEnvKey)
	return err == nil
}

// SanitizeEndpointURL strips userinfo, query parameters, and fragments so endpoint errors
// never echo embedded tokens or Basic Auth credentials.
func SanitizeEndpointURL(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "<invalid-cdp-url>"
	}
	clean := url.URL{
		Scheme: strings.ToLower(u.Scheme),
		Host:   u.Host,
		Path:   u.Path,
	}
	return clean.String()
}

// ValidateEndpointURL validates the syntax, scheme, port, and literal IP safety bounds of an external CDP endpoint.
func ValidateEndpointURL(raw string) (*url.URL, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, errors.New("headlesscdp: empty CDP endpoint URL")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("headlesscdp: invalid CDP endpoint URL %s", SanitizeEndpointURL(trimmed))
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	switch scheme {
	case "http", "https", "ws", "wss":
	default:
		return nil, fmt.Errorf("headlesscdp: unsupported CDP scheme %q in %s", u.Scheme, SanitizeEndpointURL(trimmed))
	}
	host := strings.TrimSpace(u.Hostname())
	if host == "" {
		return nil, fmt.Errorf("headlesscdp: missing host in CDP endpoint %s", SanitizeEndpointURL(trimmed))
	}
	if p := u.Port(); p != "" {
		portNum, pErr := strconv.Atoi(p)
		if pErr != nil || portNum <= 0 || portNum > 65535 {
			return nil, fmt.Errorf("headlesscdp: invalid port in CDP endpoint %s", SanitizeEndpointURL(trimmed))
		}
	}
	isTLS := scheme == "https" || scheme == "wss"
	if ip, parseErr := netip.ParseAddr(host); parseErr == nil {
		if err := checkEndpointAddrSafety(ip, false, isTLS); err != nil {
			return nil, err
		}
	}
	u.Scheme = scheme
	return u, nil
}

func checkEndpointAddrSafety(rawAddr netip.Addr, loopbackOnly bool, isTLS bool) error {
	addr := rawAddr.Unmap()
	if !addr.IsValid() || addr.IsUnspecified() || addr.IsMulticast() || addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() {
		return fmt.Errorf("headlesscdp: prohibited target IP %s for CDP endpoint", addr.String())
	}
	if loopbackOnly {
		if !addr.IsLoopback() {
			return fmt.Errorf("%w: %s", ErrNonLoopback, addr.String())
		}
		return nil
	}
	if !isTLS && !addr.IsLoopback() && !addr.IsPrivate() {
		return fmt.Errorf("%w: %s", ErrInsecurePublicEndpoint, addr.String())
	}
	return nil
}

type resolvedDialTarget struct {
	dialAddr   string // concrete validated ip:port
	hostPort   string // logical host:port from URL
	hostname   string
	isTLS      bool
	authHeader string
}

func resolveDialTarget(ctx context.Context, u *url.URL, loopbackOnly bool) (*resolvedDialTarget, error) {
	if u == nil {
		return nil, errors.New("headlesscdp: nil URL")
	}
	scheme := strings.ToLower(u.Scheme)
	isTLS := scheme == "https" || scheme == "wss"
	host := strings.TrimSpace(u.Hostname())
	if host == "" {
		return nil, errors.New("headlesscdp: missing CDP host")
	}

	if loopbackOnly {
		if host != "127.0.0.1" && host != "::1" && !strings.EqualFold(host, "localhost") {
			return nil, fmt.Errorf("%w %q", ErrNonLoopback, host)
		}
	}

	port := u.Port()
	if port == "" {
		if isTLS {
			port = "443"
		} else {
			port = "80"
		}
	}

	var chosenIP netip.Addr
	if ip, err := netip.ParseAddr(host); err == nil {
		if err := checkEndpointAddrSafety(ip, loopbackOnly, isTLS); err != nil {
			return nil, err
		}
		chosenIP = ip.Unmap()
	} else {
		addrs, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		if err != nil || len(addrs) == 0 {
			if err != nil {
				return nil, fmt.Errorf("headlesscdp: resolve CDP host %q: %w", host, err)
			}
			return nil, fmt.Errorf("headlesscdp: resolve CDP host %q returned no addresses", host)
		}
		var firstErr error
		for _, candidate := range addrs {
			if cErr := checkEndpointAddrSafety(candidate, loopbackOnly, isTLS); cErr != nil {
				if firstErr == nil {
					firstErr = cErr
				}
				continue
			}
			chosenIP = candidate.Unmap()
			break
		}
		if !chosenIP.IsValid() {
			if firstErr != nil {
				return nil, firstErr
			}
			return nil, fmt.Errorf("headlesscdp: no permitted IP address for CDP host %q", host)
		}
	}

	var authHdr string
	if u.User != nil {
		user := u.User.Username()
		pass, _ := u.User.Password()
		token := base64.StdEncoding.EncodeToString([]byte(user + ":" + pass))
		authHdr = "Basic " + token
	}

	hostPort := u.Host
	if u.Port() == "" {
		hostPort = net.JoinHostPort(host, port)
	}

	return &resolvedDialTarget{
		dialAddr:   net.JoinHostPort(chosenIP.String(), port),
		hostPort:   hostPort,
		hostname:   host,
		isTLS:      isTLS,
		authHeader: authHdr,
	}, nil
}

func dialTargetConn(ctx context.Context, target *resolvedDialTarget) (net.Conn, error) {
	var d net.Dialer
	rawConn, err := d.DialContext(ctx, "tcp", target.dialAddr)
	if err != nil {
		return nil, err
	}
	if !target.isTLS {
		return rawConn, nil
	}
	tlsCfg := &tls.Config{
		MinVersion: tls.VersionTLS12,
		ServerName: target.hostname,
	}
	tlsConn := tls.Client(rawConn, tlsCfg)
	if err := tlsConn.HandshakeContext(ctx); err != nil {
		_ = rawConn.Close()
		return nil, err
	}
	return tlsConn, nil
}

// WSConn is a minimal pure-stdlib RFC 6455 WebSocket JSON-RPC client supporting both
// direct target connections and multiplexed Browser-level sessionId sessions.
type WSConn struct {
	conn    net.Conn
	br      *bufio.Reader
	writeMu sync.Mutex
	callMu  sync.Mutex
	nextID  atomic.Int64
	closed  atomic.Bool
}

// DialLoopbackWebSocket connects to a local loopback ws:// CDP endpoint (127.0.0.1, ::1, or localhost).
func DialLoopbackWebSocket(ctx context.Context, wsURL string) (*WSConn, error) {
	u, err := url.Parse(strings.TrimSpace(wsURL))
	if err != nil || strings.ToLower(u.Scheme) != "ws" {
		return nil, fmt.Errorf("headlesscdp: invalid loopback CDP ws URL %s", SanitizeEndpointURL(wsURL))
	}
	target, err := resolveDialTarget(ctx, u, true)
	if err != nil {
		return nil, err
	}
	return dialWebSocketWithTarget(ctx, target, u.RequestURI(), target.hostPort)
}

func dialWebSocketWithTarget(ctx context.Context, target *resolvedDialTarget, requestURI string, hostHeader string) (*WSConn, error) {
	conn, err := dialTargetConn(ctx, target)
	if err != nil {
		return nil, err
	}

	var keyBytes [16]byte
	if _, err := rand.Read(keyBytes[:]); err != nil {
		_ = conn.Close()
		return nil, err
	}
	secKey := base64.StdEncoding.EncodeToString(keyBytes[:])

	path := strings.TrimSpace(requestURI)
	if path == "" || !strings.HasPrefix(path, "/") {
		path = "/" + strings.TrimPrefix(path, "/")
	}
	if strings.TrimSpace(hostHeader) == "" {
		hostHeader = target.hostPort
	}

	var hs strings.Builder
	fmt.Fprintf(&hs, "GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n",
		path, hostHeader, secKey)
	if target.authHeader != "" {
		fmt.Fprintf(&hs, "Authorization: %s\r\n", target.authHeader)
	}
	hs.WriteString("\r\n")

	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	} else {
		_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	}

	if _, err := io.WriteString(conn, hs.String()); err != nil {
		_ = conn.Close()
		return nil, err
	}

	br := bufio.NewReaderSize(conn, 64*1024)
	reqDummy, _ := http.NewRequest(http.MethodGet, "http://"+hostHeader+path, nil)
	resp, err := http.ReadResponse(br, reqDummy)
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusSwitchingProtocols {
		_ = conn.Close()
		return nil, &wsUpgradeStatusError{statusCode: resp.StatusCode}
	}

	sum := sha1.Sum([]byte(secKey + wsGUID))
	wantAccept := base64.StdEncoding.EncodeToString(sum[:])
	if !strings.EqualFold(strings.TrimSpace(resp.Header.Get("Sec-WebSocket-Accept")), wantAccept) {
		_ = conn.Close()
		return nil, errors.New("headlesscdp: CDP websocket Sec-WebSocket-Accept mismatch")
	}

	_ = conn.SetDeadline(time.Time{})
	return &WSConn{
		conn: conn,
		br:   br,
	}, nil
}

type wsUpgradeStatusError struct {
	statusCode int
}

func (e *wsUpgradeStatusError) Error() string {
	return fmt.Sprintf("headlesscdp: CDP websocket upgrade failed with HTTP %d", e.statusCode)
}

// IsClosed reports whether the WebSocket connection has been closed.
func (w *WSConn) IsClosed() bool {
	return w == nil || w.closed.Load()
}

// Close closes the underlying network connection idempotently.
func (w *WSConn) Close() error {
	if w == nil {
		return nil
	}
	if w.closed.Swap(true) {
		return nil
	}
	return w.conn.Close()
}

// Call executes a root-level CDP JSON-RPC call without a sessionId.
func (w *WSConn) Call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	return w.CallSession(ctx, "", method, params)
}

// CallSession executes a CDP JSON-RPC call optionally scoped to a flattened Target sessionId.
func (w *WSConn) CallSession(ctx context.Context, sessionID string, method string, params any) (json.RawMessage, error) {
	if w == nil || w.closed.Load() {
		return nil, ErrClosed
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	w.callMu.Lock()
	defer w.callMu.Unlock()

	if w.closed.Load() {
		return nil, ErrClosed
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	id := w.nextID.Add(1)
	if params == nil {
		params = map[string]any{}
	}
	payload := map[string]any{
		"id":     id,
		"method": method,
		"params": params,
	}
	if sessionID != "" {
		payload["sessionId"] = sessionID
	}
	reqBytes, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}

	deadline := time.Now().Add(20 * time.Second)
	if d, ok := ctx.Deadline(); ok {
		deadline = d
	}
	_ = w.conn.SetDeadline(deadline)

	cancelDone := make(chan struct{})
	stopCancel := context.AfterFunc(ctx, func() {
		defer close(cancelDone)
		_ = w.conn.SetDeadline(time.Now())
	})
	defer func() {
		if !stopCancel() {
			<-cancelDone
		}
		if !w.closed.Load() {
			_ = w.conn.SetDeadline(time.Time{})
		}
	}()

	if err := w.writeFrame(0x1, reqBytes); err != nil {
		_ = w.Close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, err
	}

	for {
		msgBytes, err := w.readMessage()
		if err != nil {
			_ = w.Close()
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, err
		}
		var env struct {
			ID     int64           `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  *struct {
				Code    int    `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		if err := json.Unmarshal(msgBytes, &env); err != nil {
			continue
		}
		if env.ID != id {
			continue
		}
		if env.Error != nil {
			return nil, &RPCError{
				Method:  method,
				Code:    env.Error.Code,
				Message: env.Error.Message,
			}
		}
		return env.Result, nil
	}
}

// RPCError represents a structured JSON-RPC error returned by a CDP target.
type RPCError struct {
	Method  string
	Code    int
	Message string
}

func (e *RPCError) Error() string {
	return fmt.Sprintf("headlesscdp: CDP %s error (%d): %s", e.Method, e.Code, e.Message)
}

func isUnsupportedCDPRPCError(err error) bool {
	var rpcErr *RPCError
	if !errors.As(err, &rpcErr) {
		return false
	}
	if rpcErr.Code == -32601 || rpcErr.Code == -32602 {
		return true
	}
	msg := strings.ToLower(rpcErr.Message)
	return strings.Contains(msg, "wasn't found") ||
		strings.Contains(msg, "not found") ||
		strings.Contains(msg, "not supported") ||
		strings.Contains(msg, "unknown command")
}

func (w *WSConn) writeFrame(opcode byte, payload []byte) error {
	w.writeMu.Lock()
	defer w.writeMu.Unlock()

	var maskKey [4]byte
	if _, err := rand.Read(maskKey[:]); err != nil {
		return err
	}

	n := len(payload)
	hdr := make([]byte, 0, 14)
	hdr = append(hdr, 0x80|(opcode&0x0F))
	switch {
	case n < 126:
		hdr = append(hdr, 0x80|byte(n))
	case n <= 65535:
		hdr = append(hdr, 0x80|126, 0, 0)
		binary.BigEndian.PutUint16(hdr[len(hdr)-2:], uint16(n))
	default:
		hdr = append(hdr, 0x80|127, 0, 0, 0, 0, 0, 0, 0, 0)
		binary.BigEndian.PutUint64(hdr[len(hdr)-8:], uint64(n))
	}
	hdr = append(hdr, maskKey[:]...)

	frame := make([]byte, len(hdr)+n)
	copy(frame, hdr)
	for i := 0; i < n; i++ {
		frame[len(hdr)+i] = payload[i] ^ maskKey[i%4]
	}
	_, err := w.conn.Write(frame)
	return err
}

func (w *WSConn) readMessage() ([]byte, error) {
	var assembled []byte
	for {
		var h [2]byte
		if _, err := io.ReadFull(w.br, h[:]); err != nil {
			return nil, err
		}
		fin := (h[0] & 0x80) != 0
		opcode := h[0] & 0x0F
		masked := (h[1] & 0x80) != 0
		length := uint64(h[1] & 0x7F)

		switch length {
		case 126:
			var ext [2]byte
			if _, err := io.ReadFull(w.br, ext[:]); err != nil {
				return nil, err
			}
			length = uint64(binary.BigEndian.Uint16(ext[:]))
		case 127:
			var ext [8]byte
			if _, err := io.ReadFull(w.br, ext[:]); err != nil {
				return nil, err
			}
			length = binary.BigEndian.Uint64(ext[:])
		}

		if length > MaxFrameBytes || uint64(len(assembled))+length > MaxFrameBytes {
			return nil, errors.New("headlesscdp: CDP frame exceeded 16 MiB safety limit")
		}

		var maskKey [4]byte
		if masked {
			if _, err := io.ReadFull(w.br, maskKey[:]); err != nil {
				return nil, err
			}
		}

		chunk := make([]byte, int(length))
		if _, err := io.ReadFull(w.br, chunk); err != nil {
			return nil, err
		}
		if masked {
			for i := range chunk {
				chunk[i] ^= maskKey[i%4]
			}
		}

		switch opcode {
		case 0x8: // Close
			_ = w.Close()
			return nil, ErrClosed
		case 0x9: // Ping -> reply Pong
			if err := w.writeFrame(0xA, chunk); err != nil {
				_ = w.Close()
				return nil, err
			}
			continue
		case 0xA: // Pong
			continue
		case 0x0, 0x1, 0x2:
			assembled = append(assembled, chunk...)
			if fin {
				return assembled, nil
			}
		default:
			if fin {
				return assembled, nil
			}
		}
	}
}

// RemoteSession manages an isolated incognito BrowserContext + Page Target attached to an
// external CDP service (e.g. chromedp/headless-shell or standalone chrome-headless-shell).
// Closing a RemoteSession disposes only its own Target and BrowserContext without terminating
// the shared external browser process.
type RemoteSession struct {
	ws               *WSConn
	sessionID        string
	targetID         string
	browserContextID string
	closeOnce        sync.Once
}

// ConnectRemotePage connects to rawEndpoint (http://, https://, ws://, or wss://), creates an
// isolated incognito BrowserContext and Page Target, installs baseline headless-shell stealth
// globals, and optionally navigates to initialURL.
func ConnectRemotePage(ctx context.Context, rawEndpoint string, initialURL string) (*RemoteSession, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	u, err := ValidateEndpointURL(rawEndpoint)
	if err != nil {
		return nil, err
	}

	startCtx, cancel := context.WithTimeout(ctx, DefaultStartupTTL)
	defer cancel()

	target, err := resolveDialTarget(startCtx, u, false)
	if err != nil {
		return nil, err
	}

	wsConn, connectedPath, err := negotiateEndpointWebSocket(startCtx, u, target)
	if err != nil {
		return nil, fmt.Errorf("headlesscdp: connect CDP endpoint %s: %w", SanitizeEndpointURL(rawEndpoint), err)
	}

	sess := &RemoteSession{ws: wsConn}

	// If the caller explicitly supplied a page-level /devtools/page/<id> WebSocket, use it directly;
	// otherwise create an isolated BrowserContext + Page Target over the Browser-level WebSocket.
	if !strings.Contains(connectedPath, "/devtools/page/") {
		var ctxID string
		rawCtx, ctxErr := wsConn.Call(startCtx, "Target.createBrowserContext", map[string]any{
			"disposeOnDetach": true,
		})
		if ctxErr == nil {
			var parsedCtx struct {
				BrowserContextID string `json:"browserContextId"`
			}
			if json.Unmarshal(rawCtx, &parsedCtx) == nil {
				ctxID = strings.TrimSpace(parsedCtx.BrowserContextID)
			}
		} else if !isUnsupportedCDPRPCError(ctxErr) {
			_ = wsConn.Close()
			return nil, ctxErr
		}
		sess.browserContextID = ctxID

		createParams := map[string]any{"url": "about:blank"}
		if ctxID != "" {
			createParams["browserContextId"] = ctxID
		}
		rawTarget, tErr := wsConn.Call(startCtx, "Target.createTarget", createParams)
		if tErr != nil && ctxID != "" && isUnsupportedCDPRPCError(tErr) {
			// Fall back to default context if the remote server rejected browserContextId on createTarget.
			sess.browserContextID = ""
			rawTarget, tErr = wsConn.Call(startCtx, "Target.createTarget", map[string]any{"url": "about:blank"})
		}
		if tErr != nil {
			sess.Close()
			return nil, tErr
		}
		var parsedTarget struct {
			TargetID string `json:"targetId"`
		}
		if err := json.Unmarshal(rawTarget, &parsedTarget); err != nil || strings.TrimSpace(parsedTarget.TargetID) == "" {
			sess.Close()
			return nil, errors.New("headlesscdp: Target.createTarget returned empty targetId")
		}
		sess.targetID = strings.TrimSpace(parsedTarget.TargetID)

		rawAttach, aErr := wsConn.Call(startCtx, "Target.attachToTarget", map[string]any{
			"targetId": sess.targetID,
			"flatten":  true,
		})
		if aErr != nil {
			sess.Close()
			return nil, aErr
		}
		var parsedAttach struct {
			SessionID string `json:"sessionId"`
		}
		if err := json.Unmarshal(rawAttach, &parsedAttach); err != nil || strings.TrimSpace(parsedAttach.SessionID) == "" {
			sess.Close()
			return nil, errors.New("headlesscdp: Target.attachToTarget returned empty sessionId")
		}
		sess.sessionID = strings.TrimSpace(parsedAttach.SessionID)
	}

	_, _ = sess.Call(startCtx, "Page.enable", nil)
	_, _ = sess.Call(startCtx, "Network.enable", nil)
	_ = sess.AddScriptOnNewDocument(startCtx, StealthInitScript)

	if trimmedURL := strings.TrimSpace(initialURL); trimmedURL != "" && trimmedURL != "about:blank" {
		if err := sess.Navigate(startCtx, trimmedURL); err != nil {
			sess.Close()
			return nil, err
		}
	}

	return sess, nil
}

func negotiateEndpointWebSocket(ctx context.Context, u *url.URL, target *resolvedDialTarget) (*WSConn, string, error) {
	cleanPath := strings.TrimSpace(u.Path)
	isDirectDevToolsPath := strings.Contains(cleanPath, "/devtools/browser/") || strings.Contains(cleanPath, "/devtools/page/")

	tryDialWS := func(reqURI string) (*WSConn, error) {
		ws, err := dialWebSocketWithTarget(ctx, target, reqURI, target.hostPort)
		if err == nil {
			return ws, nil
		}
		// Chromium DevTools HTTP/WS server rejects non-IP / non-localhost Host headers (HTTP 500/403)
		// for DNS-rebinding defense (e.g. Docker Compose service hostname `headless-shell:9222`).
		var statusErr *wsUpgradeStatusError
		if errors.As(err, &statusErr) && (statusErr.statusCode == http.StatusInternalServerError || statusErr.statusCode == http.StatusForbidden) {
			if wsRetry, retryErr := dialWebSocketWithTarget(ctx, target, reqURI, "localhost"); retryErr == nil {
				return wsRetry, nil
			}
		}
		return nil, err
	}

	switch u.Scheme {
	case "ws", "wss":
		if isDirectDevToolsPath || (cleanPath != "" && cleanPath != "/") {
			ws, err := tryDialWS(u.RequestURI())
			return ws, cleanPath, err
		}
		// Root ws://host:port or ws://host:port/?token=...: try direct WS upgrade first (Browserless/gateway),
		// then fall back to /json/version discovery (raw chrome-headless-shell).
		if ws, err := tryDialWS(u.RequestURI()); err == nil {
			return ws, "/", nil
		}
		discoveredURI, discPath, discErr := discoverBrowserWSRequestURI(ctx, u, target)
		if discErr != nil {
			return nil, "", discErr
		}
		ws, err := tryDialWS(discoveredURI)
		return ws, discPath, err

	case "http", "https":
		if isDirectDevToolsPath {
			ws, err := tryDialWS(u.RequestURI())
			return ws, cleanPath, err
		}
		discoveredURI, discPath, discErr := discoverBrowserWSRequestURI(ctx, u, target)
		if discErr == nil {
			ws, err := tryDialWS(discoveredURI)
			return ws, discPath, err
		}
		// Fallback if an HTTP URL actually points directly to a WS-only gateway root.
		ws, err := tryDialWS(u.RequestURI())
		if err != nil {
			return nil, "", discErr
		}
		return ws, cleanPath, nil
	default:
		return nil, "", fmt.Errorf("unsupported scheme %q", u.Scheme)
	}
}

func discoverBrowserWSRequestURI(ctx context.Context, base *url.URL, target *resolvedDialTarget) (reqURI string, wsPath string, err error) {
	httpScheme := "http"
	if target.isTLS {
		httpScheme = "https"
	}
	basePath := strings.TrimRight(base.Path, "/")
	versionPath := basePath + "/json/version"
	if strings.HasSuffix(basePath, "/json/version") {
		versionPath = basePath
	}
	versionURL := url.URL{
		Scheme:   httpScheme,
		Host:     target.hostPort,
		Path:     versionPath,
		RawQuery: base.RawQuery,
	}

	tr := &http.Transport{
		DisableKeepAlives: true,
		DialContext: func(dCtx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(dCtx, "tcp", target.dialAddr)
		},
		TLSClientConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
			ServerName: target.hostname,
		},
	}
	defer tr.CloseIdleConnections()

	hc := &http.Client{
		Transport: tr,
		Timeout:   4 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	doFetch := func(overrideHost string) ([]byte, int, error) {
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, versionURL.String(), nil)
		if reqErr != nil {
			return nil, 0, reqErr
		}
		if overrideHost != "" {
			req.Host = overrideHost
		}
		if target.authHeader != "" {
			req.Header.Set("Authorization", target.authHeader)
		}
		resp, doErr := hc.Do(req)
		if doErr != nil {
			return nil, 0, doErr
		}
		defer resp.Body.Close()
		body, rErr := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		if rErr != nil {
			return nil, resp.StatusCode, rErr
		}
		return body, resp.StatusCode, nil
	}

	body, status, fetchErr := doFetch("")
	if fetchErr != nil {
		return "", "", fetchErr
	}
	if status == http.StatusInternalServerError || status == http.StatusForbidden || status == http.StatusBadRequest {
		// Retry with Host: localhost to satisfy Chromium DevTools DNS-rebinding Host check on Docker service names.
		if retryBody, retryStatus, retryErr := doFetch("localhost"); retryErr == nil && retryStatus == http.StatusOK {
			body = retryBody
			status = retryStatus
		}
	}
	if status != http.StatusOK {
		return "", "", fmt.Errorf("GET /json/version returned HTTP %d", status)
	}

	var meta struct {
		WebSocketDebuggerURL string `json:"webSocketDebuggerUrl"`
	}
	if err := json.Unmarshal(body, &meta); err != nil || strings.TrimSpace(meta.WebSocketDebuggerURL) == "" {
		return "", "", errors.New("missing webSocketDebuggerUrl in /json/version response")
	}

	parsedWS, err := url.Parse(strings.TrimSpace(meta.WebSocketDebuggerURL))
	if err != nil || strings.TrimSpace(parsedWS.Path) == "" {
		return "", "", errors.New("malformed webSocketDebuggerUrl in /json/version response")
	}

	// Pin the discovered path onto the administrator-configured endpoint (never following untrusted hosts).
	finalPath := parsedWS.Path
	if basePath != "" && !strings.HasSuffix(basePath, "/json/version") && !strings.HasPrefix(finalPath, basePath+"/") {
		finalPath = basePath + "/" + strings.TrimLeft(finalPath, "/")
	}
	finalQuery := parsedWS.RawQuery
	if base.RawQuery != "" {
		if finalQuery == "" {
			finalQuery = base.RawQuery
		} else {
			finalQuery = base.RawQuery + "&" + finalQuery
		}
	}
	pinned := url.URL{
		Path:     finalPath,
		RawQuery: finalQuery,
	}
	return pinned.RequestURI(), finalPath, nil
}

// Call executes a CDP method scoped to this RemoteSession's attached Page Target.
func (s *RemoteSession) Call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	if s == nil || s.ws == nil {
		return nil, ErrClosed
	}
	return s.ws.CallSession(ctx, s.sessionID, method, params)
}

// Navigate navigates the remote page target to targetURL.
func (s *RemoteSession) Navigate(ctx context.Context, targetURL string) error {
	_, err := s.Call(ctx, "Page.navigate", map[string]any{"url": targetURL})
	return err
}

// AddScriptOnNewDocument registers a pre-navigation JS snippet on the remote page target.
func (s *RemoteSession) AddScriptOnNewDocument(ctx context.Context, source string) error {
	if strings.TrimSpace(source) == "" {
		return nil
	}
	_, err := s.Call(ctx, "Page.addScriptToEvaluateOnNewDocument", map[string]any{"source": source})
	return err
}

// EvalString evaluates a JS expression on the remote page target and returns its string/JSON representation.
func (s *RemoteSession) EvalString(ctx context.Context, expression string, awaitPromise bool) (string, error) {
	raw, err := s.Call(ctx, "Runtime.evaluate", map[string]any{
		"expression":    expression,
		"returnByValue": true,
		"awaitPromise":  awaitPromise,
	})
	if err != nil {
		return "", err
	}
	var resp struct {
		Result struct {
			Type  string          `json:"type"`
			Value json.RawMessage `json:"value"`
		} `json:"result"`
		ExceptionDetails *struct {
			Text string `json:"text"`
		} `json:"exceptionDetails"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return "", err
	}
	if resp.ExceptionDetails != nil {
		return "", fmt.Errorf("headlesscdp: CDP JS exception: %s", resp.ExceptionDetails.Text)
	}
	if len(resp.Result.Value) == 0 || string(resp.Result.Value) == "null" {
		return "", nil
	}
	if resp.Result.Value[0] == '"' {
		var str string
		if err := json.Unmarshal(resp.Result.Value, &str); err == nil {
			return str, nil
		}
	}
	return string(resp.Result.Value), nil
}

// GetCookies fetches cookies visible to this isolated page target / BrowserContext.
func (s *RemoteSession) GetCookies(ctx context.Context, urls []string) ([]Cookie, error) {
	params := map[string]any{}
	if len(urls) > 0 {
		params["urls"] = urls
	}
	raw, err := s.Call(ctx, "Network.getCookies", params)
	if err != nil {
		return nil, err
	}
	var resp struct {
		Cookies []Cookie `json:"cookies"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return nil, err
	}
	return resp.Cookies, nil
}

// SetCookies injects cookies into this isolated page target / BrowserContext.
func (s *RemoteSession) SetCookies(ctx context.Context, cookies []Cookie) error {
	if len(cookies) == 0 {
		return nil
	}
	_, err := s.Call(ctx, "Network.setCookies", map[string]any{
		"cookies": cookies,
	})
	return err
}

// Close closes the isolated Target and disposes its temporary BrowserContext without shutting down
// the external shared headless browser service.
func (s *RemoteSession) Close() {
	if s == nil {
		return
	}
	s.closeOnce.Do(func() {
		if s.ws != nil && !s.ws.IsClosed() {
			cleanupCtx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
			if s.targetID != "" {
				_, _ = s.ws.Call(cleanupCtx, "Target.closeTarget", map[string]any{
					"targetId": s.targetID,
				})
			}
			if s.browserContextID != "" && !s.ws.IsClosed() {
				_, _ = s.ws.Call(cleanupCtx, "Target.disposeBrowserContext", map[string]any{
					"browserContextId": s.browserContextID,
				})
			}
			cancel()
		}
		if s.ws != nil {
			_ = s.ws.Close()
		}
	})
}
