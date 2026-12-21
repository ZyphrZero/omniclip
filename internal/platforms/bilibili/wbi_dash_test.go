package bilibili

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/httpx/httpxtest"
	"github.com/ZyphrZero/omniclip/internal/registry"
)

func TestWBISignatureKnownVector(t *testing.T) {
	// Standard bilibili-API-collect WBI test vector:
	// img_key=7cd084941338484aae1ad9425b84077c, sub_key=4932caff0ff746eab6f01bf08b70ac45
	// -> mixin_key=ea1db124af3c7062474693fa704f4ff8
	imgKey := extractWBIKeyFromURL("https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png")
	subKey := extractWBIKeyFromURL("https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png")
	if imgKey != "7cd084941338484aae1ad9425b84077c" || subKey != "4932caff0ff746eab6f01bf08b70ac45" {
		t.Fatalf("unexpected extracted WBI keys: img=%q sub=%q", imgKey, subKey)
	}
	mixin := deriveWBIMixinKey(imgKey, subKey)
	if mixin != "ea1db124af3c7062474693fa704f4ff8" {
		t.Fatalf("deriveWBIMixinKey = %q, want ea1db124af3c7062474693fa704f4ff8", mixin)
	}

	params := url.Values{}
	params.Set("foo", "114")
	params.Set("bar", "514")
	params.Set("zab", "1919810!'()*")
	signed := signWBIQuery(params, mixin, time.Unix(1702204169, 0))
	if !strings.Contains(signed, "bar=514&foo=114&wts=1702204169&zab=1919810&w_rid=") {
		t.Fatalf("unexpected WBI signed query: %q", signed)
	}
	if strings.ContainsAny(signed, "!'()*") {
		t.Fatalf("WBI query failed to filter forbidden chars: %q", signed)
	}
}

func TestAuthenticatedWBIDASHUnlocksHighBitrateCodecAndAudio(t *testing.T) {
	var (
		navHits     atomic.Int32
		wbiPlayHits atomic.Int32
		legacyHits  atomic.Int32
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(httpxtest.HeaderOriginalHost) != "api.bilibili.com" {
			http.NotFound(w, r)
			return
		}
		switch r.URL.Path {
		case "/x/web-interface/nav":
			navHits.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"isLogin": true,
					"wbi_img": map[string]any{
						"img_url": "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
						"sub_url": "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
					},
				},
			})

		case "/x/web-interface/view":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"bvid":     "BV1nG411r77A",
					"aid":      666111,
					"title":    "旗舰机都在用的LTPO到底是什么？",
					"desc":     "4K 测试",
					"pic":      "https://i0.hdslb.com/bfs/archive/ltpo.jpg",
					"pubdate":  1735660800,
					"duration": 600,
					"cid":      1386300134,
					"owner":    map[string]any{"mid": 10086, "name": "小白测评", "face": "https://i1.hdslb.com/face.jpg"},
					"pages":    []map[string]any{{"cid": 1386300134, "page": 1, "part": "P1", "duration": 600}},
				},
			})

		case "/x/player/wbi/playurl":
			wbiPlayHits.Add(1)
			q := r.URL.Query()
			if q.Get("fnval") != "4048" || q.Get("fourk") != "1" {
				t.Errorf("expected DASH fnval=4048&fourk=1, got fnval=%q fourk=%q", q.Get("fnval"), q.Get("fourk"))
			}
			if q.Get("platform") != "" {
				t.Errorf("authenticated DASH must NOT send platform=html5, got %q", q.Get("platform"))
			}
			if q.Get("w_rid") == "" || q.Get("wts") == "" {
				t.Errorf("missing WBI signature params w_rid/wts: %s", r.URL.RawQuery)
			}
			if !strings.Contains(r.Header.Get("Cookie"), "SESSDATA=logged_in_user") {
				t.Errorf("missing SESSDATA cookie on wbi/playurl: %q", r.Header.Get("Cookie"))
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"quality":            120,
					"format":             "hdflv2_4k",
					"timelength":         600000,
					"accept_quality":     []int{120, 116, 80, 64, 32, 16},
					"accept_description": []string{"超清 4K", "高清 1080P60", "高清 1080P", "高清 720P", "清晰 480P", "流畅 360P"},
					"dash": map[string]any{
						"duration": 600,
						"video": []map[string]any{
							{"id": 120, "baseUrl": "https://upos-sz.bilivideo.com/4k_av1.m4s", "bandwidth": 5000000, "codecs": "av01.0.12M.08", "width": 3840, "height": 2160},
							{"id": 120, "baseUrl": "https://upos-sz.bilivideo.com/4k_hevc.m4s", "bandwidth": 6000000, "codecs": "hev1.1.6.L150.90", "width": 3840, "height": 2160},
							{"id": 120, "baseUrl": "https://upos-sz.bilivideo.com/4k_h264.m4s", "bandwidth": 5500000, "codecs": "avc1.640033", "width": 3840, "height": 2160},
							{"id": 80, "baseUrl": "https://upos-sz.bilivideo.com/1080p_hevc.m4s", "bandwidth": 2200000, "codecs": "hev1.1.6.L120.90", "width": 1920, "height": 1080},
							{"id": 80, "baseUrl": "https://upos-sz.bilivideo.com/1080p_h264.m4s", "bandwidth": 2000000, "codecs": "avc1.640032", "width": 1920, "height": 1080},
							{"id": 64, "baseUrl": "https://upos-sz.bilivideo.com/720p_h264.m4s", "bandwidth": 1000000, "codecs": "avc1.640028", "width": 1280, "height": 720},
						},
						"audio": []map[string]any{
							{"id": 30216, "baseUrl": "https://upos-sz.bilivideo.com/audio_64k.m4s", "bandwidth": 64000, "codecs": "mp4a.40.2"},
							{"id": 30280, "baseUrl": "https://upos-sz.bilivideo.com/audio_192k.m4s", "bandwidth": 192000, "codecs": "mp4a.40.2"},
							{"id": 30232, "baseUrl": "https://upos-sz.bilivideo.com/audio_132k.m4s", "bandwidth": 132000, "codecs": "mp4a.40.2"},
						},
						"flac": map[string]any{
							"display": true,
							"audio":   map[string]any{"id": 30251, "baseUrl": "https://upos-sz.bilivideo.com/audio_flac.m4s", "bandwidth": 900000, "codecs": "fLaC"},
						},
					},
				},
			})

		case "/x/player/playurl":
			legacyHits.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"quality": 64,
					"format":  "mp4720",
					"durl":    []map[string]any{{"url": "https://upos-sz.bilivideo.com/prog_720.mp4", "length": 600000, "size": 1024000}},
				},
			})

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	p := NewWithOptions(Options{
		Client:       httpxtest.NewHostRewriteClient(srv),
		EnableQRAuth: true,
		SessionDir:   t.TempDir(),
	})
	t.Cleanup(func() { _ = p.Close() })
	if err := p.SessionStore().Save([]StoredCookie{
		{Name: "SESSDATA", Value: "logged_in_user", Domain: ".bilibili.com", Path: "/", Secure: true},
	}, "", nil); err != nil {
		t.Fatalf("Save session failed: %v", err)
	}

	ctx := context.Background()

	// 1. Default authenticated parse: unlocks highest unlocked 4K stream, prefers browser-safe H.264, attaches 192K AAC audio.
	res1, err := p.Parse(ctx, &registry.ParseRequest{URL: "https://www.bilibili.com/video/BV1nG411r77A"})
	if err != nil {
		t.Fatalf("Parse #1 failed: %v", err)
	}
	if res1.Media.Quality != "4K" || res1.Media.URL != "https://upos-sz.bilivideo.com/4k_h264.m4s" {
		t.Fatalf("expected default 4K H.264 primary stream, got quality=%q url=%q", res1.Media.Quality, res1.Media.URL)
	}
	if res1.Media.Extra["stream_mode"] != "dash" {
		t.Fatalf("expected extra.stream_mode=dash, got %v", res1.Media.Extra["stream_mode"])
	}
	if res1.Media.Music.URL != "https://upos-sz.bilivideo.com/audio_192k.m4s" {
		t.Fatalf("expected primary AAC 192K audio in media.music, got %+v", res1.Media.Music)
	}
	audioTracks, ok := res1.Media.Extra["dash_audio"].([]DashAudioMeta)
	if !ok || len(audioTracks) != 4 || audioTracks[0].ID != 30280 || audioTracks[3].ID != 30251 {
		t.Fatalf("unexpected dash_audio list: %+v", res1.Media.Extra["dash_audio"])
	}

	// 2. Explicit quality=1080p + codec=h265 selects 1080p HEVC and reuses cached WBI key (navHits stays 1).
	res2, err := p.Parse(ctx, &registry.ParseRequest{
		URL:     "https://www.bilibili.com/video/BV1nG411r77A",
		Quality: "1080p",
		Params:  map[string]string{"codec": "h265"},
	})
	if err != nil {
		t.Fatalf("Parse #2 failed: %v", err)
	}
	if res2.Media.Quality != "1080p" || res2.Media.URL != "https://upos-sz.bilivideo.com/1080p_hevc.m4s" {
		t.Fatalf("expected explicit 1080p h265, got quality=%q url=%q", res2.Media.Quality, res2.Media.URL)
	}
	if navHits.Load() != 1 || wbiPlayHits.Load() != 2 || legacyHits.Load() != 0 {
		t.Fatalf("expected 1 cached nav + 2 wbi playurl + 0 legacy calls, got nav=%d wbi=%d legacy=%d",
			navHits.Load(), wbiPlayHits.Load(), legacyHits.Load())
	}

	// 3. Explicit format=mp4 forces single-file progressive MP4 fallback.
	res3, err := p.Parse(ctx, &registry.ParseRequest{
		URL:    "https://www.bilibili.com/video/BV1nG411r77A",
		Params: map[string]string{"format": "mp4"},
	})
	if err != nil {
		t.Fatalf("Parse #3 format=mp4 failed: %v", err)
	}
	if res3.Media.URL != "https://upos-sz.bilivideo.com/prog_720.mp4" || res3.Media.Extra["stream_mode"] != "progressive" {
		t.Fatalf("expected progressive mp4 fallback, got url=%q mode=%v", res3.Media.URL, res3.Media.Extra["stream_mode"])
	}
}

func TestWBISingleFlightThrottleInvalidationAndExportedSignWBI(t *testing.T) {
	var (
		navHits  atomic.Int32
		failMode atomic.Bool
	)
	gate := make(chan struct{})
	firstEntered := make(chan struct{}, 1)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(httpxtest.HeaderOriginalHost) == "api.bilibili.com" && r.URL.Path == "/x/web-interface/nav" {
			n := navHits.Add(1)
			if n == 1 {
				select {
				case firstEntered <- struct{}{}:
				default:
				}
				<-gate
			}
			if failMode.Load() {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"wbi_img": map[string]any{
						"img_url": "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
						"sub_url": "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
					},
				},
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	p := New(httpxtest.NewHostRewriteClient(srv))
	ctx := context.Background()

	// 1. Concurrent SignWBI calls coalesce into a single /x/web-interface/nav request.
	const workers = 8
	var wg sync.WaitGroup
	errs := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			params := url.Values{}
			params.Set("mid", strconv.Itoa(1000+idx))
			params.Set("keyword", "hello world!'()*")
			signed, err := p.SignWBI(ctx, params, "")
			if err != nil {
				errs <- err
				return
			}
			if signed.Get("w_rid") == "" || signed.Get("wts") == "" {
				errs <- fmt.Errorf("missing w_rid/wts: %v", signed)
				return
			}
			if strings.ContainsAny(signed.Get("keyword"), "!'()*") {
				errs <- fmt.Errorf("forbidden WBI chars not stripped: %q", signed.Get("keyword"))
				return
			}
		}(i)
	}
	<-firstEntered
	time.Sleep(15 * time.Millisecond)
	close(gate)
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent SignWBI failed: %v", err)
	}
	if navHits.Load() != 1 {
		t.Fatalf("expected single-flight to coalesce %d calls into 1 nav hit, got %d", workers, navHits.Load())
	}

	// 2. SignWBIQuery uses %20 (not '+') for spaces.
	qStr, err := p.SignWBIQuery(ctx, url.Values{"keyword": {"go lang"}}, "")
	if err != nil {
		t.Fatalf("SignWBIQuery failed: %v", err)
	}
	if !strings.Contains(qStr, "keyword=go%20lang") || strings.Contains(qStr, "+") {
		t.Fatalf("SignWBIQuery must encode space as %%20: %q", qStr)
	}

	// 3. Failure throttle avoids hammering /nav within wbiFetchThrottle, and invalidateWBIMixinKey resets it.
	p.invalidateWBIMixinKey()
	failMode.Store(true)
	if _, err := p.SignWBI(ctx, url.Values{"a": {"1"}}, ""); err == nil {
		t.Fatal("expected SignWBI failure when /nav returns 500")
	}
	hitsAfterFail := navHits.Load()
	if _, err := p.SignWBI(ctx, url.Values{"a": {"1"}}, ""); err == nil {
		t.Fatal("expected throttled SignWBI failure")
	}
	if navHits.Load() != hitsAfterFail {
		t.Fatalf("expected throttled second call to skip /nav, hits went %d -> %d", hitsAfterFail, navHits.Load())
	}

	// After invalidating & restoring /nav, recovery succeeds.
	failMode.Store(false)
	p.invalidateWBIMixinKey()
	if signed, err := p.SignWBI(ctx, url.Values{"a": {"1"}}, ""); err != nil || signed.Get("w_rid") == "" {
		t.Fatalf("expected recovery after invalidateWBIMixinKey, got signed=%v err=%v", signed, err)
	}
}

func TestBiliTicketHMACCacheRiskRetryAndPreferenceCookies(t *testing.T) {
	// 1. Verify HMAC-SHA256 hexsign against stdlib calculation with key "XgwSnGZ1p".
	const sampleTS int64 = 1735660800
	mac := hmac.New(sha256.New, []byte("XgwSnGZ1p"))
	mac.Write([]byte("ts1735660800"))
	wantHex := hex.EncodeToString(mac.Sum(nil))
	if gotHex := computeBiliTicketHexSign(sampleTS); gotHex != wantHex {
		t.Fatalf("computeBiliTicketHexSign = %q, want %q", gotHex, wantHex)
	}

	var (
		ticketHits  atomic.Int32
		viewHits    atomic.Int32
		sawTicket   atomic.Bool
		sawPrefCk   atomic.Bool
		failTickets atomic.Bool
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(httpxtest.HeaderOriginalHost) != "api.bilibili.com" {
			http.NotFound(w, r)
			return
		}
		switch r.URL.Path {
		case "/bapis/bilibili.api.ticket.v1.Ticket/GenWebTicket":
			ticketHits.Add(1)
			if r.Method != http.MethodPost {
				t.Errorf("GenWebTicket expected POST, got %s", r.Method)
			}
			if failTickets.Load() {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			q := r.URL.Query()
			tsVal, err := strconv.ParseInt(q.Get("context[ts]"), 10, 64)
			if err != nil || q.Get("key_id") != "ec02" || q.Get("hexsign") != computeBiliTicketHexSign(tsVal) {
				t.Errorf("invalid GenWebTicket query params: %s", r.URL.RawQuery)
			}
			if q.Get("csrf") != "csrf_jct_demo" {
				t.Errorf("GenWebTicket csrf = %q, want csrf_jct_demo", q.Get("csrf"))
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"ticket":     "eyJhbGciOiJIUzI1NiJ9.ticket_demo_payload.sig",
					"created_at": time.Now().Unix(),
					"ttl":        259200,
				},
			})

		case "/x/frontend/finger/spi":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{"b_3": "SPI-B3-INFOC", "b_4": "SPI-B4"},
			})

		case "/x/web-interface/view":
			if viewHits.Add(1) == 1 {
				// Simulate 412 risk control to trigger spi + GenWebTicket retry.
				w.WriteHeader(http.StatusPreconditionFailed)
				_, _ = w.Write([]byte(`{"code":-412,"message":"blocked"}`))
				return
			}
			if strings.Contains(r.Header.Get("Cookie"), "bili_ticket=eyJhbGciOiJIUzI1NiJ9.ticket_demo_payload.sig") {
				sawTicket.Store(true)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"bvid":  "BV1xx411c7mD",
					"aid":   2,
					"title": "风控Ticket测试",
					"pages": []map[string]any{{"cid": 1001, "page": 1, "part": "P1", "duration": 30}},
				},
			})

		case "/x/player/playurl":
			ck := r.Header.Get("Cookie")
			if strings.Contains(ck, "CURRENT_FNVAL=4048") && strings.Contains(ck, "CURRENT_QUALITY=0") {
				sawPrefCk.Store(true)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"quality": 80,
					"format":  "mp4",
					"durl":    []map[string]any{{"url": "https://upos-sz-mirrorhw.bilivideo.com/ok.mp4", "length": 30000, "size": 4096}},
				},
			})

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// 2. Non-fatal behavior when GenWebTicket fails.
	failTickets.Store(true)
	pFail := New(httpxtest.NewHostRewriteClient(srv))
	if tok := pFail.EnsureBiliTicket(context.Background(), "bili_jct=csrf_jct_demo"); tok != "" {
		t.Fatalf("expected empty token on non-fatal 500, got %q", tok)
	}
	failTickets.Store(false)

	// 3. Risk retry triggers GenWebTicket, attaches bili_ticket + preference cookies, and caches for 3 days.
	ticketHits.Store(0)
	p := New(httpxtest.NewHostRewriteClient(srv))
	ctx := context.Background()
	res, err := p.Parse(ctx, &registry.ParseRequest{
		URL:    "https://www.bilibili.com/video/BV1xx411c7mD",
		Cookie: "bili_jct=csrf_jct_demo",
	})
	if err != nil || res.Media == nil {
		t.Fatalf("Parse with 412 risk retry failed: %v", err)
	}
	if !sawTicket.Load() {
		t.Fatal("expected retry request to include bili_ticket cookie")
	}
	if !sawPrefCk.Load() {
		t.Fatal("expected playurl request to include CURRENT_FNVAL=4048 and CURRENT_QUALITY=0 cookies")
	}
	// Second EnsureBiliTicket hits memory cache (0 additional upstream calls).
	tok2 := p.EnsureBiliTicket(ctx, "bili_jct=csrf_jct_demo")
	if tok2 != "eyJhbGciOiJIUzI1NiJ9.ticket_demo_payload.sig" || ticketHits.Load() != 1 {
		t.Fatalf("expected cached bili_ticket with 1 total hit, got tok=%q hits=%d", tok2, ticketHits.Load())
	}
}

func TestQualityDiscoverySupplementDRMDolbyAndCodecIDs(t *testing.T) {
	var (
		playQNs []string
		drmMode atomic.Bool
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(httpxtest.HeaderOriginalHost) != "api.bilibili.com" {
			http.NotFound(w, r)
			return
		}
		switch r.URL.Path {
		case "/x/web-interface/nav":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"wbi_img": map[string]any{
						"img_url": "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
						"sub_url": "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
					},
				},
			})

		case "/x/web-interface/view":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"bvid":  "BV1sup111111",
					"aid":   8888,
					"title": "画质补全与DRM测试",
					"pages": []map[string]any{{"cid": 9999, "page": 1, "part": "P1", "duration": 180}},
				},
			})

		case "/x/player/wbi/playurl":
			qn := r.URL.Query().Get("qn")
			playQNs = append(playQNs, qn)
			if drmMode.Load() {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{"quality": 80, "is_drm": true},
				})
				return
			}
			if qn == "80" {
				// On-demand supplement response providing requested qn=80.
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"quality": 80,
						"dash": map[string]any{
							"duration": 180,
							"video": []map[string]any{
								{
									"id": 80, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/supp_1080_av1.m4s",
									"backupUrl": []string{"https://xy1mcdn.bilivideo.cn/bad.m4s", "https://upos-sz-mirrorcos.bilivideo.com/supp_1080_av1.m4s"},
									"bandwidth": 1800000, "codecid": 13, "codecs": "", "width": 1920, "height": 1080,
								},
								{
									"id": 80, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/supp_1080_h264.m4s",
									"bandwidth": 2200000, "codecid": 7, "codecs": "", "width": 1920, "height": 1080,
								},
							},
						},
					},
				})
				return
			}
			// Initial qn=127 response advertises support_formats including 127, 122, 116, 100, 80,
			// returns only qn=122 & 116 in dash.video, plus Dolby audio with id=30255.
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"quality": 116,
					"support_formats": []map[string]any{
						{"quality": 127, "new_description": "8K 超高清", "codecs": []string{"av01"}},
						{"quality": 122, "new_description": "4K SDR", "codecs": []string{"hev1"}},
						{"quality": 116, "new_description": "1080P60 高帧率", "codecs": []string{"avc1", "hev1"}},
						{"quality": 100, "new_description": "AI 智能修复", "codecs": []string{"avc1"}},
						{"quality": 80, "new_description": "1080P 高清", "codecs": []string{"avc1", "av01"}},
					},
					"dash": map[string]any{
						"duration": 180,
						"video": []map[string]any{
							{"id": 122, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/4ksdr_hevc.m4s", "bandwidth": 5000000, "codecid": 12, "codecs": "", "width": 3840, "height": 2160},
							{"id": 116, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/1080p60_h264.m4s", "bandwidth": 3500000, "codecid": 7, "codecs": "", "width": 1920, "height": 1080},
						},
						"audio": []map[string]any{
							{"id": 30280, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/aac192.m4s", "bandwidth": 192000, "codecs": "mp4a.40.2"},
						},
						"dolby": map[string]any{
							"type": 2,
							"audio": []map[string]any{
								{"id": 30255, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/dolby_atmos.m4s", "bandwidth": 640000, "codecs": "ec-3"},
							},
						},
					},
				},
			})

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	p := New(httpxtest.NewHostRewriteClient(srv))
	ctx := context.Background()

	// 1. ResolveMediaForDownload with explicit Quality="1080p" (qn=80) probes qn=127 then supplements qn=80.
	rm, err := p.ResolveMediaForDownload(ctx, "https://www.bilibili.com/video/BV1sup111111", DownloadResolveOptions{
		Cookie:       "SESSDATA=vip_tok",
		Quality:      "1080p",
		Codec:        "av1",
		AudioQuality: 30255, // should normalize 30255 -> 30250 and match Dolby audio
	})
	if err != nil {
		t.Fatalf("ResolveMediaForDownload supplement failed: %v", err)
	}
	if !slices.Equal(playQNs, []string{"127", "80"}) {
		t.Fatalf("expected playurl QN sequence [127 80], got %v", playQNs)
	}
	if rm.Video == nil || rm.Video.ID != 80 || rm.Video.Codec != "av1" || rm.Video.CodecID != 13 {
		t.Fatalf("expected supplemented qn=80 av1 (codecid=13), got %+v", rm.Video)
	}
	// Blocked mcdn backup URL must be stripped from Video.BackupURLs while clean cos backup stays.
	if !slices.Equal(rm.Video.BackupURLs, []string{"https://upos-sz-mirrorcos.bilivideo.com/supp_1080_av1.m4s"}) {
		t.Fatalf("unexpected filtered BackupURLs: %v", rm.Video.BackupURLs)
	}
	// Dolby 30255 normalized to 30250 and selected!
	if rm.Audio == nil || rm.Audio.ID != 30250 || rm.Audio.Format != "ec3" {
		t.Fatalf("expected Dolby audio normalized 30255->30250, got %+v", rm.Audio)
	}
	// Check qn=122 ("4K SDR") & qn=100 ("AI") discovery + VIP flag (127 advertised but not unlocked).
	if !rm.IsVIPRequired {
		t.Fatal("expected IsVIPRequired=true because 8K (127) is advertised but not unlocked")
	}
	found127Locked, found122, found100 := false, false, false
	for _, q := range rm.AvailableQualities {
		if q.ID == 127 && q.Label == "8K" && !q.Unlocked {
			found127Locked = true
		}
		if q.ID == 122 && q.Label == "4K SDR" && q.Unlocked {
			found122 = true
		}
		if q.ID == 100 && q.Label == "AI" && q.Unlocked {
			found100 = true
		}
	}
	if !found127Locked || !found122 || !found100 {
		t.Fatalf("expected 127 (8K locked), 122 (4K SDR unlocked) and 100 (AI eligible <= highestID) in AvailableQualities: %+v", rm.AvailableQualities)
	}

	// 2. DRM streams must be rejected cleanly with CodeBadRequest.
	drmMode.Store(true)
	_, err = p.Parse(ctx, &registry.ParseRequest{
		URL:    "https://www.bilibili.com/video/BV1sup111111",
		Cookie: "SESSDATA=vip_tok",
	})
	var appErr *contract.AppError
	if !errors.As(err, &appErr) || appErr.Code != contract.CodeBadRequest {
		t.Fatalf("expected CodeBadRequest on is_drm=true, got %v", err)
	}
}

func TestQNToLabelAndResolveTargetQNRoundTrip(t *testing.T) {
	allQNs := []int{127, 126, 125, 122, 120, 116, 112, 100, 80, 74, 64, 32, 16, 6}
	for _, wantQN := range allQNs {
		label := qnToLabel(wantQN)
		if label == "" {
			t.Fatalf("qnToLabel(%d) returned empty string", wantQN)
		}
		for _, hasAuth := range []bool{false, true} {
			gotQN, explicit := resolveTargetQNWithExplicit(&registry.ParseRequest{Quality: label}, hasAuth)
			if gotQN != wantQN || !explicit {
				t.Errorf("resolveTargetQNWithExplicit(Quality=%q, auth=%v) = (%d, %v), want (%d, true)",
					label, hasAuth, gotQN, explicit, wantQN)
			}
			gotNum, explicitNum := resolveTargetQNWithExplicit(&registry.ParseRequest{Quality: strconv.Itoa(wantQN)}, hasAuth)
			if gotNum != wantQN || !explicitNum {
				t.Errorf("resolveTargetQNWithExplicit(Quality=%d, auth=%v) = (%d, %v), want (%d, true)",
					wantQN, hasAuth, gotNum, explicitNum, wantQN)
			}
		}
	}

	// Verify explicit aliases including spaced "4K SDR" and "240p".
	for _, tc := range []struct {
		raw    string
		wantQN int
	}{
		{"4K SDR", 122},
		{"4k sdr", 122},
		{"4k_sdr", 122},
		{"4ksdr", 122},
		{"240p", 6},
		{"6", 6},
	} {
		gotQN, explicit := resolveTargetQNWithExplicit(&registry.ParseRequest{Quality: tc.raw}, true)
		if gotQN != tc.wantQN || !explicit {
			t.Errorf("resolveTargetQNWithExplicit(%q) = (%d, %v), want (%d, true)", tc.raw, gotQN, explicit, tc.wantQN)
		}
	}

	// Verify default (empty/auto) stays non-explicit 112 (auth) / 80 (guest).
	if qn, exp := resolveTargetQNWithExplicit(&registry.ParseRequest{}, true); qn != 112 || exp {
		t.Fatalf("default auth QN = (%d, %v), want (112, false)", qn, exp)
	}
	if qn, exp := resolveTargetQNWithExplicit(&registry.ParseRequest{}, false); qn != 80 || exp {
		t.Fatalf("default guest QN = (%d, %v), want (80, false)", qn, exp)
	}
}
