package douyinhome

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/httpx"
	"github.com/ZyphrZero/omniclip/internal/httpx/httpxtest"
	"github.com/ZyphrZero/omniclip/internal/platforms/douyin"
	"github.com/ZyphrZero/omniclip/internal/registry"
)

func newMockHomeParser(t *testing.T, handler http.HandlerFunc) *Parser {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)

	zeroDelay := time.Duration(0)
	return NewWithOptions(Options{
		Client:    httpxtest.NewHostRewriteClient(srv),
		PageDelay: &zeroDelay,
	})
}

func TestParse_MissingCookieReturns401WithoutNetworkCall(t *testing.T) {
	t.Setenv("DOUYIN_COOKIE", "")
	called := false
	parser := newMockHomeParser(t, func(w http.ResponseWriter, r *http.Request) {
		called = true
		w.WriteHeader(http.StatusInternalServerError)
	})

	_, err := parser.Parse(context.Background(), &registry.ParseRequest{
		URL: "https://www.douyin.com/user/MS4wLjABAAAA_mock_user_123",
	})
	if called {
		t.Fatal("should not issue network call when cookie is missing")
	}
	var appErr *contract.AppError
	if !errors.As(err, &appErr) || appErr.Code != contract.CodeUnauthorized {
		t.Fatalf("expected 401 AppError, got %v", err)
	}
	wire, _ := contract.Marshal(contract.FromError(err))
	if !strings.Contains(string(wire), `"data":[]`) {
		t.Errorf("expected data:[], got %s", string(wire))
	}
}

func TestParse_ShortLinkAndMultiPageBatch(t *testing.T) {
	const secUID = "MS4wLjABAAAA_mock-user_987654"
	t.Setenv("DOUYIN_COOKIE", "mock_env_flag=1")

	pageCalls := 0
	parser := newMockHomeParser(t, func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get("X-Original-Host")
		switch {
		case origHost == "v.douyin.com" && r.URL.Path == "/iY_user-1/":
			// Hyphen and underscore in short link path (failed in legacy PHP regex).
			w.Header().Set("Location", "https://www.douyin.com/user/"+secUID+"?from_tab_name=main")
			w.WriteHeader(http.StatusFound)

		case origHost == "www.douyin.com" && r.URL.Path == "/aweme/v1/web/aweme/post/":
			pageCalls++
			if gotCookie := r.Header.Get("Cookie"); gotCookie != "mock_env_flag=1" {
				t.Errorf("unexpected Cookie header: %q", gotCookie)
			}
			if gotUID := r.URL.Query().Get("sec_user_id"); gotUID != secUID {
				t.Errorf("unexpected sec_user_id: %q", gotUID)
			}
			cursor := r.URL.Query().Get("max_cursor")
			w.Header().Set("Content-Type", "application/json")
			if cursor == "0" {
				_, _ = w.Write([]byte(`{
					"status_code": 0,
					"has_more": 1,
					"max_cursor": 1735660800000,
					"aweme_list": [
						{
							"aweme_id": "7351000000000000001",
							"desc": "主页第一条视频 #测试",
							"create_time": 1735660800,
							"author": {"uid": "1001", "sec_uid": "` + secUID + `", "nickname": "主页作者"},
							"text_extra": [{"hashtag_name": "测试"}],
							"statistics": {"digg_count": 88, "play_count": 1000},
							"video": {
								"duration": 12000,
								"cover": {"url_list": ["http://p3-sign.douyinpic.com/c1.jpg"]},
								"bit_rate": [
									{
										"gear_name": "normal_1080_0",
										"bit_rate": 2200000,
										"play_addr": {
											"width": 1080,
											"height": 1920,
											"data_size": 3145728,
											"url_list": ["http://v3-web.douyinvod.com/playwm/home_v1.mp4"]
										}
									}
								]
							}
						}
					]
				}`))
				return
			}
			// Page 2: returns an image gallery item and has_more=0
			_, _ = w.Write([]byte(`{
				"status_code": 0,
				"has_more": 0,
				"max_cursor": 1735600000000,
				"aweme_list": [
					{
						"aweme_id": "7351000000000000002",
						"desc": "主页第二条图集",
						"create_time": 1735600000,
						"author": {"uid": "1001", "nickname": "主页作者"},
						"images": [
							{"url_list": ["http://p3-sign.douyinpic.com/g1.jpg"]},
							{"url_list": ["http://p3-sign.douyinpic.com/g2.jpg"]}
						]
					}
				]
			}`))

		default:
			t.Fatalf("unexpected request: %s %s", origHost, r.URL.String())
		}
	})

	res, err := parser.Parse(context.Background(), &registry.ParseRequest{
		RawText: "长按复制此条消息，打开抖音查看他的主页 https://v.douyin.com/iY_user-1/。",
		Count:   20,
	})
	if err != nil {
		t.Fatalf("Parse failed: %v", err)
	}
	if pageCalls != 2 {
		t.Errorf("expected 2 paginated calls, got %d", pageCalls)
	}

	items, ok := res.CustomData.([]*contract.MediaData)
	if !ok || len(items) != 2 {
		t.Fatalf("expected 2 *contract.MediaData items, got %T (%v)", res.CustomData, res.CustomData)
	}

	// Item 1: Video
	if items[0].Type != contract.MediaTypeVideo {
		t.Errorf("item[0] expected video, got %s", items[0].Type)
	}
	if items[0].URL != "https://v3-web.douyinvod.com/play/home_v1.mp4?mime_type=video_mp4" {
		t.Errorf("item[0] unexpected URL: %s", items[0].URL)
	}
	if items[0].Author.Name != "主页作者" || items[0].Author.ID != "1001" {
		t.Errorf("item[0] unexpected author: %+v", items[0].Author)
	}
	if items[0].PublishTime != "2025-01-01 00:00:00" {
		t.Errorf("item[0] unexpected publish_time: %s", items[0].PublishTime)
	}

	// Item 2: Image gallery
	if items[1].Type != contract.MediaTypeImage || len(items[1].Images) != 2 {
		t.Errorf("item[1] unexpected image item: %+v", items[1])
	}

	// Check wire envelope has pagination alongside data array
	rawBytes, err := contract.Marshal(res.ToResponse())
	if err != nil {
		t.Fatalf("marshal response: %v", err)
	}
	var envelope map[string]any
	if err := json.Unmarshal(rawBytes, &envelope); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	pag, ok := envelope["pagination"].(map[string]any)
	if !ok || pag["total"].(float64) != 2 || pag["has_more"] != false {
		t.Errorf("unexpected pagination: %+v", envelope["pagination"])
	}
}

func TestMatcher_CoexistsWithSingleWorkDouyin(t *testing.T) {
	reg := registry.New()
	reg.MustRegister(New(httpx.NewTestClient(nil)), douyin.New(httpx.NewTestClient(nil)))

	// Pure profile URL -> douyinhome
	p1, _, ok := reg.Detect("https://www.douyin.com/user/MS4wLjABAAAA_user123")
	if !ok || p1.Info().Name != "douyinhome" {
		t.Fatalf("expected douyinhome for profile URL, got ok=%v info=%v", ok, p1)
	}

	// Profile URL with modal_id popup -> single-work douyin
	p2, _, ok := reg.Detect("https://www.douyin.com/user/MS4wLjABAAAA_user123?modal_id=7350000000000000001")
	if !ok || p2.Info().Name != "douyin" {
		t.Fatalf("expected douyin for modal_id URL on profile page, got ok=%v info=%v", ok, p2)
	}

	// Standard video URL -> douyin
	p3, _, ok := reg.Detect("https://v.douyin.com/iYabc123/")
	if !ok || p3.Info().Name != "douyin" {
		t.Fatalf("expected douyin for short link, got ok=%v info=%v", ok, p3)
	}

	// Untrusted / spoofed Douyin subdomains must be rejected by Match.
	homeParser := New(httpx.NewTestClient(nil))
	for _, bad := range []string{
		"https://evil.douyin.com/user/MS4wLjABAAAA_user123",
		"https://evil.com/user/MS4wLjABAAAA_user123",
		"https://v.douyin.com/user/MS4wLjABAAAA_user123",
	} {
		if homeParser.Match(bad) {
			t.Errorf("Match(%q) = true, want false", bad)
		}
	}
}

func TestShareURLHardeningZeroOutboundAndExternalRedirectBlock(t *testing.T) {
	t.Setenv("DOUYIN_COOKIE", "mock_env_flag=1")

	var totalHits atomic.Int32
	var evilHits atomic.Int32
	var shortCookieLeaks atomic.Int32

	parser := newMockHomeParser(t, func(w http.ResponseWriter, r *http.Request) {
		totalHits.Add(1)
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		if origHost == "evil.com" {
			evilHits.Add(1)
			w.WriteHeader(http.StatusOK)
			return
		}
		if origHost == "v.douyin.com" {
			if r.Header.Get("Cookie") != "" {
				shortCookieLeaks.Add(1)
			}
			http.Redirect(w, r, "https://evil.com/user/MS4wLjABAAAA_user123", http.StatusFound)
			return
		}
		http.NotFound(w, r)
	})
	ctx := context.Background()

	// 1. Unknown domain and non-short URL without sec_uid must make 0 outbound requests.
	before := totalHits.Load()
	for _, raw := range []string{
		"https://evil.com/user/MS4wLjABAAAA_user123",
		"https://evil.douyin.com/user/MS4wLjABAAAA_user123",
		"https://www.douyin.com/discover",
		"https://www.bilibili.com/video/BV1xx411c7mD",
	} {
		_, err := parser.Parse(ctx, &registry.ParseRequest{URL: raw})
		var appErr *contract.AppError
		if !errors.As(err, &appErr) || appErr.Code != contract.CodeBadRequest {
			t.Errorf("Parse(%q): expected CodeBadRequest, got %v", raw, err)
		}
	}
	if delta := totalHits.Load() - before; delta != 0 {
		t.Errorf("expected 0 outbound requests for unknown/non-profile URLs, got %d", delta)
	}

	// 2. Short link redirecting to external domain is blocked with 0 hits to evil.com and 0 cookie leaks.
	_, err := parser.Parse(ctx, &registry.ParseRequest{URL: "https://v.douyin.com/to_evil/"})
	var appErr *contract.AppError
	if !errors.As(err, &appErr) || appErr.Code != contract.CodeBadRequest {
		t.Fatalf("expected CodeBadRequest on external redirect, got %v", err)
	}
	if evilHits.Load() != 0 {
		t.Errorf("expected 0 requests to evil.com, got %d", evilHits.Load())
	}
	if shortCookieLeaks.Load() != 0 {
		t.Errorf("expected 0 cookie leaks to v.douyin.com, got %d", shortCookieLeaks.Load())
	}
}

func TestParse_SessionStoreFallbackAndCookiePriority(t *testing.T) {
	const secUID = "MS4wLjABAAAA_qr_session_home_1"
	t.Setenv("DOUYIN_COOKIE", "")

	store := douyin.NewSessionStore(t.TempDir())
	if err := store.Save([]douyin.CDPCookie{
		{Name: "sessionid", Value: "qr_sess_token_abc", Domain: ".douyin.com", Path: "/", Secure: true, HTTPOnly: true},
		{Name: "ttwid", Value: "qr_ttwid_xyz", Domain: ".douyin.com", Path: "/"},
	}, &douyin.AuthUserSummary{UserID: "u_qr_1", Nickname: "扫码测试用户"}); err != nil {
		t.Fatalf("store.Save failed: %v", err)
	}

	var observedCookies []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		if origHost == "www.douyin.com" && r.URL.Path == "/aweme/v1/web/aweme/post/" {
			observedCookies = append(observedCookies, r.Header.Get("Cookie"))
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"status_code": 0,
				"has_more": 0,
				"max_cursor": 0,
				"aweme_list": [
					{
						"aweme_id": "7351000000000000099",
						"desc": "扫码会话复用主页测试",
						"create_time": 1735660800,
						"author": {"uid": "1001", "sec_uid": "` + secUID + `", "nickname": "主页作者"},
						"images": [{"url_list": ["https://p3-sign.douyinpic.com/qr_home.jpg"]}]
					}
				]
			}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	zeroDelay := time.Duration(0)
	parser := NewWithOptions(Options{
		Client:       httpxtest.NewHostRewriteClient(srv),
		PageDelay:    &zeroDelay,
		SessionStore: store,
	})

	// 1. DOUYIN_COOKIE empty & req.Cookie empty -> falls back to QR SessionStore.
	res1, err := parser.Parse(context.Background(), &registry.ParseRequest{
		URL: "https://www.douyin.com/user/" + secUID,
	})
	if err != nil {
		t.Fatalf("Parse with QR SessionStore fallback failed: %v", err)
	}
	items1, ok := res1.CustomData.([]*contract.MediaData)
	if !ok || len(items1) != 1 {
		t.Fatalf("expected 1 MediaData item, got %T (%v)", res1.CustomData, res1.CustomData)
	}
	if len(observedCookies) != 1 || !strings.Contains(observedCookies[0], "sessionid=qr_sess_token_abc") {
		t.Fatalf("expected QR SessionStore cookie to be sent, got %v", observedCookies)
	}

	// 2. DOUYIN_COOKIE set, req.Cookie empty -> SessionStore still takes priority over DOUYIN_COOKIE.
	t.Setenv("DOUYIN_COOKIE", "sessionid=env_fallback_cookie")
	if _, err := parser.Parse(context.Background(), &registry.ParseRequest{
		URL: "https://www.douyin.com/user/" + secUID,
	}); err != nil {
		t.Fatalf("Parse with SessionStore > DOUYIN_COOKIE failed: %v", err)
	}
	if len(observedCookies) != 2 || !strings.Contains(observedCookies[1], "sessionid=qr_sess_token_abc") {
		t.Fatalf("expected SessionStore to beat DOUYIN_COOKIE, got %q", observedCookies[1])
	}

	// 3. Explicit req.Cookie takes highest priority over both SessionStore and DOUYIN_COOKIE.
	if _, err := parser.Parse(context.Background(), &registry.ParseRequest{
		URL:    "https://www.douyin.com/user/" + secUID,
		Cookie: "sessionid=explicit_req_cookie",
	}); err != nil {
		t.Fatalf("Parse with req.Cookie priority failed: %v", err)
	}
	if len(observedCookies) != 3 || observedCookies[2] != "sessionid=explicit_req_cookie" {
		t.Fatalf("expected explicit req.Cookie priority, got %q", observedCookies[2])
	}
}

func TestParse_ControlCharCookieRejectionAndUntrustedPostEndpointGating(t *testing.T) {
	const secUID = "MS4wLjABAAAA_sec_gate_test_1"
	t.Setenv("DOUYIN_COOKIE", "sessionid=env_valid_cookie")

	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer srv.Close()

	zeroDelay := time.Duration(0)
	parser := NewWithOptions(Options{
		Client:    httpxtest.NewHostRewriteClient(srv),
		PageDelay: &zeroDelay,
	})

	// 1. Explicit req.Cookie carrying control chars (< 0x20 or 0x7f) must be rejected with 401 and 0 outbound hits.
	for _, badCookie := range []string{
		"sessionid=abc\r\nX-Injected: 1",
		"sessionid=abc\x00def",
		"sessionid=abc\x07bell",
		"sessionid=abc\x1funitsep",
		"sessionid=abc\x7fdel",
	} {
		_, err := parser.Parse(context.Background(), &registry.ParseRequest{
			URL:    "https://www.douyin.com/user/" + secUID,
			Cookie: badCookie,
		})
		var appErr *contract.AppError
		if !errors.As(err, &appErr) || appErr.Code != contract.CodeUnauthorized {
			t.Errorf("Parse(badCookie=%q): expected 401 AppError, got %v", badCookie, err)
		}
	}

	// 2. sanitizeHeaderValue must strip all control chars < 0x20 and 0x7f.
	if got := sanitizeHeaderValue("a\x00b\x07c\x09d\x1fe\x7ff\r\ng"); got != "abcdefg" {
		t.Errorf("sanitizeHeaderValue stripped unexpectedly: got %q, want %q", got, "abcdefg")
	}

	// 3. Untrusted / non-HTTPS / short-link custom PostEndpoint must be blocked by AllowsCredentials with 0 outbound hits.
	for _, untrustedEP := range []string{
		"https://evil.com/aweme/v1/web/aweme/post/",
		"http://www.douyin.com/aweme/v1/web/aweme/post/",
		"https://v.douyin.com/aweme/v1/web/aweme/post/",
		"https://evil.douyin.com/aweme/v1/web/aweme/post/",
	} {
		p := NewWithOptions(Options{
			Client:       httpxtest.NewHostRewriteClient(srv),
			PostEndpoint: untrustedEP,
			PageDelay:    &zeroDelay,
		})
		_, err := p.Parse(context.Background(), &registry.ParseRequest{
			URL:    "https://www.douyin.com/user/" + secUID,
			Cookie: "sessionid=valid_cookie_123",
		})
		var appErr *contract.AppError
		if !errors.As(err, &appErr) || appErr.Code != contract.CodeUnauthorized {
			t.Errorf("untrusted PostEndpoint %q: expected 401 AppError, got %v", untrustedEP, err)
		}
	}

	if got := hits.Load(); got != 0 {
		t.Fatalf("expected 0 outbound hits for control-char cookies and untrusted PostEndpoints, got %d", got)
	}
}

func TestParse_Argus403AutoUpgradesToSameOriginBrowserEvalAndRespectsCookiePriority(t *testing.T) {
	const secUID = "MS4wLjABAAAA_argus_cdp_upgrade_1"
	t.Setenv("DOUYIN_COOKIE", "")

	store := douyin.NewSessionStore(t.TempDir())
	if err := store.Save([]douyin.CDPCookie{
		{Name: "sessionid", Value: "qr_sess_argus_ok", Domain: ".douyin.com", Path: "/", Secure: true, HTTPOnly: true},
		{Name: "UIFID", Value: "uifid_token_123", Domain: ".douyin.com", Path: "/", Secure: true},
	}, &douyin.AuthUserSummary{UserID: "u_argus", Nickname: "扫码用户"}); err != nil {
		t.Fatalf("store.Save failed: %v", err)
	}

	var httpHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		httpHits.Add(1)
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte("Blocked by ArgusSecurityPlugin Uifid Not Found"))
	}))
	defer srv.Close()

	var (
		evalCalls       int
		capturedTarget  string
		capturedHdr     string
		capturedCookies []douyin.CDPCookie
	)
	zeroDelay := time.Duration(0)
	parser := NewWithOptions(Options{
		Client:            httpxtest.NewHostRewriteClient(srv),
		PageDelay:         &zeroDelay,
		SessionStore:      store,
		EnableBrowserAuth: true,
		BrowserEval: func(ctx context.Context, targetURL, cookieHeader string, cdpCookies []douyin.CDPCookie, asyncJSExpr string) (string, error) {
			evalCalls++
			capturedTarget = targetURL
			capturedHdr = cookieHeader
			capturedCookies = cdpCookies
			return `{
				"http_status": 200,
				"status_code": 0,
				"has_more": true,
				"max_cursor": 1797180904000,
				"has_aweme_list": true,
				"aweme_list": [
					{
						"aweme_id": "7718872194121511589",
						"desc": "同源 bdms 签名拉取成功",
						"create_time": 1735660800,
						"author": {"uid": "10001", "sec_uid": "` + secUID + `", "nickname": "测试作者"},
						"images": [{"url_list": ["https://p3-sign.douyinpic.com/cdp_ok.jpg"]}]
					}
				]
			}`, nil
		},
	})

	// 1. SessionStore credentials: injects structured CDPCookies on Argus 403 upgrade.
	res, err := parser.Parse(context.Background(), &registry.ParseRequest{
		URL: "https://www.douyin.com/user/" + secUID,
	})
	if err != nil {
		t.Fatalf("Parse failed after Argus 403 -> BrowserEval upgrade: %v", err)
	}
	if evalCalls != 1 {
		t.Fatalf("expected 1 BrowserEval call, got %d", evalCalls)
	}
	if capturedTarget != "https://www.douyin.com/user/"+secUID {
		t.Errorf("unexpected CDP targetURL: %q", capturedTarget)
	}
	if len(capturedCookies) == 0 {
		t.Errorf("expected structured SessionStore CDPCookies to be passed, got empty")
	}
	items, ok := res.CustomData.([]*contract.MediaData)
	if !ok || len(items) != 1 || items[0].Title != "同源 bdms 签名拉取成功" {
		t.Fatalf("unexpected parsed items: %+v", res.CustomData)
	}

	// 2. Explicit request cookie override: must NOT leak/mix SessionStore CDPCookies into BrowserEval.
	if _, err := parser.Parse(context.Background(), &registry.ParseRequest{
		URL:    "https://www.douyin.com/user/" + secUID,
		Cookie: "sessionid=override_explicit_token",
	}); err != nil {
		t.Fatalf("Parse with explicit req.Cookie failed: %v", err)
	}
	if len(capturedCookies) != 0 {
		t.Errorf("expected nil CDPCookies when explicit req.Cookie is supplied, got %d cookies", len(capturedCookies))
	}
	if capturedHdr != "sessionid=override_explicit_token" {
		t.Errorf("expected explicit req.Cookie header, got %q", capturedHdr)
	}
}

func TestParse_BareDouyinUniqueIDRejectedAndSelfProfileResolution(t *testing.T) {
	const selfSecUID = "MS4wLjABAAAA_mock_self_user_001"
	t.Setenv("DOUYIN_COOKIE", "sessionid=self_test_cookie")

	var outboundHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		outboundHits.Add(1)
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case origHost == "www.douyin.com" && r.URL.Path == "/aweme/v1/web/user/profile/self/":
			_, _ = w.Write([]byte(`{"status_code":0,"user":{"uid":"10001","sec_uid":"` + selfSecUID + `","nickname":"测试作者"}}`))
		case origHost == "www.douyin.com" && r.URL.Path == "/aweme/v1/web/aweme/post/":
			if got := r.URL.Query().Get("sec_user_id"); got != selfSecUID {
				t.Errorf("sec_user_id = %q, want %q", got, selfSecUID)
			}
			_, _ = w.Write([]byte(`{"status_code":0,"has_more":0,"max_cursor":0,"aweme_list":[{"aweme_id":"7700000000000000001","desc":"我的主页作品","create_time":1735660800,"author":{"uid":"10001","sec_uid":"` + selfSecUID + `","nickname":"测试作者"},"images":[{"url_list":["https://p3-sign.douyinpic.com/self1.jpg"]}]}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	zeroDelay := time.Duration(0)
	parser := NewWithOptions(Options{
		Client:    httpxtest.NewHostRewriteClient(srv),
		PageDelay: &zeroDelay,
	})

	// 1. Bare numeric Douyin ID (e.g. "618554732") must return 400 BadRequest with 0 outbound calls.
	for _, nonSecUID := range []string{"618554732", "my_douyin_account"} {
		_, err := parser.Parse(context.Background(), &registry.ParseRequest{ID: nonSecUID})
		var appErr *contract.AppError
		if !errors.As(err, &appErr) || appErr.Code != contract.CodeBadRequest {
			t.Fatalf("Parse(ID=%q): expected 400 BadRequest, got %v", nonSecUID, err)
		}
	}
	if got := outboundHits.Load(); got != 0 {
		t.Fatalf("expected 0 outbound calls for bare non-sec_uid inputs, got %d", got)
	}

	// 2. `self` and `https://www.douyin.com/user/self` resolve current authenticated user's sec_uid and fetch works.
	for _, req := range []*registry.ParseRequest{
		{ID: "self"},
		{URL: "https://www.douyin.com/user/self"},
	} {
		res, err := parser.Parse(context.Background(), req)
		if err != nil {
			t.Fatalf("Parse(%+v) failed: %v", req, err)
		}
		items, ok := res.CustomData.([]*contract.MediaData)
		if !ok || len(items) != 1 || items[0].Title != "我的主页作品" {
			t.Fatalf("unexpected self works: %+v", res.CustomData)
		}
	}
}

func TestParse_DouyinAccountIDLookupViaCDPAndExactNotFound(t *testing.T) {
	const (
		targetSecUID = "MS4wLjABAAAAY6Qwlsihn2FMHkGABTlwOQvKDZXTmnWKz1UXEhTn_4E"
	)
	t.Setenv("DOUYIN_COOKIE", "sessionid=acct_lookup_cookie")

	var httpHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		httpHits.Add(1)
		http.NotFound(w, r)
	}))
	defer srv.Close()

	var (
		capturedTargets []string
		capturedExprs   []string
	)
	zeroDelay := time.Duration(0)
	parser := NewWithOptions(Options{
		Client:            httpxtest.NewHostRewriteClient(srv),
		PageDelay:         &zeroDelay,
		EnableBrowserAuth: true,
		BrowserEval: func(ctx context.Context, targetURL, cookieHeader string, cdpCookies []douyin.CDPCookie, asyncJSExpr string) (string, error) {
			capturedTargets = append(capturedTargets, targetURL)
			capturedExprs = append(capturedExprs, asyncJSExpr)
			if strings.HasPrefix(targetURL, "https://www.douyin.com/search/") {
				if strings.Contains(asyncJSExpr, `"618554732"`) {
					return `{"resolved_sec_uid":"` + targetSecUID + `","http_status":200}`, nil
				}
				return `{"user_not_found":true,"http_status":200}`, nil
			}
			if targetURL == "https://www.douyin.com/user/"+targetSecUID {
				return `{
					"resolved_sec_uid": "` + targetSecUID + `",
					"http_status": 200,
					"status_code": 0,
					"has_more": true,
					"max_cursor": 1790000000000,
					"has_aweme_list": true,
					"aweme_list": [
						{
							"aweme_id": "7700000000000000732",
							"desc": "抖音号精确匹配作品",
							"create_time": 1735660800,
							"author": {"uid": "83563846448", "sec_uid": "` + targetSecUID + `", "nickname": "GRZB"},
							"images": [{"url_list": ["https://p3-sign.douyinpic.com/grzb1.jpg"]}]
						}
					]
				}`, nil
			}
			return `{}`, errors.New("unexpected targetURL: " + targetURL)
		},
	})

	// 1. Exact Douyin account ID ("@618554732" -> "618554732") resolves via `/search/618554732?type=user`
	// and fetches works on `/user/<targetSecUID>` without any `/user/profile/self/` HTTP round-trip.
	res, err := parser.Parse(context.Background(), &registry.ParseRequest{ID: "@618554732"})
	if err != nil {
		t.Fatalf("Parse(@618554732) failed: %v", err)
	}
	if httpHits.Load() != 0 {
		t.Errorf("expected 0 outbound HTTP calls during account ID lookup, got %d", httpHits.Load())
	}
	if len(capturedTargets) != 2 ||
		capturedTargets[0] != "https://www.douyin.com/search/618554732?type=user" ||
		capturedTargets[1] != "https://www.douyin.com/user/"+targetSecUID {
		t.Fatalf("unexpected 2-step CDP targets: %v", capturedTargets)
	}
	if !strings.Contains(capturedExprs[0], `"618554732"`) || !strings.Contains(capturedExprs[1], targetSecUID) {
		t.Errorf("expected normalized accountId in step 1 JS and resolved sec_uid in step 2 JS")
	}
	pag, ok := res.ExtraFields["pagination"].(Pagination)
	if !ok || pag.SecUID != targetSecUID || !pag.HasMore {
		t.Fatalf("expected pagination.SecUID=%q, got %+v", targetSecUID, res.ExtraFields["pagination"])
	}

	// 2. Non-existent Douyin account ID stops at step 1 and returns 404 NotFound (never mismatches similar accounts).
	capturedTargets = nil
	_, err = parser.Parse(context.Background(), &registry.ParseRequest{ID: "nonexistent_account_999"})
	var appErr *contract.AppError
	if !errors.As(err, &appErr) || appErr.Code != contract.CodeNotFound {
		t.Fatalf("expected 404 NotFound for unmatched account ID, got %v", err)
	}
	if len(capturedTargets) != 1 || capturedTargets[0] != "https://www.douyin.com/search/nonexistent_account_999?type=user" {
		t.Fatalf("expected only step 1 search call for not-found ID, got %v", capturedTargets)
	}
}

func TestParse_DouyinHomeCDPGuardErrorsAndJSInvariants(t *testing.T) {
	t.Setenv("DOUYIN_COOKIE", "sessionid=guard_test_cookie")

	// 1. Static invariants: PreNav XHR observer must NOT touch window.fetch (preserving bdms readiness detection);
	// search & post JS must race window.fetch against live CAPTCHA + timeout guards and enforce absolute deadlines.
	if strings.Contains(jsDouyinSearchResponseObserver, "window.fetch") {
		t.Fatalf("jsDouyinSearchResponseObserver must not hook window.fetch before bdms")
	}
	if !strings.Contains(jsDouyinSearchResponseObserver, "/aweme/v1/web/discover/search") {
		t.Fatalf("jsDouyinSearchResponseObserver missing discover/search URL filter")
	}
	searchJS := buildDouyinAccountSearchJS("618554732", 8000, time.Now().Add(8*time.Second).UnixMilli())
	worksJS := buildDouyinHomeFetchJS("MS4wLjABAAAA_test", 0, 18, 1, 8000, time.Now().Add(8*time.Second).UnixMilli())
	for name, js := range map[string]string{
		"buildDouyinAccountSearchJS": searchJS,
		"buildDouyinHomeFetchJS":     worksJS,
	} {
		for _, mustHave := range []string{
			"Promise.race",
			"isCaptchaVisible",
			"nocaptcha-container",
			`iframe[src*="verifycenter/captcha"]`,
			"absDeadlineAt",
		} {
			if !strings.Contains(js, mustHave) {
				t.Errorf("%s missing required guard token %q", name, mustHave)
			}
		}
	}

	// 2. Step 1 CAPTCHA / risk_blocked returns 429 immediately without executing step 2.
	zeroDelay := time.Duration(0)
	var stepCount int
	pRisk := NewWithOptions(Options{
		PageDelay:         &zeroDelay,
		EnableBrowserAuth: true,
		BrowserEval: func(ctx context.Context, targetURL, cookieHeader string, cdpCookies []douyin.CDPCookie, asyncJSExpr string) (string, error) {
			stepCount++
			return `{"risk_blocked":true,"http_status":429}`, nil
		},
	})
	_, err := pRisk.Parse(context.Background(), &registry.ParseRequest{ID: "618554732"})
	var appErr *contract.AppError
	if !errors.As(err, &appErr) || appErr.Code != contract.CodeTooManyRequests {
		t.Fatalf("expected 429 TooManyRequests on step 1 risk_blocked, got %v", err)
	}
	if stepCount != 1 {
		t.Fatalf("expected step 2 skipped when step 1 is risk_blocked, got %d calls", stepCount)
	}

	// 3. Step 1 timed_out returns 504 GatewayTimeout.
	pTimeout := NewWithOptions(Options{
		PageDelay:         &zeroDelay,
		EnableBrowserAuth: true,
		BrowserEval: func(ctx context.Context, targetURL, cookieHeader string, cdpCookies []douyin.CDPCookie, asyncJSExpr string) (string, error) {
			return `{"timed_out":true}`, nil
		},
	})
	_, err = pTimeout.Parse(context.Background(), &registry.ParseRequest{ID: "618554732"})
	if !errors.As(err, &appErr) || appErr.Code != contract.CodeGatewayTimeout {
		t.Fatalf("expected 504 GatewayTimeout on step 1 timed_out, got %v", err)
	}

	// 4. Step 2 non_json_response (e.g. HTML returned on HTTP 200) returns 500 InternalError (not misleading 404).
	const secUID = "MS4wLjABAAAA_html_resp_test_1"
	pHTML := NewWithOptions(Options{
		PageDelay:         &zeroDelay,
		EnableBrowserAuth: true,
		BrowserEval: func(ctx context.Context, targetURL, cookieHeader string, cdpCookies []douyin.CDPCookie, asyncJSExpr string) (string, error) {
			if strings.HasPrefix(targetURL, "https://www.douyin.com/search/") {
				return `{"resolved_sec_uid":"` + secUID + `","http_status":200}`, nil
			}
			return `{"resolved_sec_uid":"` + secUID + `","http_status":200,"non_json_response":true,"aweme_list":[]}`, nil
		},
	})
	_, err = pHTML.Parse(context.Background(), &registry.ParseRequest{ID: "618554732"})
	if !errors.As(err, &appErr) || appErr.Code != contract.CodeInternalError {
		t.Fatalf("expected 500 InternalError on non_json_response, got %v", err)
	}
}

func TestParse_EnrichesZeroVideoPlayCountViaCookieFreeAID392139AndOmitsMaskedGalleryZero(t *testing.T) {
	const (
		secUID = "MS4wLjABAAAA_enrich_play_count_1"
		vidID  = "7676367575256706929"
		imgID  = "7593409182155691173"
	)
	t.Setenv("DOUYIN_COOKIE", "sessionid=secret_session_must_not_leak")

	var detailCalls atomic.Int32
	var detailCookieLeaks atomic.Int32
	var imgDetailCalls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case origHost == "www.douyin.com" && r.URL.Path == "/aweme/v1/web/aweme/post/":
			_, _ = w.Write([]byte(`{
				"status_code": 0,
				"has_more": 0,
				"max_cursor": 0,
				"aweme_list": [
					{
						"aweme_id": "` + vidID + `",
						"desc": "他人主页视频",
						"create_time": 1735660800,
						"author": {"uid": "83563846448", "sec_uid": "` + secUID + `", "nickname": "GRZB"},
						"statistics": {"play_count": 0, "digg_count": 4550, "comment_count": 105},
						"video": {
							"duration": 10000,
							"play_addr": {"url_list": ["https://v3-web.douyinvod.com/play/v1.mp4"]}
						}
					},
					{
						"aweme_id": "` + imgID + `",
						"desc": "他人主页图集",
						"create_time": 1735660700,
						"author": {"uid": "83563846448", "sec_uid": "` + secUID + `", "nickname": "GRZB"},
						"statistics": {"play_count": 0, "digg_count": 204782, "comment_count": 844},
						"images": [{"url_list": ["https://p3-sign.douyinpic.com/img1.jpg"]}]
					}
				]
			}`))
		case origHost == "api.amemv.com" && r.URL.Path == "/aweme/v1/aweme/detail/":
			detailCalls.Add(1)
			if r.Header.Get("Cookie") != "" {
				detailCookieLeaks.Add(1)
			}
			if r.URL.Query().Get("aweme_id") == imgID {
				imgDetailCalls.Add(1)
			}
			if r.URL.Query().Get("aid") != "392139" {
				t.Errorf("expected aid=392139, got %q", r.URL.Query().Get("aid"))
			}
			_, _ = w.Write([]byte(`{
				"status_code": 0,
				"aweme_detail": {
					"aweme_id": "` + vidID + `",
					"statistics": {"play_count": 41924, "digg_count": 4550}
				}
			}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	zeroDelay := time.Duration(0)
	parser := NewWithOptions(Options{
		Client:    httpxtest.NewHostRewriteClient(srv),
		PageDelay: &zeroDelay,
	})

	res, err := parser.Parse(context.Background(), &registry.ParseRequest{ID: secUID})
	if err != nil {
		t.Fatalf("Parse failed: %v", err)
	}
	if detailCalls.Load() != 1 {
		t.Fatalf("expected exactly 1 detail call (video only), got %d", detailCalls.Load())
	}
	if imgDetailCalls.Load() != 0 {
		t.Fatalf("expected 0 detail calls for image gallery, got %d", imgDetailCalls.Load())
	}
	if detailCookieLeaks.Load() != 0 {
		t.Fatalf("expected 0 Cookie headers leaked to api.amemv.com, got %d", detailCookieLeaks.Load())
	}

	items := res.CustomData.([]*contract.MediaData)
	vidStats := items[0].Extra["statistics"].(*contract.Statistics)
	if vidStats.PlayCount == nil || *vidStats.PlayCount != 41924 {
		t.Fatalf("expected enriched video play_count=41924, got %+v", vidStats)
	}
	imgStats := items[1].Extra["statistics"].(*contract.Statistics)
	if imgStats.PlayCount != nil {
		t.Fatalf("expected masked gallery play_count omitted (nil), got %d", *imgStats.PlayCount)
	}
	if imgStats.DiggCount == nil || *imgStats.DiggCount != 204782 {
		t.Fatalf("expected gallery digg_count=204782 preserved, got %+v", imgStats)
	}
}

func TestParse_PinnedOverflowTruncationRewindsMaxCursorWithoutDroppingWorks(t *testing.T) {
	const secUID = "MS4wLjABAAAAY6Qwlsihn2FMHkGABTlwOQvKDZXTmnWKz1UXEhTn_4E"
	t.Setenv("DOUYIN_COOKIE", "sessionid=pinned_overflow_test")

	// Simulate an author homepage with 2 pinned works + 3 regular works returned on cursor=0 (5 items total)
	// when the caller requests count=4. Upstream reports max_cursor for item #5 (1782059543000), which gets
	// truncated on page 1; the parser must rewind max_cursor to item #4 (1784378514000) and force has_more=true
	// so page 2 fetches item #5 instead of permanently skipping it.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		if origHost != "www.douyin.com" || r.URL.Path != "/aweme/v1/web/aweme/post/" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Query().Get("max_cursor") {
		case "0":
			_, _ = w.Write([]byte(`{
				"status_code": 0,
				"has_more": 0,
				"max_cursor": 1782059543000,
				"aweme_list": [
					{"aweme_id": "7700000000000000001", "desc": "置顶1", "is_top": 1, "create_time": 1795359106, "images": [{"url_list": ["https://p3-sign.douyinpic.com/p1.webp"]}]},
					{"aweme_id": "7700000000000000002", "desc": "置顶2", "is_top": 1, "create_time": 1768007152, "images": [{"url_list": ["https://p3-sign.douyinpic.com/p2.webp"]}]},
					{"aweme_id": "7700000000000000003", "desc": "跟得上吗", "is_top": 0, "create_time": 1784461125, "images": [{"url_list": ["https://p3-sign.douyinpic.com/r1.webp"]}]},
					{"aweme_id": "7700000000000000004", "desc": "在梦中窥见", "is_top": 0, "create_time": 1784378514, "images": [{"url_list": ["https://p3-sign.douyinpic.com/r2.webp"]}]},
					{"aweme_id": "7700000000000000005", "desc": "潜藏在暗处的", "is_top": 0, "create_time": 1782059543, "images": [{"url_list": ["https://p3-sign.douyinpic.com/r3.webp"]}]}
				]
			}`))
		case "1784378514000":
			_, _ = w.Write([]byte(`{
				"status_code": 0,
				"has_more": 0,
				"max_cursor": 1780665039000,
				"aweme_list": [
					{"aweme_id": "7700000000000000005", "desc": "潜藏在暗处的", "is_top": 0, "create_time": 1782059543, "images": [{"url_list": ["https://p3-sign.douyinpic.com/r3.webp"]}]},
					{"aweme_id": "7700000000000000006", "desc": "吃掉你的灵魂", "is_top": 0, "create_time": 1780665039, "images": [{"url_list": ["https://p3-sign.douyinpic.com/r4.webp"]}]}
				]
			}`))
		default:
			t.Fatalf("unexpected max_cursor query: %q", r.URL.Query().Get("max_cursor"))
		}
	}))
	defer srv.Close()

	zeroDelay := time.Duration(0)
	noEnrich := false
	parser := NewWithOptions(Options{
		Client:          httpxtest.NewHostRewriteClient(srv),
		PageDelay:       &zeroDelay,
		EnrichPlayCount: &noEnrich,
	})

	// Page 1: count=4 trims 5 items -> 4 items, rewinds max_cursor to item #4 (1784378514000), sets has_more=true.
	res1, err := parser.Parse(context.Background(), &registry.ParseRequest{
		ID:    secUID,
		Count: 4,
	})
	if err != nil {
		t.Fatalf("Page 1 Parse failed: %v", err)
	}
	items1 := res1.CustomData.([]*contract.MediaData)
	if len(items1) != 4 {
		t.Fatalf("expected 4 items on page 1, got %d", len(items1))
	}
	pag1 := res1.ExtraFields["pagination"].(Pagination)
	if !pag1.HasMore || pag1.MaxCursor != 1784378514000 {
		t.Fatalf("expected rewound pagination {HasMore:true, MaxCursor:1784378514000}, got %+v", pag1)
	}

	// Page 2 using rewound cursor recovers the truncated 5th item ("潜藏在暗处的").
	res2, err := parser.Parse(context.Background(), &registry.ParseRequest{
		ID:    secUID,
		Count: 4,
		Params: map[string]string{
			"max_cursor": "1784378514000",
		},
	})
	if err != nil {
		t.Fatalf("Page 2 Parse failed: %v", err)
	}
	items2 := res2.CustomData.([]*contract.MediaData)
	if len(items2) != 2 || items2[0].Title != "潜藏在暗处的" {
		t.Fatalf("expected page 2 to start with recovered item '潜藏在暗处的', got %+v", items2)
	}

	// Also verify CDP payload parser applies the same cursor rewind.
	cdpItems, cdpHasMore, cdpCursor, _, err := parseHomeWorksPayload(
		context.Background(),
		`{
			"resolved_sec_uid": "`+secUID+`",
			"http_status": 200,
			"status_code": 0,
			"has_more": false,
			"max_cursor": 1782059543000,
			"has_aweme_list": true,
			"aweme_list": [
				{"aweme_id": "1", "desc": "置顶", "is_top": true, "create_time": 1795359106, "images": [{"url_list": ["https://p3-sign.douyinpic.com/p1.webp"]}]},
				{"aweme_id": "2", "desc": "普通A", "is_top": false, "create_time": 1784378514, "images": [{"url_list": ["https://p3-sign.douyinpic.com/r2.webp"]}]},
				{"aweme_id": "3", "desc": "普通B", "is_top": false, "create_time": 1782059543, "images": [{"url_list": ["https://p3-sign.douyinpic.com/r3.webp"]}]}
			]
		}`,
		secUID,
		"618554732",
		2,
		0,
	)
	if err != nil {
		t.Fatalf("parseHomeWorksPayload failed: %v", err)
	}
	if len(cdpItems) != 2 || !cdpHasMore || cdpCursor != 1784378514000 {
		t.Fatalf("unexpected CDP rewound cursor state: len=%d hasMore=%v cursor=%d", len(cdpItems), cdpHasMore, cdpCursor)
	}
}

func TestParse_HomeImageFormatDefaultsToJPEGAndHonorsWebPOverride(t *testing.T) {
	const secUID = "MS4wLjABAAAA_home_img_fmt_test"
	t.Setenv("DOUYIN_COOKIE", "sessionid=img_fmt_cookie")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"status_code": 0,
			"has_more": 0,
			"max_cursor": 0,
			"aweme_list": [
				{
					"aweme_id": "7668637484440410342",
					"desc": "主页多格式图集",
					"create_time": 1785493802,
					"images": [
						{
							"url_list": [
								"https://p9-pc-sign.douyinpic.com/tos-cn-i-0813/pic1~tplv-dy-aweme-images:q75.webp",
								"https://p3-pc-sign.douyinpic.com/tos-cn-i-0813/pic1~tplv-dy-aweme-images:q75.webp",
								"https://p9-pc-sign.douyinpic.com/tos-cn-i-0813/pic1~tplv-dy-aweme-images:q75.jpeg"
							]
						}
					]
				}
			]
		}`))
	}))
	defer srv.Close()

	zeroDelay := time.Duration(0)
	noEnrich := false
	parser := NewWithOptions(Options{
		Client:          httpxtest.NewHostRewriteClient(srv),
		PageDelay:       &zeroDelay,
		EnrichPlayCount: &noEnrich,
	})

	// Default -> selects .jpeg
	resDefault, err := parser.Parse(context.Background(), &registry.ParseRequest{ID: secUID})
	if err != nil {
		t.Fatalf("default Parse failed: %v", err)
	}
	itemsDefault := resDefault.CustomData.([]*contract.MediaData)
	if len(itemsDefault) != 1 || len(itemsDefault[0].Images) != 1 || !strings.HasSuffix(itemsDefault[0].Images[0], ".jpeg") {
		t.Fatalf("expected default douyinhome image to select .jpeg, got %+v", itemsDefault[0].Images)
	}

	// Explicit image_format=webp -> selects .webp
	resWebP, err := parser.Parse(context.Background(), &registry.ParseRequest{
		ID:     secUID,
		Params: map[string]string{"image_format": "webp"},
	})
	if err != nil {
		t.Fatalf("webp Parse failed: %v", err)
	}
	itemsWebP := resWebP.CustomData.([]*contract.MediaData)
	if len(itemsWebP) != 1 || len(itemsWebP[0].Images) != 1 || !strings.HasSuffix(itemsWebP[0].Images[0], ".webp") {
		t.Fatalf("expected image_format=webp to select .webp, got %+v", itemsWebP[0].Images)
	}
}
