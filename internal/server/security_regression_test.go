package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/httpx/httpxtest"
	"github.com/ZyphrZero/omniclip/internal/platforms/bilibili"
	"github.com/ZyphrZero/omniclip/internal/proxy"
	"github.com/ZyphrZero/omniclip/internal/registry"
	"github.com/ZyphrZero/omniclip/internal/ssrf"
)

type wireEnvelope struct {
	Code int             `json:"code"`
	Msg  string          `json:"msg"`
	Data json.RawMessage `json:"data"`
}

func newFullStackSecurityServer(t *testing.T, upstream http.HandlerFunc) http.Handler {
	t.Helper()
	upstreamSrv := httptest.NewServer(upstream)
	t.Cleanup(upstreamSrv.Close)

	reg := NewDefaultRegistry(httpxtest.NewHostRewriteClient(upstreamSrv))
	srv, err := New(Dependencies{
		Config:   Config{RateLimitRPS: 0},
		Registry: reg,
		Logger:   newSilentLogger(),
	})
	if err != nil {
		t.Fatalf("server.New failed: %v", err)
	}
	return srv.Handler()
}

func doJSONRequest(t *testing.T, h http.Handler, method, target string, body []byte) wireEnvelope {
	t.Helper()
	var reader *bytes.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	} else {
		reader = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, target, reader)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("%s %s returned HTTP %d, want 200 (body=%s)", method, target, rec.Code, rec.Body.String())
	}
	var env wireEnvelope
	if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
		t.Fatalf("%s %s invalid JSON: %v (body=%s)", method, target, err, rec.Body.String())
	}
	return env
}

func assertFail400(t *testing.T, label string, env wireEnvelope) {
	t.Helper()
	if env.Code != contract.CodeBadRequest {
		t.Fatalf("%s: code = %d, want %d (msg=%q data=%s)", label, env.Code, contract.CodeBadRequest, env.Msg, string(env.Data))
	}
	if strings.TrimSpace(string(env.Data)) != "[]" {
		t.Fatalf("%s: expected data:[], got %s", label, string(env.Data))
	}
}

func writeBiliMockView(w http.ResponseWriter, bvid string) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"code":    0,
		"message": "0",
		"data": map[string]any{
			"bvid":     bvid,
			"aid":      170001,
			"title":    "B站安全回归测试视频",
			"desc":     "E2E验证",
			"pic":      "https://i0.hdslb.com/bfs/archive/e2e.jpg",
			"pubdate":  1735660800,
			"duration": 60,
			"cid":      10001,
			"owner":    map[string]any{"mid": 10001, "name": "UP主", "face": "https://i1.hdslb.com/face.jpg"},
			"pages":    []map[string]any{{"cid": 10001, "page": 1, "part": "P1", "duration": 60}},
		},
	})
}

func writeBiliMockPlayURL(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"code": 0,
		"data": map[string]any{
			"quality":    80,
			"format":     "mp4",
			"timelength": 60000,
			"durl": []map[string]any{
				{
					"order":  1,
					"length": 60000,
					"size":   4194304,
					"url":    "https://cn-sh-fx-01.bilivideo.com/upgcxcode/e2e.mp4?upsig=ok",
				},
			},
		},
	})
}

func TestSecurityE2E_AggregateRoutingAntiInterferenceAndExactHostDispatch(t *testing.T) {
	var (
		biliViewHits atomic.Int32
		douyinHits   atomic.Int32
		totalHits    atomic.Int32
	)

	h := newFullStackSecurityServer(t, func(w http.ResponseWriter, r *http.Request) {
		totalHits.Add(1)
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		switch {
		case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/view":
			if got := r.URL.Query().Get("bvid"); got != "BV1mqyAzSEcp" {
				t.Errorf("unexpected bvid=%q", got)
			}
			biliViewHits.Add(1)
			writeBiliMockView(w, "BV1mqyAzSEcp")
		case origHost == "api.bilibili.com" && r.URL.Path == "/x/player/playurl":
			writeBiliMockPlayURL(w)
		case strings.Contains(origHost, "douyin") || strings.Contains(origHost, "amemv"):
			douyinHits.Add(1)
			w.WriteHeader(http.StatusInternalServerError)
		default:
			t.Errorf("unexpected upstream request: %s %s%s", r.Method, origHost, r.URL.RequestURI())
			w.WriteHeader(http.StatusNotFound)
		}
	})

	// 1. Copywriting & query mentioning "douyin" around a real Bilibili link must route strictly to bilibili.
	noisyText := "douyin https://www.bilibili.com/video/BV1mqyAzSEcp?from=douyin"

	// GET /api/v1/parse
	envGet := doJSONRequest(t, h, http.MethodGet, "/api/v1/parse?url="+url.QueryEscape(noisyText), nil)
	if envGet.Code != contract.CodeOK || !strings.Contains(string(envGet.Data), `"bvid":"BV1mqyAzSEcp"`) {
		t.Fatalf("GET /api/v1/parse failed: code=%d data=%s", envGet.Code, string(envGet.Data))
	}

	// POST JSON /api/v1/parse
	postPayload, _ := json.Marshal(map[string]string{"url": noisyText})
	envPost := doJSONRequest(t, h, http.MethodPost, "/api/v1/parse", postPayload)
	if envPost.Code != contract.CodeOK || !strings.Contains(string(envPost.Data), `"bvid":"BV1mqyAzSEcp"`) {
		t.Fatalf("POST /api/v1/parse failed: code=%d data=%s", envPost.Code, string(envPost.Data))
	}

	// Removed legacy /api/sv.php must return HTTP 404 with 3.0 JSON (code:404, data:[]) and 0 upstream calls.
	legacySVReq := httptest.NewRequest(http.MethodGet, "/api/sv.php?url="+url.QueryEscape(noisyText), nil)
	legacySVRec := httptest.NewRecorder()
	h.ServeHTTP(legacySVRec, legacySVReq)
	if legacySVRec.Code != http.StatusNotFound || !strings.Contains(legacySVRec.Body.String(), `"code":404`) || !strings.Contains(legacySVRec.Body.String(), `"data":[]`) {
		t.Fatalf("expected removed GET /api/sv.php to return HTTP 404 + code:404 + data:[], got %d: %s", legacySVRec.Code, legacySVRec.Body.String())
	}

	if biliViewHits.Load() != 2 {
		t.Fatalf("expected 2 bilibili view calls, got %d", biliViewHits.Load())
	}
	if douyinHits.Load() != 0 {
		t.Fatalf("douyin must never be hit for bilibili URL with ?from=douyin, got %d", douyinHits.Load())
	}

	// 2. Hostile / bare-keyword / media-CDN inputs must return code:400, data:[] with 0 upstream hits.
	beforeHostile := totalHits.Load()
	hostileInputs := []string{
		"https://example.org/bilibili",
		"https://evil-bilibili.com/video/BV1xx411c7mD",
		"https://my-xhs.org/explore/66112233445566778899aabb",
		"https://fake-kuaishou.net/short-video/3x123",
		"https://jimeng-phishing.com/7350000000000000001",
		"https://weibocdn.com/foo",
		"https://toutiaocdn.com/bar",
		"https://pbs.twimg.com/media/abc.jpg",
		"https://evil-twitter.com/user/status/123",
	}

	for _, bad := range hostileInputs {
		assertFail400(t, "GET /api/v1/parse "+bad,
			doJSONRequest(t, h, http.MethodGet, "/api/v1/parse?url="+url.QueryEscape(bad), nil))
		body, _ := json.Marshal(map[string]string{"url": bad})
		assertFail400(t, "POST /api/v1/parse "+bad,
			doJSONRequest(t, h, http.MethodPost, "/api/v1/parse", body))
	}

	if got := totalHits.Load() - beforeHostile; got != 0 {
		t.Fatalf("expected 0 upstream hits for hostile aggregate inputs, got %d", got)
	}
}

func TestSecurityE2E_All13SinglePlatformRoutesRejectUnknownDomainWithZeroUpstreamCalls(t *testing.T) {
	var upstreamHits atomic.Int32
	h := newFullStackSecurityServer(t, func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		t.Errorf("unexpected upstream request: %s %s%s", r.Method, r.Header.Get(httpxtest.HeaderOriginalHost), r.URL.RequestURI())
		w.WriteHeader(http.StatusInternalServerError)
	})

	const attackerURL = "https://attacker.com/item/123"
	escaped := url.QueryEscape(attackerURL)

	// 1. All 14 modern /api/v1/parse/{platform} endpoints
	all14 := []string{
		"douyin", "douyinhome", "kuaishou", "xiaohongshu", "bilibili",
		"weibo", "toutiao", "pipixia", "pipigx", "zuiyou", "netease", "doubao", "jimeng", "twitter", "x",
	}
	for _, plat := range all14 {
		assertFail400(t, "GET /api/v1/parse/"+plat,
			doJSONRequest(t, h, http.MethodGet, "/api/v1/parse/"+plat+"?url="+escaped, nil))
		body, _ := json.Marshal(map[string]string{"url": attackerURL})
		assertFail400(t, "POST /api/v1/parse/"+plat,
			doJSONRequest(t, h, http.MethodPost, "/api/v1/parse/"+plat, body))
	}

	// 2. Removed legacy routes must return HTTP 404 + 3.0 JSON (code:404, data:[]) with 0 upstream hits.
	for _, legacyPath := range []string{
		"/api/sv.php",
		"/api/svproxyurl.php",
		"/proxy",
		"/api/douyin/douyin.php",
		"/api/doubao/api.php",
		"/api/wyy.py",
		"/Song_V1",
	} {
		req := httptest.NewRequest(http.MethodGet, legacyPath+"?url="+escaped, nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("GET %s returned HTTP %d, want 404 (body=%s)", legacyPath, rec.Code, rec.Body.String())
		}
		var env wireEnvelope
		if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
			t.Fatalf("GET %s invalid JSON: %v (body=%s)", legacyPath, err, rec.Body.String())
		}
		if env.Code != contract.CodeNotFound || strings.TrimSpace(string(env.Data)) != "[]" {
			t.Fatalf("GET %s expected code=404 data=[], got code=%d data=%s", legacyPath, env.Code, string(env.Data))
		}
	}

	if got := upstreamHits.Load(); got != 0 {
		t.Fatalf("expected 0 upstream hits across all 13 single-platform & removed legacy routes, got %d", got)
	}
}

func TestSecurityE2E_CredentialIsolationKuaishouAndXiaohongshu(t *testing.T) {
	const (
		ksSecret  = "kpf=PC_WEB; userId=ks_e2e_secret_99"
		xhsSecret = "a1=xhs_e2e_secret; web_session=xhs_sess_99"
		xhsNoteID = "66112233445566778899aabb"
	)
	t.Setenv("KUAISHOU_COOKIE", ksSecret)
	t.Setenv("XIAOHONGSHU_COOKIE", xhsSecret)

	var (
		ksShortSawNoCookie      atomic.Bool
		ksChenzhongNormalized   atomic.Bool
		ksMainSawCreds          atomic.Bool
		xhsComNormalizedNoCreds atomic.Bool
		xhsCnNoCreds            atomic.Bool
		xhsWwwCnNoCreds         atomic.Bool
		rednoteSawNoXhsCreds    atomic.Int32
		xhsMainHitsWithCreds    atomic.Int32
	)

	ksHTML := func(id string) string {
		return `<script>window.INIT_STATE = {"tusjoh_0":{"photo":{"photoId":"` + id + `","caption":"快手凭据隔离E2E","userName":"快手作者","mainMvUrls":[{"url":"https://txmov2.a.kwimgs.com/upic/` + id + `.mp4"}]}}};</script>`
	}
	xhsHTML := `<script>window.__INITIAL_STATE__ = {"note":{"noteDetailMap":{"` + xhsNoteID + `":{"note":{"noteId":"` + xhsNoteID + `","type":"video","title":"小红书凭据隔离E2E","user":{"userId":"u1","nickname":"小红书博主"},"video":{"media":{"video":{"duration":12},"stream":{"h264":[{"masterUrl":"https://sns-video-bd.xhscdn.com/e2e_xhs.mp4","qualityType":"1080P","width":1080,"height":1920}]}}}}}}}}</script>`

	h := newFullStackSecurityServer(t, func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		cookie := r.Header.Get("Cookie")

		switch {
		// Kuaishou short link -> rotating subdomain
		case origHost == "v.kuaishou.com" && r.URL.Path == "/ks_short":
			if cookie != "" {
				t.Errorf("v.kuaishou.com leaked Cookie: %q", cookie)
			} else {
				ksShortSawNoCookie.Store(true)
			}
			http.SetCookie(w, &http.Cookie{Name: "did", Value: "anon_did_ks_e2e", Path: "/"})
			http.Redirect(w, r, "https://abc.m.chenzhongtech.com/fw/photo/3xe2e001", http.StatusFound)

		case origHost == "v.m.chenzhongtech.com" && r.URL.Path == "/fw/photo/3xe2e001":
			ksChenzhongNormalized.Store(true)
			if strings.Contains(cookie, "ks_e2e_secret_99") || strings.Contains(cookie, "kpf=PC_WEB") {
				t.Errorf("v.m.chenzhongtech.com leaked KUAISHOU_COOKIE: %q", cookie)
			}
			if !strings.Contains(cookie, "did=anon_did_ks_e2e") {
				t.Errorf("v.m.chenzhongtech.com missing anonymous session cookie did, got %q", cookie)
			}
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte(ksHTML("3xe2e001")))

		case origHost == "www.kuaishou.com" && r.URL.Path == "/short-video/3xe2e002":
			if strings.Contains(cookie, "userId=ks_e2e_secret_99") && strings.Contains(cookie, "kpf=PC_WEB") {
				ksMainSawCreds.Store(true)
			} else {
				t.Errorf("www.kuaishou.com missing KUAISHOU_COOKIE, got %q", cookie)
			}
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte(ksHTML("3xe2e002")))

		// Xiaohongshu xhs.com (normalized to xhslink.com) & xhslink.cn -> www.xiaohongshu.com
		case origHost == "xhslink.com" && r.URL.Path == "/a/xhs_short1":
			if cookie != "" {
				t.Errorf("xhslink.com leaked XIAOHONGSHU_COOKIE: %q", cookie)
			} else {
				xhsComNormalizedNoCreds.Store(true)
			}
			http.Redirect(w, r, "https://www.xiaohongshu.com/explore/"+xhsNoteID+"?xsec_token=e2e_tok", http.StatusFound)

		case origHost == "xhslink.cn" && r.URL.Path == "/a/xhs_short2":
			if cookie != "" {
				t.Errorf("xhslink.cn leaked XIAOHONGSHU_COOKIE: %q", cookie)
			} else {
				xhsCnNoCreds.Store(true)
			}
			http.Redirect(w, r, "https://www.xiaohongshu.com/explore/"+xhsNoteID+"?xsec_token=e2e_tok", http.StatusFound)

		case origHost == "www.xhslink.cn" && r.URL.Path == "/a/xhs_short3":
			if cookie != "" {
				t.Errorf("www.xhslink.cn leaked XIAOHONGSHU_COOKIE: %q", cookie)
			} else {
				xhsWwwCnNoCreds.Store(true)
			}
			http.Redirect(w, r, "https://www.rednote.com/explore/"+xhsNoteID+"?xsec_token=e2e_tok", http.StatusFound)

		case origHost == "www.rednote.com" && r.URL.Path == "/explore/"+xhsNoteID:
			if strings.Contains(cookie, "xhs_e2e_secret") || strings.Contains(cookie, "xhs_sess_99") {
				t.Errorf("www.rednote.com leaked cross-TLD XIAOHONGSHU_COOKIE: %q", cookie)
			} else {
				rednoteSawNoXhsCreds.Add(1)
			}
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte(xhsHTML))

		case origHost == "www.xiaohongshu.com" && r.URL.Path == "/explore/"+xhsNoteID:
			if strings.Contains(cookie, "a1=xhs_e2e_secret") && strings.Contains(cookie, "web_session=xhs_sess_99") {
				xhsMainHitsWithCreds.Add(1)
			} else {
				t.Errorf("www.xiaohongshu.com missing XIAOHONGSHU_COOKIE, got %q", cookie)
			}
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte(xhsHTML))

		default:
			t.Errorf("unexpected upstream request: %s %s%s", r.Method, origHost, r.URL.RequestURI())
			w.WriteHeader(http.StatusNotFound)
		}
	})

	// 1. Kuaishou short -> rotating chenzhongtech (no KUAISHOU_COOKIE leaked, normalized to v.m.chenzhongtech.com)
	ksRes1 := doJSONRequest(t, h, http.MethodGet, "/api/v1/parse/kuaishou?url="+url.QueryEscape("https://v.kuaishou.com/ks_short"), nil)
	if ksRes1.Code != contract.CodeOK || !strings.Contains(string(ksRes1.Data), "https://txmov2.a.kwimgs.com/upic/3xe2e001.mp4") {
		t.Fatalf("kuaishou short link E2E failed: code=%d data=%s", ksRes1.Code, string(ksRes1.Data))
	}
	if !ksShortSawNoCookie.Load() || !ksChenzhongNormalized.Load() {
		t.Fatalf("expected short-no-cookie=%v and normalized-chenzhong=%v", ksShortSawNoCookie.Load(), ksChenzhongNormalized.Load())
	}

	// 2. Kuaishou main domain receives KUAISHOU_COOKIE properly
	ksRes2 := doJSONRequest(t, h, http.MethodGet, "/api/v1/parse/kuaishou?url="+url.QueryEscape("https://www.kuaishou.com/short-video/3xe2e002"), nil)
	if ksRes2.Code != contract.CodeOK || !ksMainSawCreds.Load() {
		t.Fatalf("kuaishou main domain E2E failed: code=%d sawCreds=%v data=%s", ksRes2.Code, ksMainSawCreds.Load(), string(ksRes2.Data))
	}

	// 3. Xiaohongshu xhs.com -> normalized to xhslink.com (zero cookie) -> www.xiaohongshu.com (carries XIAOHONGSHU_COOKIE)
	xhsRes1 := doJSONRequest(t, h, http.MethodGet, "/api/v1/parse/xiaohongshu?url="+url.QueryEscape("https://xhs.com/a/xhs_short1"), nil)
	if xhsRes1.Code != contract.CodeOK || !strings.Contains(string(xhsRes1.Data), "https://sns-video-bd.xhscdn.com/e2e_xhs.mp4") {
		t.Fatalf("xiaohongshu xhs.com E2E failed: code=%d data=%s", xhsRes1.Code, string(xhsRes1.Data))
	}

	// 4. Xiaohongshu xhslink.cn -> zero cookie -> www.xiaohongshu.com (carries XIAOHONGSHU_COOKIE)
	xhsRes2 := doJSONRequest(t, h, http.MethodGet, "/api/v1/parse/xiaohongshu?url="+url.QueryEscape("https://xhslink.cn/a/xhs_short2"), nil)
	if xhsRes2.Code != contract.CodeOK {
		t.Fatalf("xiaohongshu xhslink.cn E2E failed: code=%d data=%s", xhsRes2.Code, string(xhsRes2.Data))
	}

	// 5. www.xhslink.cn -> zero cookie -> www.rednote.com (MUST NOT leak XIAOHONGSHU_COOKIE across TLDs!)
	xhsRes3 := doJSONRequest(t, h, http.MethodGet, "/api/v1/parse?url="+url.QueryEscape("https://www.xhslink.cn/a/xhs_short3"), nil)
	if xhsRes3.Code != contract.CodeOK {
		t.Fatalf("www.xhslink.cn -> www.rednote.com E2E failed: code=%d msg=%q data=%s", xhsRes3.Code, xhsRes3.Msg, string(xhsRes3.Data))
	}

	// 6. Bare scheme-less www.rednote.com link via /api/v1/parse/rednote alias -> zero XIAOHONGSHU_COOKIE leak
	xhsRes4 := doJSONRequest(t, h, http.MethodPost, "/api/v1/parse/rednote", []byte(`{"url":"快看 www.rednote.com/explore/`+xhsNoteID+`?xsec_token=e2e_tok"}`))
	if xhsRes4.Code != contract.CodeOK {
		t.Fatalf("bare www.rednote.com via /api/v1/parse/rednote failed: code=%d msg=%q data=%s", xhsRes4.Code, xhsRes4.Msg, string(xhsRes4.Data))
	}

	if !xhsComNormalizedNoCreds.Load() || !xhsCnNoCreds.Load() || !xhsWwwCnNoCreds.Load() || xhsMainHitsWithCreds.Load() != 2 || rednoteSawNoXhsCreds.Load() != 2 {
		t.Fatalf("xiaohongshu credential isolation mismatch: xhsCom=%v xhsCn=%v xhsWwwCn=%v mainHits=%d rednoteNoLeakHits=%d",
			xhsComNormalizedNoCreds.Load(), xhsCnNoCreds.Load(), xhsWwwCnNoCreds.Load(), xhsMainHitsWithCreds.Load(), rednoteSawNoXhsCreds.Load())
	}
}

func TestSecurityE2E_BatchEndpointGuardrailsZeroUpstreamOnHostileAndExtractOnly(t *testing.T) {
	var upstreamHits atomic.Int32
	h := newFullStackSecurityServer(t, func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		t.Errorf("unexpected upstream request: %s %s%s", r.Method, r.Header.Get(httpxtest.HeaderOriginalHost), r.URL.RequestURI())
		w.WriteHeader(http.StatusInternalServerError)
	})

	// 1. Hostile / spoofed bare / media CDN inputs in POST /api/v1/parse/batch text -> 400 + data:[] + 0 upstream hits
	for _, badBody := range []string{
		`{"text":"https://evil.com/1 https://fake-rednote.org/explore/66112233445566778899aabb"}`,
		`{"text":"evil-xhslink.cn/o/abc sub.xhslink.cn/a/123 https://sns-img-bd.xhscdn.com/notes_pre_post/key"}`,
		`{"extract_only":true,"text":"https://evil.com/1 evil-xhslink.cn/o/abc"}`,
	} {
		assertFail400(t, "POST /api/v1/parse/batch "+badBody,
			doJSONRequest(t, h, http.MethodPost, "/api/v1/parse/batch", []byte(badBody)))
	}

	// 2. extract_only: true on real platform links -> 200 OK + 0 upstream hits
	extEnv := doJSONRequest(t, h, http.MethodPost, "/api/v1/parse/batch",
		[]byte(`{"extract_only":true,"text":"xhslink.cn/o/abc1 和 www.rednote.com/explore/66112233445566778899aabb 和 https://b23.tv/BV1mqyAzSEcp"}`))
	if extEnv.Code != contract.CodeOK || !strings.Contains(string(extEnv.Data), `"count":3`) {
		t.Fatalf("batch extract_only failed: code=%d data=%s", extEnv.Code, string(extEnv.Data))
	}

	// 3. Full-stack offline initial_state JSON object POST to /api/v1/parse/xiaohongshu -> 200 OK + 0 upstream hits!
	const offlineNoteID = "66112233445566778899aabb"
	offlinePayload := `{
		"url": "https://www.xiaohongshu.com/explore/` + offlineNoteID + `?xsec_token=offline_tok",
		"initial_state": {
			"note": {
				"noteId": "` + offlineNoteID + `",
				"type": "normal",
				"title": "全栈WebView离线State直解",
				"user": {"userId": "5f0011223344556677889900", "nickname": "测试作者"},
				"imageList": [{"fileId": "c/notes_pre_post/1040g00831offline_key", "width": 1080, "height": 1440}]
			},
			"url": "https://www.xiaohongshu.com/explore/` + offlineNoteID + `?xsec_token=offline_tok"
		}
	}`
	offlineEnv := doJSONRequest(t, h, http.MethodPost, "/api/v1/parse/xiaohongshu", []byte(offlinePayload))
	if offlineEnv.Code != contract.CodeOK || !strings.Contains(string(offlineEnv.Data), "全栈WebView离线State直解") {
		t.Fatalf("full-stack offline initial_state POST failed: code=%d msg=%q data=%s", offlineEnv.Code, offlineEnv.Msg, string(offlineEnv.Data))
	}

	if got := upstreamHits.Load(); got != 0 {
		t.Fatalf("expected 0 upstream hits across hostile, extract_only, and offline initial_state E2E tests, got %d", got)
	}
}

func TestSecurityE2E_BilibiliPipigxNeteaseAndPlatformsMetadata(t *testing.T) {
	var (
		evilHits       atomic.Int32
		biliOpusHits   atomic.Int32
		music163Hits   atomic.Int32
		pipigxPostHits atomic.Int32
		sawNeteaseAPI  atomic.Int32
	)

	h := newFullStackSecurityServer(t, func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		switch {
		// Bilibili valid short links (GET only)
		case origHost == "bili2233.cn" && r.URL.Path == "/e2e1":
			if r.Method != http.MethodGet {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			http.Redirect(w, r, "https://www.bilibili.com/video/BV1mqyAzSEcp", http.StatusFound)
		case origHost == "b23.tv" && r.URL.Path == "/e2e2":
			http.Redirect(w, r, "https://www.bilibili.com/video/BV1mqyAzSEcp", http.StatusFound)
		case origHost == "bili.im" && r.URL.Path == "/e2e3":
			http.Redirect(w, r, "https://www.bilibili.com/video/BV1mqyAzSEcp", http.StatusFound)

		// Bilibili malicious short-link redirects
		case origHost == "b23.tv" && r.URL.Path == "/toEvil":
			http.Redirect(w, r, "https://evil.com/steal", http.StatusFound)
		case origHost == "b23.tv" && r.URL.Path == "/multiLoc":
			w.Header().Add("Location", "https://www.bilibili.com/video/BV1mqyAzSEcp")
			w.Header().Add("Location", "https://www.bilibili.com/video/BV1xx411c7mD")
			w.WriteHeader(http.StatusFound)
		case origHost == "b23.tv" && r.URL.Path == "/loopA":
			http.Redirect(w, r, "https://b23.tv/loopB", http.StatusFound)
		case origHost == "b23.tv" && r.URL.Path == "/loopB":
			http.Redirect(w, r, "https://b23.tv/loopA", http.StatusFound)
		case origHost == "www.bilibili.com" && strings.HasPrefix(r.URL.Path, "/opus/"):
			biliOpusHits.Add(1)
			w.WriteHeader(http.StatusInternalServerError)

		// Bilibili API
		case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/view":
			writeBiliMockView(w, r.URL.Query().Get("bvid"))
		case origHost == "api.bilibili.com" && r.URL.Path == "/x/player/playurl":
			writeBiliMockPlayURL(w)

		// Pipigx API
		case origHost == "h5.pipigx.com" && r.URL.Path == "/ppapi/share/fetch_content":
			pipigxPostHits.Add(1)
			var body struct {
				PID int64 `json:"pid"`
				Mid int64 `json:"mid"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			if body.PID != 111111 || body.Mid != 222222 {
				t.Errorf("unexpected pipigx payload: pid=%d mid=%d", body.PID, body.Mid)
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"ret": 1,
				"data": {
					"post": {
						"pid": 111111,
						"mid": 222222,
						"content": "皮皮搞笑E2E视频",
						"ct": 1735660800,
						"user": {"id": 222222, "name": "搞笑达人"},
						"imgs": [{"id": 9901, "w": 720, "h": 1280}],
						"videos": {"9901": {"url": "https://file.ippzone.com/zyvd/e2e_111111.mp4", "thumb": 9901, "dur": 12.5}}
					}
				}
			}`))

		// NetEase direct web host must NEVER be hit when URL already carries #/song?id=123456
		case origHost == "music.163.com":
			music163Hits.Add(1)
			w.WriteHeader(http.StatusInternalServerError)

		// NetEase API endpoints
		case origHost == "interface3.music.163.com" && r.URL.Path == "/eapi/song/enhance/player/url/v1":
			sawNeteaseAPI.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"code":200,"data":[{"id":123456,"url":"https://m801.music.126.net/e2e_123456.flac","br":999000,"size":10485760,"type":"flac","encodeType":"flac","level":"exhigh","time":200000}]}`))
		case origHost == "interface3.music.163.com" && r.URL.Path == "/api/v3/song/detail":
			sawNeteaseAPI.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"code":200,"songs":[{"id":123456,"name":"网易云Fragment保留E2E","dt":200000,"publishTime":1735660800000,"ar":[{"id":1,"name":"测试歌手"}],"al":{"id":2,"name":"测试专辑","picUrl":"https://p2.music.126.net/e2e_cover.jpg"}}]}`))
		case origHost == "interface3.music.163.com" && r.URL.Path == "/api/song/lyric":
			sawNeteaseAPI.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"code":200,"lrc":{"lyric":"[00:00.00] E2E歌词"}}`))

		case origHost == "evil.com":
			evilHits.Add(1)
			w.WriteHeader(http.StatusInternalServerError)

		default:
			t.Errorf("unexpected upstream request: %s %s%s", r.Method, origHost, r.URL.RequestURI())
			w.WriteHeader(http.StatusNotFound)
		}
	})

	// 1. Bilibili valid short links (bili2233.cn / b23.tv / bili.im)
	for _, shortURL := range []string{
		"https://bili2233.cn/e2e1",
		"https://b23.tv/e2e2",
		"https://bili.im/e2e3",
	} {
		env := doJSONRequest(t, h, http.MethodGet, "/api/v1/parse/bilibili?url="+url.QueryEscape(shortURL), nil)
		if env.Code != contract.CodeOK || !strings.Contains(string(env.Data), `"bvid":"BV1mqyAzSEcp"`) {
			t.Fatalf("bilibili short link %q failed: code=%d data=%s", shortURL, env.Code, string(env.Data))
		}
	}

	// 2. Bilibili short-link guardrails & unsupported /opus/ zero-network rejection
	for _, bad := range []struct {
		name string
		u    string
	}{
		{"external redirect", "https://b23.tv/toEvil"},
		{"multiple Location headers", "https://b23.tv/multiLoc"},
		{"redirect loop", "https://b23.tv/loopA"},
		{"unsupported opus path", "https://www.bilibili.com/opus/123456"},
	} {
		assertFail400(t, "bilibili "+bad.name,
			doJSONRequest(t, h, http.MethodGet, "/api/v1/parse/bilibili?url="+url.QueryEscape(bad.u), nil))
	}
	if evilHits.Load() != 0 || biliOpusHits.Load() != 0 {
		t.Fatalf("expected 0 evil/opus hits, got evil=%d opus=%d", evilHits.Load(), biliOpusHits.Load())
	}

	// 3. Pipigx unencoded valid URL succeeds; evil URL with outer pid/mid fails with 400 and 0 upstream calls
	ppgxOK := doJSONRequest(t, h, http.MethodGet,
		"/api/v1/parse/pipigx?url=https://h5.ippzone.com/pp/post/123?pid=111111&mid=222222", nil)
	if ppgxOK.Code != contract.CodeOK || pipigxPostHits.Load() != 1 || !strings.Contains(string(ppgxOK.Data), "https://file.ippzone.com/zyvd/e2e_111111.mp4") {
		t.Fatalf("pipigx unencoded URL failed: code=%d hits=%d data=%s", ppgxOK.Code, pipigxPostHits.Load(), string(ppgxOK.Data))
	}

	ppgxBad := doJSONRequest(t, h, http.MethodGet,
		"/api/v1/parse/pipigx?url=https://evil.com/?foo=1&pid=111111&mid=222222", nil)
	assertFail400(t, "pipigx evil URL with outer pid/mid", ppgxBad)
	if evilHits.Load() != 0 || pipigxPostHits.Load() != 1 {
		t.Fatalf("expected 0 additional upstream hits for evil pipigx URL, got evil=%d pipigxHits=%d", evilHits.Load(), pipigxPostHits.Load())
	}

	// 4. NetEase POST JSON with #/song?id=123456 preserves fragment and performs 0 short-link requests
	neBody := []byte(`{"url":"https://music.163.com/#/song?id=123456"}`)
	for _, endpoint := range []string{"/api/v1/parse/netease", "/api/v1/parse"} {
		neEnv := doJSONRequest(t, h, http.MethodPost, endpoint, neBody)
		if neEnv.Code != contract.CodeOK || !strings.Contains(string(neEnv.Data), `"song_id":"123456"`) || !strings.Contains(string(neEnv.Data), "https://m801.music.126.net/e2e_123456.flac") {
			t.Fatalf("netease fragment POST %s failed: code=%d data=%s", endpoint, neEnv.Code, string(neEnv.Data))
		}
	}
	if music163Hits.Load() != 0 {
		t.Fatalf("expected 0 short-link requests to music.163.com for direct #/song URL, got %d", music163Hits.Load())
	}
	if sawNeteaseAPI.Load() != 6 {
		t.Fatalf("expected 6 NetEase API calls across 2 requests (player/detail/lyric), got %d", sawNeteaseAPI.Load())
	}

	// 5. /api/v1/platforms metadata audit: all 14 platforms present, every domain contains '.', zero media CDNs
	platEnv := doJSONRequest(t, h, http.MethodGet, "/api/v1/platforms", nil)
	if platEnv.Code != contract.CodeOK {
		t.Fatalf("/api/v1/platforms failed: code=%d", platEnv.Code)
	}
	var platData struct {
		Count     int `json:"count"`
		Platforms []struct {
			Name    string   `json:"name"`
			Domains []string `json:"domains"`
		} `json:"platforms"`
	}
	if err := json.Unmarshal(platEnv.Data, &platData); err != nil {
		t.Fatalf("unmarshal /api/v1/platforms data: %v", err)
	}
	if platData.Count != 14 || len(platData.Platforms) != 14 {
		t.Fatalf("expected 14 platforms, got count=%d len=%d", platData.Count, len(platData.Platforms))
	}
	for _, p := range platData.Platforms {
		if len(p.Domains) == 0 {
			t.Errorf("platform %q has empty domains list", p.Name)
		}
		for _, dom := range p.Domains {
			if !strings.Contains(dom, ".") {
				t.Errorf("platform %q exposes bare keyword domain %q", p.Name, dom)
			}
			lower := strings.ToLower(dom)
			if strings.Contains(lower, "weibocdn.com") || strings.Contains(lower, "toutiaocdn.com") || strings.Contains(lower, "twimg.com") {
				t.Errorf("platform %q exposes media CDN %q", p.Name, dom)
			}
		}
	}
}

type countingQRAuthParser struct {
	mockPlatform
	createCalls atomic.Int32
	logoutCalls atomic.Int32
}

func (c *countingQRAuthParser) CreateAuthQRCode(_ context.Context, _ string) (any, error) {
	c.createCalls.Add(1)
	return map[string]any{"session_id": "dy_qr_sec_test", "status": "waiting"}, nil
}

func (c *countingQRAuthParser) GetAuthQRCodeStatus(_ context.Context, sessionID string) (any, error) {
	return map[string]any{"session_id": sessionID, "status": "waiting"}, nil
}

func (c *countingQRAuthParser) GetAuthQRCodeImage(_ string) ([]byte, error) {
	return []byte("\x89PNG\r\n\x1a\nmock"), nil
}

func (c *countingQRAuthParser) GetAuthSession() any {
	return map[string]any{"logged_in": false}
}

func (c *countingQRAuthParser) LogoutAuthSession() error {
	c.logoutCalls.Add(1)
	return nil
}

func TestSecurityE2E_AuthCrossSiteBlockingCORSRestrictionAndQRCreateRateLimit(t *testing.T) {
	reg := registry.New()
	dyAuth := &countingQRAuthParser{mockPlatform: mockPlatform{name: "douyin"}}
	reg.MustRegister(dyAuth)

	// 1. No API_KEY configured + production rate limit enabled:
	//    - No wildcard Access-Control-Allow-Origin: * on /api/v1/auth/*
	//    - Sec-Fetch-Site: cross-site rejected with HTTP 403 + code:401 + 0 provider calls
	//    - Dedicated per-IP rate limiter on /qrcode/create trips after burst=3 without blocking /session
	srvNoKey, err := New(Dependencies{
		Config: Config{
			APIKey:         "",
			RateLimitRPS:   30,
			RateLimitBurst: 60,
		},
		Registry: reg,
		Logger:   newSilentLogger(),
	})
	if err != nil {
		t.Fatalf("server.New failed: %v", err)
	}
	h := srvNoKey.Handler()

	// Normal local curl & same-origin / none / same-site requests succeed without wildcard CORS.
	for _, sfs := range []string{"", "none", "same-origin", "same-site"} {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/auth/douyin/session", nil)
		req.RemoteAddr = "127.0.0.1:40001"
		if sfs != "" {
			req.Header.Set("Sec-Fetch-Site", sfs)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"code":200`) {
			t.Fatalf("session with Sec-Fetch-Site=%q failed: HTTP %d body=%s", sfs, rec.Code, rec.Body.String())
		}
		if gotACAO := rec.Header().Get("Access-Control-Allow-Origin"); gotACAO != "" {
			t.Fatalf("expected no Access-Control-Allow-Origin header on /api/v1/auth/* without API_KEY, got %q", gotACAO)
		}
		if !strings.Contains(rec.Header().Get("Cache-Control"), "no-store") {
			t.Fatalf("expected Cache-Control: no-store on /api/v1/auth/*, got %q", rec.Header().Get("Cache-Control"))
		}
	}

	// OPTIONS preflight on /api/v1/auth/* without API_KEY must NOT emit Access-Control-Allow-Origin: *.
	optReq := httptest.NewRequest(http.MethodOptions, "/api/v1/auth/douyin/qrcode/create", nil)
	optRec := httptest.NewRecorder()
	h.ServeHTTP(optRec, optReq)
	if optRec.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("OPTIONS /api/v1/auth/* without API_KEY emitted ACAO=%q", optRec.Header().Get("Access-Control-Allow-Origin"))
	}

	// Cross-site requests (e.g. malicious website <img src=".../qrcode/create"> or fetch) MUST be blocked with 403 and 0 provider calls.
	for _, tc := range []struct {
		method string
		path   string
		sfs    string
	}{
		{http.MethodGet, "/api/v1/auth/douyin/qrcode/create", "cross-site"},
		{http.MethodPost, "/api/v1/auth/douyin/qrcode/create", "Cross-Site"},
		{http.MethodGet, "/api/v1/auth/douyin/session", "cross-site"},
		{http.MethodPost, "/api/v1/auth/douyin/logout", "CROSS-SITE"},
	} {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		req.RemoteAddr = "127.0.0.1:40002"
		req.Header.Set("Sec-Fetch-Site", tc.sfs)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s %s with Sec-Fetch-Site=%q: expected HTTP 403, got %d (body=%s)", tc.method, tc.path, tc.sfs, rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), `"code":401`) || !strings.Contains(rec.Body.String(), `"data":[]`) {
			t.Fatalf("%s %s cross-site body mismatch: %s", tc.method, tc.path, rec.Body.String())
		}
		if gotACAO := rec.Header().Get("Access-Control-Allow-Origin"); gotACAO != "" {
			t.Fatalf("cross-site rejection must not emit ACAO, got %q", gotACAO)
		}
	}
	if dyAuth.createCalls.Load() != 0 || dyAuth.logoutCalls.Load() != 0 {
		t.Fatalf("cross-site requests must never reach auth provider: create=%d logout=%d", dyAuth.createCalls.Load(), dyAuth.logoutCalls.Load())
	}

	// Cross-port local Origin (e.g. http://127.0.0.1:3000 -> 127.0.0.1:8080 where browsers send Sec-Fetch-Site: same-site)
	// and opaque Origin: null MUST also be blocked with HTTP 403 + code:401 + 0 provider calls!
	for _, tc := range []struct {
		name   string
		method string
		path   string
		origin string
		sfs    string
	}{
		{"cross-port POST logout", http.MethodPost, "/api/v1/auth/douyin/logout", "http://127.0.0.1:3000", "same-site"},
		{"cross-port DELETE logout", http.MethodDelete, "/api/v1/auth/douyin/logout", "http://127.0.0.1:3000", "same-site"},
		{"null Origin POST qrcode/create", http.MethodPost, "/api/v1/auth/douyin/qrcode/create", "null", "same-origin"},
		{"evil Origin POST qrcode/create", http.MethodPost, "/api/v1/auth/douyin/qrcode/create", "https://evil.example", ""},
		{"cross-port GET qrcode/create", http.MethodGet, "/api/v1/auth/douyin/qrcode/create", "http://127.0.0.1:3000", "same-site"},
	} {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		req.Host = "127.0.0.1:8080"
		req.RemoteAddr = "127.0.0.1:40003"
		req.Header.Set("Origin", tc.origin)
		if tc.sfs != "" {
			req.Header.Set("Sec-Fetch-Site", tc.sfs)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s: expected HTTP 403, got %d (body=%s)", tc.name, rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), `"code":401`) || !strings.Contains(rec.Body.String(), `"data":[]`) {
			t.Fatalf("%s: expected code:401 + data:[], got %s", tc.name, rec.Body.String())
		}
	}
	if dyAuth.createCalls.Load() != 0 || dyAuth.logoutCalls.Load() != 0 {
		t.Fatalf("cross-origin/null-origin requests must never reach auth provider: create=%d logout=%d", dyAuth.createCalls.Load(), dyAuth.logoutCalls.Load())
	}

	// Same-origin POST /logout with matching Origin succeeds cleanly.
	sameOriginLogout := httptest.NewRequest(http.MethodPost, "/api/v1/auth/douyin/logout", nil)
	sameOriginLogout.Host = "127.0.0.1:8080"
	sameOriginLogout.RemoteAddr = "127.0.0.1:40004"
	sameOriginLogout.Header.Set("Origin", "http://127.0.0.1:8080")
	sameOriginLogout.Header.Set("Sec-Fetch-Site", "same-origin")
	sameOriginLogoutRec := httptest.NewRecorder()
	h.ServeHTTP(sameOriginLogoutRec, sameOriginLogout)
	if sameOriginLogoutRec.Code != http.StatusOK || dyAuth.logoutCalls.Load() != 1 {
		t.Fatalf("same-origin logout expected 200, got %d body=%s", sameOriginLogoutRec.Code, sameOriginLogoutRec.Body.String())
	}

	// POST /qrcode/image returns HTTP 405 with Allow: GET, HEAD; HEAD /qrcode/image errors return 0-byte body.
	postImgReq := httptest.NewRequest(http.MethodPost, "/api/v1/auth/douyin/qrcode/image?session_id=dy_qr_sec_test", nil)
	postImgRec := httptest.NewRecorder()
	h.ServeHTTP(postImgRec, postImgReq)
	if postImgRec.Code != http.StatusMethodNotAllowed || postImgRec.Header().Get("Allow") != "GET, HEAD" {
		t.Fatalf("POST /qrcode/image expected 405 + Allow: GET, HEAD, got %d Allow=%q", postImgRec.Code, postImgRec.Header().Get("Allow"))
	}

	headImgErrReq := httptest.NewRequest(http.MethodHead, "/api/v1/auth/douyin/qrcode/image", nil)
	headImgErrRec := httptest.NewRecorder()
	h.ServeHTTP(headImgErrRec, headImgErrReq)
	if headImgErrRec.Code != http.StatusBadRequest || headImgErrRec.Body.Len() != 0 {
		t.Fatalf("HEAD /qrcode/image error expected 400 & 0-byte body, got %d len=%d", headImgErrRec.Code, headImgErrRec.Body.Len())
	}

	// OPTIONS /api/v1/proxy preflight exposes X-Proxy and Range/cache headers matching proxy.go.
	proxyOptReq := httptest.NewRequest(http.MethodOptions, "/api/v1/proxy", nil)
	proxyOptRec := httptest.NewRecorder()
	h.ServeHTTP(proxyOptRec, proxyOptReq)
	if proxyOptRec.Code != http.StatusNoContent {
		t.Fatalf("OPTIONS /api/v1/proxy expected 204, got %d", proxyOptRec.Code)
	}
	exposeHdr := proxyOptRec.Header().Get("Access-Control-Expose-Headers")
	for _, wantExposed := range []string{"Content-Length", "Content-Range", "Accept-Ranges", "ETag", "Last-Modified", "Content-Disposition", "X-Proxy"} {
		if !strings.Contains(exposeHdr, wantExposed) {
			t.Errorf("OPTIONS /api/v1/proxy Access-Control-Expose-Headers = %q, missing %q", exposeHdr, wantExposed)
		}
	}

	// Dedicated per-IP QR-create rate limiter: first 3 succeed (burst=3), 4th returns code:429 without invoking CreateAuthQRCode.
	const ipA = "198.51.100.42:5555"
	for i := 1; i <= 3; i++ {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/douyin/qrcode/create", nil)
		req.RemoteAddr = ipA
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if !strings.Contains(rec.Body.String(), `"code":200`) {
			t.Fatalf("qrcode/create #%d expected 200, got %s", i, rec.Body.String())
		}
	}
	req4 := httptest.NewRequest(http.MethodGet, "/api/v1/auth/douyin/qrcode/create", nil)
	req4.RemoteAddr = ipA
	rec4 := httptest.NewRecorder()
	h.ServeHTTP(rec4, req4)
	if !strings.Contains(rec4.Body.String(), `"code":429`) || !strings.Contains(rec4.Body.String(), `"data":[]`) {
		t.Fatalf("qrcode/create #4 expected code:429 + data:[], got %s", rec4.Body.String())
	}
	if dyAuth.createCalls.Load() != 3 {
		t.Fatalf("rate-limited qrcode/create #4 must not call provider: createCalls=%d", dyAuth.createCalls.Load())
	}

	// Same IP polling /qrcode/status and /session is NOT blocked by the QR-create limiter.
	stReq := httptest.NewRequest(http.MethodGet, "/api/v1/auth/douyin/qrcode/status?session_id=dy_qr_sec_test", nil)
	stReq.RemoteAddr = ipA
	stRec := httptest.NewRecorder()
	h.ServeHTTP(stRec, stReq)
	if !strings.Contains(stRec.Body.String(), `"code":200`) {
		t.Fatalf("qrcode/status on same IP must not be throttled by qrcode/create limiter: %s", stRec.Body.String())
	}

	// Another IP has its own independent QR-create bucket.
	otherIPReq := httptest.NewRequest(http.MethodPost, "/api/v1/auth/douyin/qrcode/create", nil)
	otherIPReq.RemoteAddr = "198.51.100.99:5555"
	otherIPRec := httptest.NewRecorder()
	h.ServeHTTP(otherIPRec, otherIPReq)
	if !strings.Contains(otherIPRec.Body.String(), `"code":200`) || dyAuth.createCalls.Load() != 4 {
		t.Fatalf("independent IP should succeed: body=%s calls=%d", otherIPRec.Body.String(), dyAuth.createCalls.Load())
	}

	// 2. With API_KEY configured: wildcard CORS is allowed for authenticated cross-origin callers,
	//    while unauthenticated cross-site requests are still blocked with code:401.
	srvWithKey, err := New(Dependencies{
		Config: Config{
			APIKey:       "auth-sec-key",
			RateLimitRPS: 0,
		},
		Registry: reg,
		Logger:   newSilentLogger(),
	})
	if err != nil {
		t.Fatalf("server.New with key failed: %v", err)
	}
	hk := srvWithKey.Handler()

	unauthCross := httptest.NewRequest(http.MethodGet, "/api/v1/auth/douyin/qrcode/create", nil)
	unauthCross.Header.Set("Sec-Fetch-Site", "cross-site")
	unauthCrossRec := httptest.NewRecorder()
	hk.ServeHTTP(unauthCrossRec, unauthCross)
	if !strings.Contains(unauthCrossRec.Body.String(), `"code":401`) || dyAuth.createCalls.Load() != 4 {
		t.Fatalf("unauthenticated cross-site request with API_KEY set must fail 401 without calling provider: %s", unauthCrossRec.Body.String())
	}

	authCross := httptest.NewRequest(http.MethodGet, "/api/v1/auth/douyin/session", nil)
	authCross.Header.Set("Sec-Fetch-Site", "cross-site")
	authCross.Header.Set("X-API-Key", "auth-sec-key")
	authCrossRec := httptest.NewRecorder()
	hk.ServeHTTP(authCrossRec, authCross)
	if !strings.Contains(authCrossRec.Body.String(), `"code":200`) || authCrossRec.Header().Get("Access-Control-Allow-Origin") != "*" {
		t.Fatalf("authenticated cross-site call with API_KEY should pass with CORS: acao=%q body=%s",
			authCrossRec.Header().Get("Access-Control-Allow-Origin"), authCrossRec.Body.String())
	}
}

func TestSecurityE2E_BilibiliQRAuthCrossSiteBlockingAndRateLimit(t *testing.T) {
	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		if r.Header.Get(httpxtest.HeaderOriginalHost) == "passport.bilibili.com" && r.URL.Path == "/x/passport-login/web/qrcode/generate" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"url":        "https://passport.bilibili.com/h5-app/passport/login/scan?qrcode_key=sec_bili_key",
					"qrcode_key": "sec_bili_key",
				},
			})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer upstream.Close()

	reg := NewDefaultRegistryWithOptions(httpxtest.NewHostRewriteClient(upstream), RegistryOptions{
		EnableBilibiliQRAuth: true,
		BilibiliSessionDir:   t.TempDir(),
	})
	srv, err := New(Dependencies{
		Config: Config{
			APIKey:         "",
			RateLimitRPS:   30,
			RateLimitBurst: 60,
		},
		Registry: reg,
		Logger:   newSilentLogger(),
	})
	if err != nil {
		t.Fatalf("server.New failed: %v", err)
	}
	defer func() { _ = srv.Close() }()
	h := srv.Handler()

	// Cross-site request to /api/v1/auth/bilibili/qrcode/create is blocked with HTTP 403 and 0 upstream calls.
	crossReq := httptest.NewRequest(http.MethodPost, "/api/v1/auth/bilibili/qrcode/create", nil)
	crossReq.RemoteAddr = "198.51.100.10:1234"
	crossReq.Header.Set("Sec-Fetch-Site", "cross-site")
	crossRec := httptest.NewRecorder()
	h.ServeHTTP(crossRec, crossReq)
	if crossRec.Code != http.StatusForbidden || !strings.Contains(crossRec.Body.String(), `"code":401`) || upstreamHits.Load() != 0 {
		t.Fatalf("expected 403 cross-site block with 0 upstream hits, got status=%d hits=%d body=%s",
			crossRec.Code, upstreamHits.Load(), crossRec.Body.String())
	}

	// Dedicated QR-create per-IP rate limiter trips on the 4th request without hitting passport.bilibili.com.
	const ip = "198.51.100.77:4321"
	for i := 1; i <= 3; i++ {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/bili/qrcode/create", nil)
		req.RemoteAddr = ip
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if !strings.Contains(rec.Body.String(), `"code":200`) {
			t.Fatalf("bilibili qrcode/create #%d expected 200, got %s", i, rec.Body.String())
		}
		if rec.Header().Get("Access-Control-Allow-Origin") != "" {
			t.Fatalf("unexpected wildcard ACAO without API_KEY: %q", rec.Header().Get("Access-Control-Allow-Origin"))
		}
	}
	req4 := httptest.NewRequest(http.MethodPost, "/api/v1/auth/bili/qrcode/create", nil)
	req4.RemoteAddr = ip
	rec4 := httptest.NewRecorder()
	h.ServeHTTP(rec4, req4)
	if !strings.Contains(rec4.Body.String(), `"code":429`) || upstreamHits.Load() != 3 {
		t.Fatalf("expected 4th bilibili qrcode/create rate limited with 3 upstream hits, got hits=%d body=%s",
			upstreamHits.Load(), rec4.Body.String())
	}
}

func TestSecurityE2E_NeteaseQRAuthCrossSiteBlockingAndRateLimit(t *testing.T) {
	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		if r.Header.Get(httpxtest.HeaderOriginalHost) == "interface3.music.163.com" && r.URL.Path == "/eapi/login/qrcode/unikey" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code":   200,
				"unikey": "sec_netease_unikey",
			})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer upstream.Close()

	reg := NewDefaultRegistryWithOptions(httpxtest.NewHostRewriteClient(upstream), RegistryOptions{
		EnableNeteaseQRAuth: true,
		NeteaseSessionDir:   t.TempDir(),
	})
	srv, err := New(Dependencies{
		Config: Config{
			APIKey:         "",
			RateLimitRPS:   30,
			RateLimitBurst: 60,
		},
		Registry: reg,
		Logger:   newSilentLogger(),
	})
	if err != nil {
		t.Fatalf("server.New failed: %v", err)
	}
	defer func() { _ = srv.Close() }()
	h := srv.Handler()

	// Cross-site request to /api/v1/auth/netease/qrcode/create is blocked with HTTP 403 and 0 upstream calls.
	crossReq := httptest.NewRequest(http.MethodPost, "/api/v1/auth/netease/qrcode/create", nil)
	crossReq.RemoteAddr = "198.51.100.11:1234"
	crossReq.Header.Set("Sec-Fetch-Site", "cross-site")
	crossRec := httptest.NewRecorder()
	h.ServeHTTP(crossRec, crossReq)
	if crossRec.Code != http.StatusForbidden || !strings.Contains(crossRec.Body.String(), `"code":401`) || upstreamHits.Load() != 0 {
		t.Fatalf("expected 403 cross-site block with 0 upstream hits, got status=%d hits=%d body=%s",
			crossRec.Code, upstreamHits.Load(), crossRec.Body.String())
	}

	// Dedicated QR-create per-IP rate limiter trips on the 4th request without hitting interface3.music.163.com.
	const ip = "198.51.100.78:4321"
	for i := 1; i <= 3; i++ {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/wyy/qrcode/create", nil)
		req.RemoteAddr = ip
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if !strings.Contains(rec.Body.String(), `"code":200`) {
			t.Fatalf("netease qrcode/create #%d expected 200, got %s", i, rec.Body.String())
		}
		if rec.Header().Get("Access-Control-Allow-Origin") != "" {
			t.Fatalf("unexpected wildcard ACAO without API_KEY: %q", rec.Header().Get("Access-Control-Allow-Origin"))
		}
	}
	req4 := httptest.NewRequest(http.MethodPost, "/api/v1/auth/wyy/qrcode/create", nil)
	req4.RemoteAddr = ip
	rec4 := httptest.NewRecorder()
	h.ServeHTTP(rec4, req4)
	if !strings.Contains(rec4.Body.String(), `"code":429`) || upstreamHits.Load() != 3 {
		t.Fatalf("expected 4th netease qrcode/create rate limited with 3 upstream hits, got hits=%d body=%s",
			upstreamHits.Load(), rec4.Body.String())
	}
}

func TestSecurityE2E_BilibiliDownloadCrossSiteAuthAndPathJail(t *testing.T) {
	const (
		secretSessData = "secret_bili_dl_sess_987654321"
		secretJct      = "secret_bili_jct_csrf_111"
		secretCookie   = "SESSDATA=" + secretSessData + "; bili_jct=" + secretJct
		outsideSecret  = "TOP_SECRET_OUTSIDE_DOWNLOAD_JAIL"
	)

	videoBytes := buildServerTestFMP4(1, 90000, 3, 2048, 0x11)
	audioBytes := buildServerTestFMP4(2, 48000, 3, 1024, 0x22)
	coverBytes := append([]byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00}, bytes.Repeat([]byte{0xAB}, 128)...)

	var cdnLeakedCookie atomic.Bool
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		switch {
		case origHost == "api.bilibili.com" && r.URL.Path == "/bapis/bilibili.api.ticket.v1.Ticket/GenWebTicket":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"code":0,"data":{"ticket":"mock_ticket","created_at":1735660800,"ttl":259200}}`))
		case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/nav":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"code":0,"data":{"isLogin":true,"wbi_img":{"img_url":"https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png","sub_url":"https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png"}}}`))
		case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/view":
			bvid := r.URL.Query().Get("bvid")
			if bvid == "BV1fai000001" {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"code":-404,"message":"啥都木有"}`))
				return
			}
			writeBiliMockView(w, bvid)
		case origHost == "api.bilibili.com" && (r.URL.Path == "/x/player/wbi/playurl" || r.URL.Path == "/x/player/playurl"):
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"quality":    80,
					"format":     "mp4",
					"timelength": 3000,
					"dash": map[string]any{
						"duration": 3,
						"video": []map[string]any{
							{
								"id":       80,
								"baseUrl":  "https://cn-sh-fx-01.bilivideo.com/upgcxcode/sec_video.m4s",
								"codecs":   "avc1.64001f",
								"codecid":  7,
								"width":    1920,
								"height":   1080,
								"mimeType": "video/mp4",
							},
						},
						"audio": []map[string]any{
							{
								"id":       30280,
								"baseUrl":  "https://cn-sh-fx-01.bilivideo.com/upgcxcode/sec_audio.m4s",
								"codecs":   "mp4a.40.2",
								"mimeType": "audio/mp4",
							},
						},
					},
				},
			})
		case origHost == "cn-sh-fx-01.bilivideo.com" && r.URL.Path == "/upgcxcode/sec_video.m4s":
			if r.Header.Get("Cookie") != "" {
				cdnLeakedCookie.Store(true)
			}
			serveTestRangeBytes(w, r, videoBytes, "video/mp4")
		case origHost == "cn-sh-fx-01.bilivideo.com" && r.URL.Path == "/upgcxcode/sec_audio.m4s":
			if r.Header.Get("Cookie") != "" {
				cdnLeakedCookie.Store(true)
			}
			serveTestRangeBytes(w, r, audioBytes, "audio/mp4")
		case origHost == "i0.hdslb.com" && r.URL.Path == "/bfs/archive/e2e.jpg":
			if r.Header.Get("Cookie") != "" {
				cdnLeakedCookie.Store(true)
			}
			w.Header().Set("Content-Type", "image/jpeg")
			_, _ = w.Write(coverBytes)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	parentDir := t.TempDir()
	downloadDir := filepath.Join(parentDir, "jail")
	if err := os.WriteFile(filepath.Join(parentDir, "secret.txt"), []byte(outsideSecret), 0o600); err != nil {
		t.Fatalf("write outside secret: %v", err)
	}

	client := httpxtest.NewHostRewriteClient(upstream)
	reg := NewDefaultRegistry(client)
	biliP, _ := reg.Get("bilibili")
	dm, err := bilibili.NewDownloadManager(biliP.(*bilibili.Parser), bilibili.DownloadConfig{
		DownloadDir:    downloadDir,
		ChunkSizeBytes: 1024,
		DisableFFmpeg:  true,
		RetryBaseDelay: 5 * time.Millisecond,
		Client:         client,
		ProbeClient:    client,
		Logger:         newSilentLogger(),
	})
	if err != nil {
		t.Fatalf("NewDownloadManager failed: %v", err)
	}

	srvNoKey, err := New(Dependencies{
		Config: Config{
			APIKey:       "",
			RateLimitRPS: 0,
		},
		Registry:                reg,
		BilibiliDownloadManager: dm,
		Logger:                  newSilentLogger(),
	})
	if err != nil {
		t.Fatalf("server.New (no key) failed: %v", err)
	}
	defer func() { _ = srvNoKey.Close() }()
	hNoKey := srvNoKey.Handler()

	// 1. Without API_KEY: no wildcard ACAO on GET or OPTIONS for /api/v1/bilibili/downloads*.
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/v1/bilibili/downloads/config"},
		{http.MethodGet, "/api/v1/bilibili/downloads"},
		{http.MethodOptions, "/api/v1/bilibili/downloads"},
	} {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		rec := httptest.NewRecorder()
		hNoKey.ServeHTTP(rec, req)
		if gotACAO := rec.Header().Get("Access-Control-Allow-Origin"); gotACAO != "" {
			t.Fatalf("%s %s without API_KEY emitted ACAO=%q", tc.method, tc.path, gotACAO)
		}
	}

	// 2. Cross-site POST / DELETE mutations are blocked with HTTP 403 + code:401 + data:[].
	for _, tc := range []struct {
		name   string
		method string
		path   string
		body   string
		origin string
		sfs    string
	}{
		{"POST Sec-Fetch-Site cross-site", http.MethodPost, "/api/v1/bilibili/downloads", `{"url":"BV1mqyAzSEcp"}`, "", "cross-site"},
		{"POST evil Origin", http.MethodPost, "/api/v1/bilibili/downloads", `{"url":"BV1mqyAzSEcp"}`, "https://evil.example", ""},
		{"POST null Origin", http.MethodPost, "/api/v1/bilibili/downloads", `{"url":"BV1mqyAzSEcp"}`, "null", ""},
		{"POST pause evil Origin", http.MethodPost, "/api/v1/bilibili/downloads/fake-id/pause", "", "https://evil.example", ""},
		{"POST resume cross-site", http.MethodPost, "/api/v1/bilibili/downloads/fake-id/resume", `{}`, "", "cross-site"},
		{"DELETE evil Origin", http.MethodDelete, "/api/v1/bilibili/downloads/fake-id", "", "https://evil.example", ""},
		{"DELETE cross-site", http.MethodDelete, "/api/v1/bilibili/downloads/fake-id", "", "", "cross-site"},
	} {
		req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		req.Host = "127.0.0.1:8080"
		if tc.body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		if tc.origin != "" {
			req.Header.Set("Origin", tc.origin)
		}
		if tc.sfs != "" {
			req.Header.Set("Sec-Fetch-Site", tc.sfs)
		}
		rec := httptest.NewRecorder()
		hNoKey.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s: expected HTTP 403, got %d (body=%s)", tc.name, rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), `"code":401`) || !strings.Contains(rec.Body.String(), `"data":[]`) {
			t.Fatalf("%s: expected code:401 + data:[], got %s", tc.name, rec.Body.String())
		}
		if rec.Header().Get("Access-Control-Allow-Origin") != "" {
			t.Fatalf("%s: cross-site block must not emit ACAO", tc.name)
		}
	}

	// Verify 0 tasks were created by cross-site attempts.
	if tasks, _ := dm.ListTasks(""); len(tasks) != 0 {
		t.Fatalf("expected 0 tasks after blocked cross-site requests, got %d", len(tasks))
	}

	// 3. Same-origin POST with X-Platform-Cookie succeeds; cookie never leaks to CDN, JSON responses, or disk state.
	createReq := httptest.NewRequest(http.MethodPost, "/api/v1/bilibili/downloads",
		strings.NewReader(`{"url":"https://www.bilibili.com/video/BV1mqyAzSEcp","mode":"video_audio","container":"mp4","extras":{"cover":true}}`))
	createReq.Host = "127.0.0.1:8080"
	createReq.Header.Set("Content-Type", "application/json")
	createReq.Header.Set("Origin", "http://127.0.0.1:8080")
	createReq.Header.Set("Sec-Fetch-Site", "same-origin")
	createReq.Header.Set("X-Platform-Cookie", secretCookie)
	createRec := httptest.NewRecorder()
	hNoKey.ServeHTTP(createRec, createReq)
	if createRec.Code != http.StatusOK || !strings.Contains(createRec.Body.String(), `"code":200`) {
		t.Fatalf("same-origin create failed: HTTP %d body=%s", createRec.Code, createRec.Body.String())
	}
	if strings.Contains(createRec.Body.String(), secretSessData) || strings.Contains(createRec.Body.String(), secretJct) {
		t.Fatalf("create response leaked cookie: %s", createRec.Body.String())
	}

	var createEnv struct {
		Code int `json:"code"`
		Data struct {
			Task struct {
				ID string `json:"id"`
			} `json:"task"`
		} `json:"data"`
	}
	if err := json.Unmarshal(createRec.Body.Bytes(), &createEnv); err != nil || createEnv.Data.Task.ID == "" {
		t.Fatalf("failed to decode created task id: %v body=%s", err, createRec.Body.String())
	}
	taskID := createEnv.Data.Task.ID

	// Wait for completion.
	completedTask := waitForServerDownloadStatus(t, dm, taskID, bilibili.DownloadStatusCompleted, 5*time.Second)
	if !completedTask.FileReady || completedTask.OutputFile == "" {
		t.Fatalf("expected completed task file ready, got %+v", completedTask)
	}
	if cdnLeakedCookie.Load() {
		t.Fatal("cookie leaked to media/cover CDN request")
	}

	// Verify GET list, GET task, and persisted .state/tasks.json never contain cookies or host downloadDir path.
	for _, ep := range []string{"/api/v1/bilibili/downloads", "/api/v1/bilibili/downloads/" + taskID} {
		rec := httptest.NewRecorder()
		hNoKey.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, ep, nil))
		body := rec.Body.String()
		for _, secret := range []string{secretSessData, secretJct, "SESSDATA", downloadDir} {
			if strings.Contains(body, secret) {
				t.Fatalf("GET %s leaked sensitive string %q in body: %s", ep, secret, body)
			}
		}
	}
	stateRaw, err := os.ReadFile(filepath.Join(downloadDir, ".state", "tasks.json"))
	if err != nil {
		t.Fatalf("read persisted tasks.json: %v", err)
	}
	for _, secret := range []string{secretSessData, secretJct, "SESSDATA"} {
		if strings.Contains(string(stateRaw), secret) {
			t.Fatalf(".state/tasks.json persisted sensitive cookie %q", secret)
		}
	}

	// Also verify failing task error never leaks cookie.
	failCreateReq := httptest.NewRequest(http.MethodPost, "/api/v1/bilibili/downloads",
		strings.NewReader(`{"url":"https://www.bilibili.com/video/BV1fai000001","cookie":"`+secretCookie+`"}`))
	failCreateReq.Header.Set("Content-Type", "application/json")
	failCreateRec := httptest.NewRecorder()
	hNoKey.ServeHTTP(failCreateRec, failCreateReq)
	var failCreateEnv struct {
		Code int `json:"code"`
		Data struct {
			Task struct {
				ID string `json:"id"`
			} `json:"task"`
		} `json:"data"`
	}
	if err := json.Unmarshal(failCreateRec.Body.Bytes(), &failCreateEnv); err != nil || failCreateEnv.Code != contract.CodeOK || failCreateEnv.Data.Task.ID == "" {
		t.Fatalf("failed-task create unexpected response: %s", failCreateRec.Body.String())
	}
	failedTask := waitForServerDownloadStatus(t, dm, failCreateEnv.Data.Task.ID, bilibili.DownloadStatusFailed, 5*time.Second)
	if strings.Contains(failedTask.Error, secretSessData) || strings.Contains(failedTask.Error, secretJct) || strings.Contains(failedTask.Error, "SESSDATA") {
		t.Fatalf("failed task error leaked cookie: %q", failedTask.Error)
	}

	// 4. Path traversal & jail escape attempts via ?asset= are blocked cleanly.
	for _, tc := range []struct {
		asset      string
		wantStatus int
		wantCode   int
	}{
		{"../../secret.txt", http.StatusBadRequest, contract.CodeBadRequest},
		{"../secret.txt", http.StatusBadRequest, contract.CodeBadRequest},
		{`..\..\secret.txt`, http.StatusBadRequest, contract.CodeBadRequest},
		{".state/tasks.json", http.StatusBadRequest, contract.CodeBadRequest},
		{".hidden", http.StatusBadRequest, contract.CodeBadRequest},
		{"nonexistent.srt", http.StatusNotFound, contract.CodeNotFound},
	} {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/bilibili/downloads/"+taskID+"/file?asset="+url.QueryEscape(tc.asset), nil)
		rec := httptest.NewRecorder()
		hNoKey.ServeHTTP(rec, req)
		if rec.Code != tc.wantStatus {
			t.Fatalf("asset=%q: HTTP %d, want %d (body=%s)", tc.asset, rec.Code, tc.wantStatus, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), outsideSecret) {
			t.Fatalf("asset=%q leaked outside secret!", tc.asset)
		}
		var env wireEnvelope
		if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil || env.Code != tc.wantCode || strings.TrimSpace(string(env.Data)) != "[]" {
			t.Fatalf("asset=%q: expected code=%d data=[], got body=%s", tc.asset, tc.wantCode, rec.Body.String())
		}
	}

	// 5. With API_KEY configured: unauthenticated requests blocked; ?key= on /file succeeds for browser <a> download.
	srvWithKey, err := New(Dependencies{
		Config: Config{
			APIKey:       "bili-dl-api-key",
			RateLimitRPS: 0,
		},
		Registry:                reg,
		BilibiliDownloadManager: dm,
		Logger:                  newSilentLogger(),
	})
	if err != nil {
		t.Fatalf("server.New (with key) failed: %v", err)
	}
	hWithKey := srvWithKey.Handler()

	// Unauthenticated /config, POST /downloads, and GET /file are rejected with code:401.
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/v1/bilibili/downloads/config"},
		{http.MethodPost, "/api/v1/bilibili/downloads"},
		{http.MethodGet, "/api/v1/bilibili/downloads/" + taskID + "/file"},
		{http.MethodGet, "/api/v1/bilibili/downloads/" + taskID + "/file?key=wrong-key"},
	} {
		rec := httptest.NewRecorder()
		hWithKey.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
		if !strings.Contains(rec.Body.String(), `"code":401`) || !strings.Contains(rec.Body.String(), `"data":[]`) {
			t.Fatalf("unauth %s %s expected code:401 data:[], got HTTP %d body=%s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// Browser <a href="/api/v1/bilibili/downloads/{id}/file?key=..."> succeeds with valid ?key=.
	fileReq := httptest.NewRequest(http.MethodGet, "/api/v1/bilibili/downloads/"+taskID+"/file?key=bili-dl-api-key", nil)
	fileRec := httptest.NewRecorder()
	hWithKey.ServeHTTP(fileRec, fileReq)
	if fileRec.Code != http.StatusOK || fileRec.Body.Len() == 0 {
		t.Fatalf("GET /file?key=... failed: HTTP %d len=%d body=%s", fileRec.Code, fileRec.Body.Len(), fileRec.Body.String())
	}
	if ct := fileRec.Header().Get("Content-Type"); ct != "video/mp4" {
		t.Fatalf("GET /file Content-Type = %q, want video/mp4", ct)
	}
	if xcto := fileRec.Header().Get("X-Content-Type-Options"); xcto != "nosniff" {
		t.Fatalf("GET /file X-Content-Type-Options = %q, want nosniff", xcto)
	}
	if cc := fileRec.Header().Get("Cache-Control"); cc != "private, no-store" {
		t.Fatalf("GET /file Cache-Control = %q, want private, no-store", cc)
	}

	// Authenticated cross-origin DELETE with valid X-API-Key succeeds with CORS header.
	delReq := httptest.NewRequest(http.MethodDelete, "/api/v1/bilibili/downloads/"+taskID+"?delete_files=true", nil)
	delReq.Header.Set("X-API-Key", "bili-dl-api-key")
	delReq.Header.Set("Origin", "https://trusted-client.example")
	delReq.Header.Set("Sec-Fetch-Site", "cross-site")
	delRec := httptest.NewRecorder()
	hWithKey.ServeHTTP(delRec, delReq)
	if delRec.Code != http.StatusOK || !strings.Contains(delRec.Body.String(), `"deleted":true`) || delRec.Header().Get("Access-Control-Allow-Origin") != "*" {
		t.Fatalf("authenticated cross-site DELETE failed: HTTP %d acao=%q body=%s",
			delRec.Code, delRec.Header().Get("Access-Control-Allow-Origin"), delRec.Body.String())
	}
}

func TestSecurityE2E_APIKeyBypassVectorsAndBruteForceThrottle(t *testing.T) {
	var upstreamHits atomic.Int32
	upstreamSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(upstreamSrv.Close)

	reg := NewDefaultRegistry(httpxtest.NewHostRewriteClient(upstreamSrv))
	srv, err := New(Dependencies{
		Config: Config{
			APIKey:         "StrongGateSecret!2026",
			RateLimitRPS:   100,
			RateLimitBurst: 100,
		},
		Registry: reg,
		Logger:   newSilentLogger(),
	})
	if err != nil {
		t.Fatalf("server.New failed: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	h := srv.Handler()

	// 1. Every protected route and path-normalization/traversal bypass attempt MUST fail with 401,
	//    Cache-Control: no-store, strict data:[], and ZERO upstream/handler execution.
	bypassCases := []struct {
		name   string
		method string
		target string
		body   string
	}{
		{"root", http.MethodGet, "/", ""},
		{"platforms", http.MethodGet, "/api/v1/platforms", ""},
		{"parse_get", http.MethodGet, "/api/v1/parse?url=https://www.bilibili.com/video/BV1mqyAzSEcp", ""},
		{"parse_post", http.MethodPost, "/api/v1/parse", `{"url":"https://www.bilibili.com/video/BV1mqyAzSEcp"}`},
		{"parse_platform", http.MethodGet, "/api/v1/parse/bilibili?url=https://www.bilibili.com/video/BV1mqyAzSEcp", ""},
		{"parse_batch", http.MethodPost, "/api/v1/parse/batch", `{"urls":["https://www.bilibili.com/video/BV1mqyAzSEcp"]}`},
		{"proxy_get", http.MethodGet, "/api/v1/proxy?url=https://example.com/a.mp4", ""},
		{"auth_session", http.MethodGet, "/api/v1/auth/bilibili/session", ""},
		{"auth_qr_create", http.MethodPost, "/api/v1/auth/bilibili/qrcode/create", "{}"},
		{"bili_dl_config", http.MethodGet, "/api/v1/bilibili/downloads/config", ""},
		{"bili_dl_list", http.MethodGet, "/api/v1/bilibili/downloads", ""},
		{"traversal_from_ui_raw", http.MethodGet, "/ui/../api/v1/platforms", ""},
		{"traversal_from_ui_encoded", http.MethodGet, "/ui/%2e%2e/api/v1/platforms", ""},
		{"traversal_double_slash_ui", http.MethodGet, "//ui/../api/v1/proxy?url=https://example.com/a.mp4", ""},
		{"traversal_from_openapi", http.MethodGet, "/openapi.yaml/../api/v1/platforms", ""},
		{"traversal_from_api_openapi", http.MethodGet, "/api/v1/openapi.yaml/../platforms", ""},
		{"traversal_from_healthz", http.MethodGet, "/healthz/../api/v1/platforms", ""},
		{"healthz_trailing_slash", http.MethodGet, "/healthz/", ""},
		{"uppercase_healthz", http.MethodGet, "/HEALTHZ", ""},
		{"uppercase_ui", http.MethodGet, "/UI", ""},
		{"wrong_key_header_short", http.MethodGet, "/api/v1/platforms", ""},
		{"wrong_key_prefix", http.MethodGet, "/api/v1/platforms?key=StrongGateSecret", ""},
	}

	for i, tc := range bypassCases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.target, strings.NewReader(tc.body))
			// Distinct client IP per vector so this sub-suite tests auth rejection rather than brute-force throttle.
			req.RemoteAddr = "198.51.100." + strconv.Itoa(i+1) + ":12345"
			if tc.name == "wrong_key_header_short" {
				req.Header.Set("X-API-Key", "x")
			}
			if tc.body != "" {
				req.Header.Set("Content-Type", "application/json")
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)

			var env wireEnvelope
			if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
				t.Fatalf("%s invalid JSON response: %v (HTTP %d body=%s)", tc.name, err, rec.Code, rec.Body.String())
			}
			if env.Code != contract.CodeUnauthorized || strings.TrimSpace(string(env.Data)) != "[]" {
				t.Fatalf("%s expected code=401 data=[], got HTTP %d body=%s", tc.name, rec.Code, rec.Body.String())
			}
			if cc := rec.Header().Get("Cache-Control"); !strings.Contains(cc, "no-store") {
				t.Errorf("%s expected Cache-Control no-store on 401, got %q", tc.name, cc)
			}
		})
	}

	// 2. HEAD probes on protected endpoints without API_KEY must return HTTP 401 with empty body and no-store (never HTTP 200).
	for i, target := range []string{"/", "/api/v1/platforms", "/api/v1/proxy?url=https://example.com/a.mp4", "/api/v1/auth/bilibili/session"} {
		req := httptest.NewRequest(http.MethodHead, target, nil)
		req.RemoteAddr = "203.0.113." + strconv.Itoa(i+1) + ":54321"
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized || rec.Body.Len() != 0 {
			t.Fatalf("HEAD %s without API_KEY got HTTP %d len=%d, want 401 and empty body", target, rec.Code, rec.Body.Len())
		}
		if cc := rec.Header().Get("Cache-Control"); !strings.Contains(cc, "no-store") {
			t.Errorf("HEAD %s expected Cache-Control no-store, got %q", target, cc)
		}
	}

	if hits := upstreamHits.Load(); hits != 0 {
		t.Fatalf("unauthenticated bypass vectors triggered %d upstream hits, want 0", hits)
	}

	// 3. Online brute-force protection: after 10 failed auth attempts from one IP, the 11th request
	//    is blocked with code:429 + Retry-After + no-store EVEN IF it carries the correct API_KEY
	//    (preventing key-verification oracle probing while throttled), while another IP still succeeds.
	attackerIP := "192.0.2.99:40000"
	for attempt := 1; attempt <= authFailRateLimitBurst; attempt++ {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/platforms", nil)
		req.RemoteAddr = attackerIP
		req.Header.Set("X-API-Key", "wrong-guess-"+strconv.Itoa(attempt))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		var env wireEnvelope
		if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil || env.Code != contract.CodeUnauthorized {
			t.Fatalf("brute-force attempt %d got HTTP %d body=%s, want code=401", attempt, rec.Code, rec.Body.String())
		}
	}

	lockedReq := httptest.NewRequest(http.MethodGet, "/api/v1/platforms", nil)
	lockedReq.RemoteAddr = attackerIP
	lockedReq.Header.Set("X-API-Key", "StrongGateSecret!2026")
	lockedRec := httptest.NewRecorder()
	h.ServeHTTP(lockedRec, lockedReq)
	var lockedEnv wireEnvelope
	if err := json.Unmarshal(lockedRec.Body.Bytes(), &lockedEnv); err != nil {
		t.Fatalf("unmarshal throttled response: %v", err)
	}
	if lockedEnv.Code != contract.CodeTooManyRequests || strings.TrimSpace(string(lockedEnv.Data)) != "[]" {
		t.Fatalf("11th request from throttled attacker IP expected code=429 data=[], got %s", lockedRec.Body.String())
	}
	if ra := lockedRec.Header().Get("Retry-After"); ra == "" {
		t.Errorf("expected Retry-After header on auth brute-force 429 response")
	}
	if cc := lockedRec.Header().Get("Cache-Control"); !strings.Contains(cc, "no-store") {
		t.Errorf("expected Cache-Control no-store on auth brute-force 429 response, got %q", cc)
	}

	// Throttled HEAD also returns HTTP 429 with empty body.
	lockedHeadReq := httptest.NewRequest(http.MethodHead, "/api/v1/platforms", nil)
	lockedHeadReq.RemoteAddr = attackerIP
	lockedHeadReq.Header.Set("X-API-Key", "StrongGateSecret!2026")
	lockedHeadRec := httptest.NewRecorder()
	h.ServeHTTP(lockedHeadRec, lockedHeadReq)
	if lockedHeadRec.Code != http.StatusTooManyRequests || lockedHeadRec.Body.Len() != 0 {
		t.Fatalf("throttled HEAD expected HTTP 429 empty body, got HTTP %d len=%d", lockedHeadRec.Code, lockedHeadRec.Body.Len())
	}

	// An unthrottled client IP with the valid API_KEY still passes normally.
	legitReq := httptest.NewRequest(http.MethodGet, "/api/v1/platforms", nil)
	legitReq.RemoteAddr = "192.0.2.10:40001"
	legitReq.Header.Set("X-API-Key", "StrongGateSecret!2026")
	legitRec := httptest.NewRecorder()
	h.ServeHTTP(legitRec, legitReq)
	var legitEnv wireEnvelope
	if err := json.Unmarshal(legitRec.Body.Bytes(), &legitEnv); err != nil || legitEnv.Code != contract.CodeOK {
		t.Fatalf("legit IP with valid API_KEY failed: HTTP %d body=%s", legitRec.Code, legitRec.Body.String())
	}
}

func TestSecurityE2E_ProxyDedicatedMediaRateLimiterPreventsGalleryGridStarvation(t *testing.T) {
	// Embedded minimal 1x1 GIF payload served offline via HostRewriteTransport.
	gif1x1 := []byte("GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;")
	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/gif")
		_, _ = w.Write(gif1x1)
	}))
	defer cdn.Close()

	guard := ssrf.NewGuard(ssrf.Config{
		LookupIP: func(ctx context.Context, host string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		},
	})
	cdnTarget, err := url.Parse(cdn.URL)
	if err != nil {
		t.Fatalf("parse cdn.URL: %v", err)
	}
	proxyHandler := proxy.NewHandler(proxy.Config{
		Guard: guard,
		Transport: &httpxtest.HostRewriteTransport{
			Target: cdnTarget,
			Base:   cdn.Client().Transport,
		},
	})

	srv, err := New(Dependencies{
		Config: Config{
			APIKey:         "GalleryGridSecret!2026",
			RateLimitRPS:   30,
			RateLimitBurst: 60,
		},
		Registry:     NewDefaultRegistry(nil),
		ProxyHandler: proxyHandler,
		Logger:       newSilentLogger(),
	})
	if err != nil {
		t.Fatalf("server.New failed: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	h := srv.Handler()

	clientIP := "198.51.100.88:52000"

	// 1. Bursting 120 proxied gallery thumbnails (e.g. 30 multi-image cards x 4 tiles) succeeds cleanly
	// without false-429 thumbnail drops AND without exhausting the 60-burst JSON API token bucket.
	for i := 0; i < 120; i++ {
		target := fmt.Sprintf("https://p3-pc-sign.douyinpic.com/tos-cn-i-0813/tile_%d.webp", i)
		req := httptest.NewRequest(http.MethodGet, "/api/v1/proxy?url="+url.QueryEscape(target)+"&type=douyin&mediatype=image&key=GalleryGridSecret!2026", nil)
		req.RemoteAddr = clientIP
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "image/gif" {
			t.Fatalf("thumbnail #%d failed unexpectedly: HTTP %d ct=%q body=%s", i, rec.Code, rec.Header().Get("Content-Type"), rec.Body.String())
		}
	}

	// 2. Same client IP still has its full JSON API rate-limit budget for pagination / parsing.
	apiReq := httptest.NewRequest(http.MethodGet, "/api/v1/platforms", nil)
	apiReq.RemoteAddr = clientIP
	apiReq.Header.Set("X-API-Key", "GalleryGridSecret!2026")
	apiRec := httptest.NewRecorder()
	h.ServeHTTP(apiRec, apiReq)
	if !strings.Contains(apiRec.Body.String(), `"code":200`) {
		t.Fatalf("expected JSON API bucket unaffected by proxy thumbnail burst, got %s", apiRec.Body.String())
	}

	// 3. Flooding `/api/v1/proxy` past its dedicated 300-burst cap still trips code:429 rate limiting.
	gotProxy429 := false
	for i := 0; i < 220; i++ {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/proxy?url=https%3A%2F%2Fp3-pc-sign.douyinpic.com%2Fflood.webp&key=GalleryGridSecret!2026", nil)
		req.RemoteAddr = clientIP
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if strings.Contains(rec.Body.String(), `"code":429`) {
			gotProxy429 = true
			break
		}
	}
	if !gotProxy429 {
		t.Fatal("expected dedicated proxy rate limiter to enforce 429 once media burst cap is exceeded")
	}
}

func TestSecurityE2E_TwitterCredentialIsolationShortLinkAndOndemand(t *testing.T) {
	t.Setenv("TWITTER_COOKIE", "auth_token=tw_secret_auth_99; ct0=tw_secret_ct0_99")

	var (
		tcoSawCreds      atomic.Bool
		ondemandSawCreds atomic.Bool
		xHomeSawCreds    atomic.Bool
		xGraphQLSawCreds atomic.Bool
	)

	// Build minimal valid x.com home HTML + ondemand.s fixture for XClientTransaction.
	keyBytes := make([]byte, 48)
	for i := range keyBytes {
		keyBytes[i] = byte((i*5 + 11) & 0xff)
	}
	b64Key := "CwAAAAAAAAAAAAAAAAAAAA=="
	{
		buf := make([]byte, base64EncodedLen(len(keyBytes)))
		encodeBase64Std(buf, keyBytes)
		b64Key = string(buf)
	}
	var svgBuilder strings.Builder
	for idx := 0; idx < 4; idx++ {
		var rows []string
		for r := 0; r < 16; r++ {
			rows = append(rows, "20 30 40 60 70 80 120 64 128 192 220")
		}
		svgBuilder.WriteString(`<svg id="loading-x-anim-` + strconv.Itoa(idx) + `"><g><path d="M0 0"/><path d="M 0 0 0 0C` + strings.Join(rows, "C") + `"/></g></svg>`)
	}
	mockHomeHTML := `<!doctype html><html><head><meta name="twitter-site-verification" content="` + b64Key + `"/></head><body>` + svgBuilder.String() + `<script>window.__M__={"ondemand.s":"feedbeef"};</script></body></html>`

	h := newFullStackSecurityServer(t, func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		ck := r.Header.Get("Cookie")

		switch {
		case origHost == "t.co" && r.URL.Path == "/TwSecShort":
			if ck != "" {
				tcoSawCreds.Store(true)
			}
			http.Redirect(w, r, "https://x.com/matchach/status/1855589540905590962", http.StatusFound)

		case origHost == "x.com" && r.URL.Path == "/home":
			if strings.Contains(ck, "tw_secret_auth_99") {
				xHomeSawCreds.Store(true)
			}
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte(mockHomeHTML))

		case origHost == "abs.twimg.com" && r.URL.Path == "/responsive-web/client-web/ondemand.s.feedbeefa.js":
			if ck != "" {
				ondemandSawCreds.Store(true)
			}
			w.Header().Set("Content-Type", "application/javascript")
			_, _ = w.Write([]byte(`function f(n){return (n[2], 16) + (n[3], 16) * (n[4], 16);}`))

		case origHost == "x.com" && strings.HasSuffix(r.URL.Path, "/TweetDetail"):
			if strings.Contains(ck, "tw_secret_auth_99") && r.Header.Get("X-Csrf-Token") == "tw_secret_ct0_99" && r.Header.Get("X-Client-Transaction-Id") != "" {
				xGraphQLSawCreds.Store(true)
			}
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{
					"threaded_conversation_with_injections_v2": map[string]any{
						"instructions": []map[string]any{
							{
								"type": "TimelineAddEntries",
								"entries": []map[string]any{
									{
										"entryId": "tweet-1855589540905590962",
										"content": map[string]any{
											"itemContent": map[string]any{
												"tweet_results": map[string]any{
													"result": map[string]any{
														"rest_id": "1855589540905590962",
														"core": map[string]any{
															"user_results": map[string]any{
																"result": map[string]any{
																	"legacy": map[string]any{"name": "Matcha", "screen_name": "matchach"},
																},
															},
														},
														"legacy": map[string]any{
															"id_str":     "1855589540905590962",
															"created_at": "Sun May 18 12:00:00 +0000 2025",
															"full_text":  "安全凭据隔离推文",
															"extended_entities": map[string]any{
																"media": []map[string]any{
																	{
																		"id_str":          "1",
																		"type":            "photo",
																		"media_url_https": "https://pbs.twimg.com/media/SecTest.jpg",
																	},
																},
															},
														},
													},
												},
											},
										},
									},
								},
							},
						},
					},
				},
			})

		default:
			t.Errorf("unexpected upstream call: %s %s%s", r.Method, origHost, r.URL.RequestURI())
			w.WriteHeader(http.StatusNotFound)
		}
	})

	// Test via `/api/v1/parse/x` alias using a `t.co` short link
	body, _ := json.Marshal(map[string]string{"url": "https://t.co/TwSecShort"})
	env := doJSONRequest(t, h, http.MethodPost, "/api/v1/parse/x", body)
	if env.Code != contract.CodeOK || !strings.Contains(string(env.Data), "https://pbs.twimg.com/media/SecTest.jpg?name=orig") {
		t.Fatalf("POST /api/v1/parse/x failed: code=%d msg=%q data=%s", env.Code, env.Msg, string(env.Data))
	}
	if tcoSawCreds.Load() {
		t.Error("t.co short-link expansion leaked TWITTER_COOKIE")
	}
	if ondemandSawCreds.Load() {
		t.Error("abs.twimg.com ondemand.s fetch leaked TWITTER_COOKIE")
	}
	if !xHomeSawCreds.Load() || !xGraphQLSawCreds.Load() {
		t.Errorf("expected x.com to receive TWITTER_COOKIE: home=%v graphql=%v", xHomeSawCreds.Load(), xGraphQLSawCreds.Load())
	}
}

func TestSecurityRegression_ExternalCDPEndpointSafetyAndEnvWiring(t *testing.T) {
	t.Setenv("BROWSER_BIN", "/opt/chrome-headless-shell/chrome-headless-shell")
	t.Setenv("BROWSER_CDP_URL", "http://127.0.0.1:9222")
	t.Setenv("DOUYIN_BROWSER_BIN", "")
	t.Setenv("DOUYIN_CDP_URL", "")
	t.Setenv("XHS_BROWSER_BIN", "/custom/xhs-headless-shell")
	t.Setenv("XHS_CDP_URL", "http://172.18.0.10:9222")

	cfg := ConfigFromEnv()
	if cfg.DouyinBrowserBin != "/opt/chrome-headless-shell/chrome-headless-shell" ||
		cfg.DouyinBrowserCDPURL != "http://127.0.0.1:9222" ||
		cfg.XHSBrowserBin != "/custom/xhs-headless-shell" ||
		cfg.XHSBrowserCDPURL != "http://172.18.0.10:9222" {
		t.Fatalf("unexpected BROWSER_BIN / BROWSER_CDP_URL inheritance in ConfigFromEnv: %+v", cfg)
	}

	// Clear env vars so explicit RegistryOptions control endpoint resolution hermetically.
	t.Setenv("BROWSER_BIN", "")
	t.Setenv("BROWSER_CDP_URL", "")
	t.Setenv("XHS_BROWSER_BIN", "")
	t.Setenv("XHS_CDP_URL", "")

	// Misconfigured public plaintext ws:// endpoint carrying embedded credentials + metadata IP on XHS:
	// 1) /session must report browser_available:false (fail-closed)
	// 2) /qrcode/create must block the connection locally and NEVER echo embedded tokens/passwords in JSON responses.
	reg := NewDefaultRegistryWithOptions(nil, RegistryOptions{
		EnableDouyinBrowserAuth: true,
		DouyinSessionDir:        t.TempDir(),
		DouyinBrowserBin:        "/nonexistent/headless-shell",
		DouyinBrowserCDPURL:     "ws://cdpuser:TopSecretCDPPass!@8.8.8.8:9222/devtools/browser/1?token=TopSecretCDPToken!",
		EnableXHSBrowserAuth:    true,
		XHSSessionDir:           t.TempDir(),
		XHSBrowserBin:           "/nonexistent/headless-shell",
		XHSBrowserCDPURL:        "http://169.254.169.254:9222?key=MetadataLeakSecret!",
	})
	srv, err := New(Dependencies{
		Config:   Config{RateLimitRPS: -1},
		Registry: reg,
		Logger:   newSilentLogger(),
	})
	if err != nil {
		t.Fatalf("server.New failed: %v", err)
	}
	defer func() { _ = srv.Close() }()
	h := srv.Handler()

	for _, platform := range []string{"douyin", "xiaohongshu"} {
		sessReq := httptest.NewRequest(http.MethodGet, "/api/v1/auth/"+platform+"/session", nil)
		sessRec := httptest.NewRecorder()
		h.ServeHTTP(sessRec, sessReq)
		if !strings.Contains(sessRec.Body.String(), `"browser_available":false`) {
			t.Fatalf("expected unsafe %s CDP_URL to report browser_available:false, got %s", platform, sessRec.Body.String())
		}

		createReq := httptest.NewRequest(http.MethodPost, "/api/v1/auth/"+platform+"/qrcode/create", nil)
		createRec := httptest.NewRecorder()
		h.ServeHTTP(createRec, createReq)
		body := createRec.Body.String()
		if !strings.Contains(body, `"code":500`) || !strings.Contains(body, `"data":[]`) {
			t.Fatalf("expected unsafe %s CDP_URL qrcode/create to fail with 3.0 500 error, got %s", platform, body)
		}
		for _, secret := range []string{"TopSecretCDPPass!", "TopSecretCDPToken!", "MetadataLeakSecret!"} {
			if strings.Contains(body, secret) {
				t.Fatalf("CDP error response leaked secret %q in body: %s", secret, body)
			}
		}
	}
}

func base64EncodedLen(n int) int {
	return (n + 2) / 3 * 4
}

func encodeBase64Std(dst, src []byte) {
	const enc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
	di, si := 0, 0
	n := (len(src) / 3) * 3
	for si < n {
		val := uint(src[si])<<16 | uint(src[si+1])<<8 | uint(src[si+2])
		dst[di] = enc[val>>18&0x3F]
		dst[di+1] = enc[val>>12&0x3F]
		dst[di+2] = enc[val>>6&0x3F]
		dst[di+3] = enc[val&0x3F]
		si += 3
		di += 4
	}
	rem := len(src) - si
	if rem == 0 {
		return
	}
	val := uint(src[si]) << 16
	if rem == 2 {
		val |= uint(src[si+1]) << 8
	}
	dst[di] = enc[val>>18&0x3F]
	dst[di+1] = enc[val>>12&0x3F]
	if rem == 2 {
		dst[di+2] = enc[val>>6&0x3F]
		dst[di+3] = '='
	} else {
		dst[di+2] = '='
		dst[di+3] = '='
	}
}
