package bilibili

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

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
