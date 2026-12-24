package netease

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/httpx/httpxtest"
	"github.com/ZyphrZero/omniclip/internal/qrcode"
	"github.com/ZyphrZero/omniclip/internal/registry"
)

func TestQRCodeLoginLifecyclePersistenceAndRedaction(t *testing.T) {
	sessionDir := t.TempDir()
	const (
		secretUnikey = "secret-wyy-unikey-01234567-89ab-cdef"
		secretMusicU = "secret_netease_music_u_token_9876543210abcdef"
		secretCSRF   = "secret_netease_csrf_112233"
		wantScanURL  = "https://music.163.com/login?codekey=" + secretUnikey
	)

	var (
		pollStep    atomic.Int32
		pollHits    atomic.Int32
		accountHits atomic.Int32
		logoutHits  atomic.Int32
		lastPlayCk  atomic.Value
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		if origHost != "interface3.music.163.com" {
			t.Errorf("unexpected host %q path %q", origHost, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}

		switch r.URL.Path {
		case "/eapi/login/qrcode/unikey":
			if strings.Contains(r.Header.Get("Cookie"), "MUSIC_U=") {
				t.Errorf("qrcode/unikey must not send existing MUSIC_U, got %q", r.Header.Get("Cookie"))
			}
			_ = r.ParseForm()
			apiPath, payloadBytes, err := DecryptEAPI(r.FormValue("params"))
			if err != nil || apiPath != "/api/login/qrcode/unikey" {
				t.Errorf("invalid EAPI unikey request: apiPath=%q err=%v", apiPath, err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			var reqObj neteaseQRUnikeyRequest
			if err := json.Unmarshal(payloadBytes, &reqObj); err != nil || reqObj.Type != 3 {
				t.Errorf("unexpected unikey payload: %s", string(payloadBytes))
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code":   200,
				"unikey": secretUnikey,
			})

		case "/eapi/login/qrcode/client/login":
			pollHits.Add(1)
			if strings.Contains(r.Header.Get("Cookie"), "MUSIC_U=") {
				t.Errorf("qrcode/client/login must not send existing MUSIC_U, got %q", r.Header.Get("Cookie"))
			}
			_ = r.ParseForm()
			apiPath, payloadBytes, err := DecryptEAPI(r.FormValue("params"))
			if err != nil || apiPath != "/api/login/qrcode/client/login" {
				t.Errorf("invalid EAPI check request: apiPath=%q err=%v", apiPath, err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			var reqObj neteaseQRCheckRequest
			if err := json.Unmarshal(payloadBytes, &reqObj); err != nil || reqObj.Key != secretUnikey || reqObj.Type != 3 {
				t.Errorf("unexpected check payload: %s", string(payloadBytes))
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			switch pollStep.Load() {
			case 0:
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code":    801,
					"message": "等待扫码",
				})
			case 1:
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code":      802,
					"message":   "授权中",
					"nickname":  "扫码预览昵称",
					"avatarUrl": "http://p1.music.126.net/scan_avatar.jpg",
				})
			default:
				http.SetCookie(w, &http.Cookie{
					Name:     "MUSIC_U",
					Value:    secretMusicU,
					Domain:   ".music.163.com",
					Path:     "/",
					MaxAge:   3600,
					HttpOnly: true,
					Secure:   true,
				})
				http.SetCookie(w, &http.Cookie{
					Name:   "__csrf",
					Value:  secretCSRF,
					Domain: ".music.163.com",
					Path:   "/",
					MaxAge: 3600,
				})
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code":    803,
					"message": "授权登陆成功",
				})
			}

		case "/eapi/nuser/account/get":
			accountHits.Add(1)
			if !strings.Contains(r.Header.Get("Cookie"), "MUSIC_U="+secretMusicU) {
				t.Errorf("nuser/account/get missing MUSIC_U cookie: %q", r.Header.Get("Cookie"))
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"account": map[string]any{
					"id":            88001122,
					"anonimousUser": false,
				},
				"profile": map[string]any{
					"userId":    88001122,
					"nickname":  "网易云黑胶测试号",
					"avatarUrl": "http://p2.music.126.net/profile_avatar.jpg",
				},
			})

		case "/eapi/logout":
			logoutHits.Add(1)
			if !strings.Contains(r.Header.Get("Cookie"), "MUSIC_U="+secretMusicU) {
				t.Errorf("logout missing MUSIC_U cookie: %q", r.Header.Get("Cookie"))
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 200})

		case "/eapi/song/enhance/player/url/v1":
			lastPlayCk.Store(r.Header.Get("Cookie"))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"data": []map[string]any{{
					"id":         1901371647,
					"url":        "https://m801.music.126.net/vip_lossless.flac",
					"br":         999000,
					"size":       20480000,
					"type":       "flac",
					"encodeType": "flac",
					"level":      "lossless",
					"time":       240000,
				}},
			})

		case "/api/v3/song/detail":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"songs": []map[string]any{{
					"id":   1901371647,
					"name": "测试无损单曲",
					"dt":   240000,
					"ar":   []map[string]any{{"id": 1001, "name": "测试歌手"}},
					"al":   map[string]any{"id": 2001, "name": "测试专辑", "picUrl": "http://p1.music.126.net/album.jpg"},
				}},
			})

		case "/api/song/lyric":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"lrc":  map[string]any{"lyric": "[00:00.00] 测试歌词"},
			})

		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	client := httpxtest.NewHostRewriteClient(srv)
	p := NewWithOptions(Options{
		Client:       client,
		EnableQRAuth: true,
		SessionDir:   sessionDir,
	})
	defer func() { _ = p.Close() }()

	// 1. Initial session is logged out, native API reports browser_available=true.
	initInfo := p.GetAuthSession().(AuthSessionInfo)
	if initInfo.LoggedIn || !initInfo.BrowserAvailable || len(initInfo.CookieNames) != 0 {
		t.Fatalf("unexpected initial session info: %+v", initInfo)
	}

	// 2. Create QR code -> verify session ID, redacted qr_id, and PNG round-trip decode.
	ctx := context.Background()
	createdAny, err := p.CreateAuthQRCode(ctx, "")
	if err != nil {
		t.Fatalf("CreateAuthQRCode failed: %v", err)
	}
	created := createdAny.(*QRCodeCreateResult)
	if !strings.HasPrefix(created.SessionID, "wyy_qr_") || created.Site != scopeNetease || created.Status != "waiting" {
		t.Fatalf("unexpected QRCodeCreateResult: %+v", created)
	}
	if created.ExpiresIn != int(qrPendingTTL.Seconds()) {
		t.Fatalf("expires_in = %d, want %d", created.ExpiresIn, int(qrPendingTTL.Seconds()))
	}
	if !strings.HasPrefix(created.ImageURL, "/api/v1/auth/netease/qrcode/image?session_id=wyy_qr_") {
		t.Fatalf("unexpected image_url: %q", created.ImageURL)
	}
	createdJSON, _ := json.Marshal(created)
	if strings.Contains(string(createdJSON), secretUnikey) {
		t.Fatal("QRCodeCreateResult leaked raw unikey")
	}
	if created.QRID == "" || created.QRID == secretUnikey {
		t.Fatalf("expected hashed qr_id fingerprint, got %q", created.QRID)
	}

	pngBytes, err := p.GetAuthQRCodeImage(created.SessionID)
	if err != nil {
		t.Fatalf("GetAuthQRCodeImage failed: %v", err)
	}
	decodedQR, err := qrcode.DecodePNG(pngBytes)
	if err != nil {
		t.Fatalf("qrcode.DecodePNG failed: %v", err)
	}
	if string(decodedQR) != wantScanURL {
		t.Fatalf("decoded QR URL = %q, want %q", string(decodedQR), wantScanURL)
	}

	// 3. Step 0 -> waiting (801).
	stWait := p.mustPollStatus(t, ctx, created.SessionID)
	if stWait.Status != "waiting" || stWait.LoggedIn || stWait.StatusMessage() == "" {
		t.Fatalf("unexpected waiting status: %+v", stWait)
	}

	// 4. Step 1 -> scanned (802), verify TTL extends to >= 60s when nearly expired.
	flow, err := p.qrAuth.lookupFlow(created.SessionID)
	if err != nil {
		t.Fatalf("lookupFlow failed: %v", err)
	}
	flow.mu.Lock()
	flow.expiresAt = time.Now().Add(10 * time.Second)
	flow.mu.Unlock()

	pollStep.Store(1)
	stScan := p.mustPollStatus(t, ctx, created.SessionID)
	if stScan.Status != "scanned" || stScan.LoggedIn || stScan.ExpiresIn < 55 {
		t.Fatalf("unexpected scanned status: %+v", stScan)
	}

	// 5. Step 2 -> confirmed (803), verify profile enrichment, disk persistence, and strict secret redaction.
	pollStep.Store(2)
	stConf := p.mustPollStatus(t, ctx, created.SessionID)
	if stConf.Status != "confirmed" || !stConf.LoggedIn || stConf.Session == nil || !stConf.Session.LoggedIn {
		t.Fatalf("unexpected confirmed status: %+v", stConf)
	}
	if stConf.Session.User == nil || stConf.Session.User.UserID != "88001122" || stConf.Session.User.Nickname != "网易云黑胶测试号" || stConf.Session.User.Avatar != "https://p2.music.126.net/profile_avatar.jpg" {
		t.Fatalf("unexpected enriched user summary: %+v", stConf.Session.User)
	}
	if !stConf.Session.Persisted || accountHits.Load() != 1 {
		t.Fatalf("expected persisted=true and 1 account fetch, got persisted=%v hits=%d", stConf.Session.Persisted, accountHits.Load())
	}

	confJSON, _ := json.Marshal(stConf)
	for _, secret := range []string{secretUnikey, secretMusicU, secretCSRF} {
		if strings.Contains(string(confJSON), secret) {
			t.Fatalf("confirmed status JSON leaked secret %q", secret)
		}
	}

	// Subsequent poll hits cached terminal result without issuing extra upstream HTTP requests.
	hitsBeforeCached := pollHits.Load()
	stCached := p.mustPollStatus(t, ctx, created.SessionID)
	if stCached.Status != "confirmed" || pollHits.Load() != hitsBeforeCached {
		t.Fatalf("expected cached terminal confirmed status without extra poll")
	}

	// Verify disk file exists and reloads cleanly in a brand-new Parser instance.
	sessPath := filepath.Join(sessionDir, neteaseSessionFileName)
	if _, err := os.Stat(sessPath); err != nil {
		t.Fatalf("expected persisted session file at %s: %v", sessPath, err)
	}
	reloaded := NewWithOptions(Options{
		Client:       client,
		EnableQRAuth: true,
		SessionDir:   sessionDir,
	})
	defer func() { _ = reloaded.Close() }()
	relInfo := reloaded.GetAuthSession().(AuthSessionInfo)
	if !relInfo.LoggedIn || !relInfo.Persisted || relInfo.User == nil || relInfo.User.Nickname != "网易云黑胶测试号" {
		t.Fatalf("reloaded session info mismatch: %+v", relInfo)
	}

	// 6. Parse automatically reuses persisted MUSIC_U; explicit req.Cookie overrides store.
	if _, err := reloaded.Parse(ctx, &registry.ParseRequest{ID: "1901371647", Params: map[string]string{"level": "lossless"}}); err != nil {
		t.Fatalf("Parse with persisted session failed: %v", err)
	}
	if ck, _ := lastPlayCk.Load().(string); !strings.Contains(ck, "MUSIC_U="+secretMusicU) {
		t.Fatalf("expected Parse to reuse persisted MUSIC_U, got Cookie=%q", ck)
	}

	if _, err := reloaded.Parse(ctx, &registry.ParseRequest{ID: "1901371647", Cookie: "explicit_override_token"}); err != nil {
		t.Fatalf("Parse with explicit req.Cookie failed: %v", err)
	}
	if ck, _ := lastPlayCk.Load().(string); !strings.Contains(ck, "MUSIC_U=explicit_override_token") || strings.Contains(ck, secretMusicU) {
		t.Fatalf("expected explicit req.Cookie to override persisted store, got Cookie=%q", ck)
	}

	// 7. Credential host boundary: non-NetEase hosts and 163cn.tv short-link host never receive cookies.
	for _, blockedURL := range []string{"https://evil.com/", "https://163cn.tv/abc123", "https://m801.music.126.net/file.flac"} {
		if got := reloaded.SessionStore().CookieHeaderForURL(blockedURL); got != "" {
			t.Fatalf("CookieHeaderForURL(%q) = %q, want empty", blockedURL, got)
		}
	}

	// 8. Logout calls best-effort /eapi/logout, clears memory and disk, and Parse reverts to anonymous.
	if err := reloaded.LogoutAuthSession(); err != nil {
		t.Fatalf("LogoutAuthSession failed: %v", err)
	}
	if logoutHits.Load() != 1 {
		t.Fatalf("expected 1 best-effort /eapi/logout call, got %d", logoutHits.Load())
	}
	if _, err := os.Stat(sessPath); !os.IsNotExist(err) {
		t.Fatalf("expected session file deleted after logout, stat err=%v", err)
	}
	afterInfo := reloaded.GetAuthSession().(AuthSessionInfo)
	if afterInfo.LoggedIn {
		t.Fatalf("expected logged_in=false after logout: %+v", afterInfo)
	}
	if _, err := reloaded.Parse(ctx, &registry.ParseRequest{ID: "1901371647"}); err != nil {
		t.Fatalf("Parse after logout failed: %v", err)
	}
	if ck, _ := lastPlayCk.Load().(string); strings.Contains(ck, "MUSIC_U=") {
		t.Fatalf("expected anonymous Cookie after logout, got %q", ck)
	}
}

func TestQRCodeSecurityEdgeCasesAndFallback(t *testing.T) {
	t.Run("disabled_parser_hermetic_defaults", func(t *testing.T) {
		p := New(nil)
		info := p.GetAuthSession().(AuthSessionInfo)
		if info.LoggedIn || !info.BrowserAvailable {
			t.Fatalf("unexpected disabled session info: %+v", info)
		}
		_, err := p.CreateAuthQRCode(context.Background(), "")
		var appErr *contract.AppError
		if !errors.As(err, &appErr) || appErr.Code != contract.CodeInternalError {
			t.Fatalf("expected 500 AppError when QR auth disabled, got %v", err)
		}
	})

	t.Run("rejects_guest_only_cookies_without_music_u", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/eapi/login/qrcode/unikey":
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 200, "unikey": "guest-unikey-1"})
			case "/eapi/login/qrcode/client/login":
				http.SetCookie(w, &http.Cookie{Name: "MUSIC_A", Value: "guest_anon_token", Domain: ".music.163.com", Path: "/"})
				http.SetCookie(w, &http.Cookie{Name: "NMTID", Value: "guest_nmtid", Domain: ".music.163.com", Path: "/"})
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 803, "message": "ok"})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()

		p := NewWithOptions(Options{Client: httpxtest.NewHostRewriteClient(srv), EnableQRAuth: true, SessionDir: t.TempDir()})
		defer func() { _ = p.Close() }()

		created := p.mustCreateQR(t)
		if _, err := p.GetAuthQRCodeStatus(context.Background(), created.SessionID); err == nil {
			t.Fatal("expected error when 803 response lacks MUSIC_U")
		}
		if p.GetAuthSession().(AuthSessionInfo).LoggedIn {
			t.Fatal("guest-only cookies must never mark session as logged in")
		}
	})

	t.Run("expired_800_and_verification_required_codes", func(t *testing.T) {
		for _, tc := range []struct {
			name       string
			code       int
			wantStatus string
		}{
			{"expired_800", 800, "expired"},
			{"risk_block_neg462", -462, "verification_required"},
			{"verify_8821", 8821, "verification_required"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					switch r.URL.Path {
					case "/eapi/login/qrcode/unikey":
						_ = json.NewEncoder(w).Encode(map[string]any{"code": 200, "unikey": "edge-unikey-" + tc.name})
					case "/eapi/login/qrcode/client/login":
						_ = json.NewEncoder(w).Encode(map[string]any{"code": tc.code, "message": "upstream msg"})
					default:
						w.WriteHeader(http.StatusNotFound)
					}
				}))
				defer srv.Close()

				p := NewWithOptions(Options{Client: httpxtest.NewHostRewriteClient(srv), EnableQRAuth: true, SessionDir: t.TempDir()})
				defer func() { _ = p.Close() }()

				created := p.mustCreateQR(t)
				st := p.mustPollStatus(t, context.Background(), created.SessionID)
				if st.Status != tc.wantStatus || st.LoggedIn || st.ExpiresIn != 0 {
					t.Fatalf("status = %+v, want %q", st, tc.wantStatus)
				}
				if _, err := p.GetAuthQRCodeImage(created.SessionID); err == nil {
					t.Fatal("expected QR PNG wiped on terminal state")
				}
			})
		}
	})

	t.Run("fallback_json_cookie_and_802_user_when_account_fails", func(t *testing.T) {
		var step atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/eapi/login/qrcode/unikey":
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 200, "unikey": "fallback-unikey"})
			case "/eapi/login/qrcode/client/login":
				if step.Load() == 0 {
					_ = json.NewEncoder(w).Encode(map[string]any{
						"code":      802,
						"nickname":  "仅802昵称",
						"avatarUrl": "http://p3.music.126.net/fb.jpg",
					})
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code":   803,
					"cookie": "MUSIC_U=fallback_json_music_u; Max-Age=3600; Path=/; Domain=.music.163.com; HTTPOnly;; __csrf=fb_csrf; Path=/",
				})
			case "/eapi/nuser/account/get":
				w.WriteHeader(http.StatusInternalServerError)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()

		p := NewWithOptions(Options{Client: httpxtest.NewHostRewriteClient(srv), EnableQRAuth: true, SessionDir: t.TempDir()})
		defer func() { _ = p.Close() }()

		created := p.mustCreateQR(t)
		_ = p.mustPollStatus(t, context.Background(), created.SessionID)
		step.Store(1)
		st := p.mustPollStatus(t, context.Background(), created.SessionID)
		if st.Status != "confirmed" || !st.LoggedIn || st.Session == nil || st.Session.User == nil {
			t.Fatalf("unexpected confirmed fallback status: %+v", st)
		}
		if st.Session.User.Nickname != "仅802昵称" || st.Session.User.Avatar != "https://p3.music.126.net/fb.jpg" {
			t.Fatalf("expected 802 fallback user summary, got %+v", st.Session.User)
		}
	})

	t.Run("logout_racing_confirmation_never_resurrects_session", func(t *testing.T) {
		accountEntered := make(chan struct{})
		releaseAccount := make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/eapi/login/qrcode/unikey":
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 200, "unikey": "race-unikey"})
			case "/eapi/login/qrcode/client/login":
				http.SetCookie(w, &http.Cookie{Name: "MUSIC_U", Value: "race_music_u_token", Domain: ".music.163.com", Path: "/", MaxAge: 3600})
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 803})
			case "/eapi/nuser/account/get":
				close(accountEntered)
				<-releaseAccount
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 200, "profile": map[string]any{"userId": 1, "nickname": "RaceUser"}})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()

		p := NewWithOptions(Options{Client: httpxtest.NewHostRewriteClient(srv), EnableQRAuth: true, SessionDir: t.TempDir()})
		defer func() { _ = p.Close() }()
		created := p.mustCreateQR(t)

		var wg sync.WaitGroup
		wg.Add(1)
		var pollRes *QRCodeStatusResult
		go func() {
			defer wg.Done()
			pollRes = p.mustPollStatus(t, context.Background(), created.SessionID)
		}()

		<-accountEntered
		if err := p.LogoutAuthSession(); err != nil {
			t.Fatalf("LogoutAuthSession failed: %v", err)
		}
		close(releaseAccount)
		wg.Wait()

		if pollRes.Status != "expired" || pollRes.LoggedIn {
			t.Fatalf("expected cancelled/expired status after concurrent Logout, got %+v", pollRes)
		}
		if p.GetAuthSession().(AuthSessionInfo).LoggedIn {
			t.Fatal("Logout race must NOT resurrect logged-in session")
		}
	})

	t.Run("single_flight_deduplicates_concurrent_polls", func(t *testing.T) {
		var pollCalls atomic.Int32
		gate := make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/eapi/login/qrcode/unikey":
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 200, "unikey": "dedup-unikey"})
			case "/eapi/login/qrcode/client/login":
				pollCalls.Add(1)
				<-gate
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 800, "message": "expired"})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()

		p := NewWithOptions(Options{Client: httpxtest.NewHostRewriteClient(srv), EnableQRAuth: true, SessionDir: t.TempDir()})
		defer func() { _ = p.Close() }()
		created := p.mustCreateQR(t)

		var wg sync.WaitGroup
		for i := 0; i < 4; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				st := p.mustPollStatus(t, context.Background(), created.SessionID)
				if st.Status != "expired" {
					t.Errorf("expected expired, got %+v", st)
				}
			}()
		}
		time.Sleep(50 * time.Millisecond)
		close(gate)
		wg.Wait()

		if got := pollCalls.Load(); got != 1 {
			t.Fatalf("expected exactly 1 upstream poll call via single-flight, got %d", got)
		}
	})

	t.Run("oversized_session_file_rejected", func(t *testing.T) {
		dir := t.TempDir()
		bigFile := filepath.Join(dir, neteaseSessionFileName)
		if err := os.WriteFile(bigFile, make([]byte, maxNeteaseSessionFileBytes+16), 0o600); err != nil {
			t.Fatalf("write oversized file: %v", err)
		}
		st := NewSessionStore(dir)
		if st.Info().LoggedIn {
			t.Fatal("oversized session file must not be loaded")
		}
	})
}

func (p *Parser) mustCreateQR(t *testing.T) *QRCodeCreateResult {
	t.Helper()
	res, err := p.CreateAuthQRCode(context.Background(), "")
	if err != nil {
		t.Fatalf("CreateAuthQRCode failed: %v", err)
	}
	return res.(*QRCodeCreateResult)
}

func (p *Parser) mustPollStatus(t *testing.T, ctx context.Context, sessionID string) *QRCodeStatusResult {
	t.Helper()
	res, err := p.GetAuthQRCodeStatus(ctx, sessionID)
	if err != nil {
		t.Fatalf("GetAuthQRCodeStatus failed: %v", err)
	}
	return res.(*QRCodeStatusResult)
}
