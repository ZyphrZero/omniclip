package bilibili

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/httpx/httpxtest"
	"github.com/ZyphrZero/omniclip/internal/registry"
)

func TestAIDBVIDLocalConversionVectorsAndRoundTrip(t *testing.T) {
	known := []struct {
		aid  int64
		bvid string
	}{
		{aid: 2, bvid: "BV1xx411c7mD"},
		{aid: 170001, bvid: "BV17x411w7KC"},
		{aid: 10001, bvid: AIDToBVID(10001)},
		{aid: 1000000007, bvid: AIDToBVID(1000000007)},
	}
	for _, tc := range known {
		if gotBV := AIDToBVID(tc.aid); gotBV != tc.bvid {
			t.Fatalf("AIDToBVID(%d) = %q, want %q", tc.aid, gotBV, tc.bvid)
		}
		gotAID, ok := BVIDToAID(tc.bvid)
		if !ok || gotAID != tc.aid {
			t.Fatalf("BVIDToAID(%q) = (%d, %v), want (%d, true)", tc.bvid, gotAID, ok, tc.aid)
		}
		// Lowercase bv prefix also decodes cleanly.
		gotLower, ok := BVIDToAID("bv" + tc.bvid[2:])
		if !ok || gotLower != tc.aid {
			t.Fatalf("BVIDToAID(lowercase %q) = (%d, %v), want (%d, true)", tc.bvid, gotLower, ok, tc.aid)
		}
	}

	if got := AIDToBVID(0); got != "" {
		t.Fatalf("AIDToBVID(0) = %q, want empty", got)
	}
	if got := AIDToBVID(-5); got != "" {
		t.Fatalf("AIDToBVID(-5) = %q, want empty", got)
	}
	for _, bad := range []string{"", "av170001", "BV2xx411c7mD", "BV100000000O", "BV1FFFFFFFFF", "BV1fffffffff"} {
		if aid, ok := BVIDToAID(bad); ok || aid != 0 {
			t.Fatalf("BVIDToAID(%q) = (%d, %v), want (0, false)", bad, aid, ok)
		}
	}
}

func TestURLFirstDispatchPriority(t *testing.T) {
	cases := []struct {
		raw      string
		wantKind ContentType
		check    func(t *testing.T, target *parsedBiliTarget)
	}{
		{
			raw:      "https://www.bilibili.com/list/12345?sid=67890&bvid=BV1xx411c7mD",
			wantKind: ContentTypeSeasonList,
			check: func(t *testing.T, target *parsedBiliTarget) {
				if target.mid != "12345" || target.listID != "67890" || target.bvid != "BV1xx411c7mD" {
					t.Fatalf("unexpected /list/{mid} target: %+v", target)
				}
			},
		},
		{
			raw:      "https://www.bilibili.com/list/ml99999?bvid=BV1xx411c7mD",
			wantKind: ContentTypeFavlist,
			check: func(t *testing.T, target *parsedBiliTarget) {
				if target.mediaID != "99999" || target.bvid != "BV1xx411c7mD" {
					t.Fatalf("unexpected /list/ml target: %+v", target)
				}
			},
		},
		{
			raw:      "https://space.bilibili.com/12345/favlist?fid=555",
			wantKind: ContentTypeFavlist,
			check: func(t *testing.T, target *parsedBiliTarget) {
				if target.mid != "12345" || target.mediaID != "555" {
					t.Fatalf("unexpected space favlist target: %+v", target)
				}
			},
		},
		{
			raw:      "https://space.bilibili.com/12345/lists/678?type=series",
			wantKind: ContentTypeSeriesList,
			check: func(t *testing.T, target *parsedBiliTarget) {
				if target.mid != "12345" || target.listID != "678" || target.listHint != "series" {
					t.Fatalf("unexpected space series target: %+v", target)
				}
			},
		},
		{
			raw:      "https://space.bilibili.com/12345/lists/678?type=season",
			wantKind: ContentTypeSeasonList,
			check: func(t *testing.T, target *parsedBiliTarget) {
				if target.mid != "12345" || target.listID != "678" || target.listHint != "season" {
					t.Fatalf("unexpected space season target: %+v", target)
				}
			},
		},
		{
			raw:      "https://space.bilibili.com/12345/video",
			wantKind: ContentTypeSpace,
			check: func(t *testing.T, target *parsedBiliTarget) {
				if target.mid != "12345" {
					t.Fatalf("unexpected space target: %+v", target)
				}
			},
		},
		{
			raw:      "https://www.bilibili.com/festival/ny2025?bvid=BV1xx411c7mD",
			wantKind: ContentTypeUGC,
			check: func(t *testing.T, target *parsedBiliTarget) {
				if target.bvid != "BV1xx411c7mD" || target.festivalURL != "" {
					t.Fatalf("unexpected festival?bvid target: %+v", target)
				}
			},
		},
		{
			raw:      "https://www.bilibili.com/festival/ny2025",
			wantKind: ContentTypeUGC,
			check: func(t *testing.T, target *parsedBiliTarget) {
				if target.festivalURL != "https://www.bilibili.com/festival/ny2025" {
					t.Fatalf("unexpected festival HTML target: %+v", target)
				}
			},
		},
		{
			raw:      "https://www.bilibili.com/bangumi/play/ep700001",
			wantKind: ContentTypeBangumi,
			check: func(t *testing.T, target *parsedBiliTarget) {
				if target.epID != "700001" {
					t.Fatalf("unexpected bangumi ep target: %+v", target)
				}
			},
		},
		{
			raw:      "https://www.bilibili.com/bangumi/media/md28229233",
			wantKind: ContentTypeBangumi,
			check: func(t *testing.T, target *parsedBiliTarget) {
				if target.mediaID != "28229233" {
					t.Fatalf("unexpected bangumi md target: %+v", target)
				}
			},
		},
		{
			raw:      "https://www.bilibili.com/cheese/play/ep9901",
			wantKind: ContentTypeCheese,
			check: func(t *testing.T, target *parsedBiliTarget) {
				if target.epID != "9901" {
					t.Fatalf("unexpected cheese target: %+v", target)
				}
			},
		},
	}

	for _, tc := range cases {
		u, err := url.Parse(tc.raw)
		if err != nil {
			t.Fatalf("url.Parse(%q): %v", tc.raw, err)
		}
		got := parseBiliURLTarget(u)
		if got == nil || got.kind != tc.wantKind {
			t.Fatalf("parseBiliURLTarget(%q) = %+v, want kind %q", tc.raw, got, tc.wantKind)
		}
		tc.check(t, got)
	}

	// Explicitly unsupported non-video Bilibili URLs must return nil.
	for _, rejected := range []string{
		"https://www.bilibili.com/opus/123456789",
		"https://www.bilibili.com/read/cv123456",
		"https://www.bilibili.com/space/12345",
		"https://space.bilibili.com/12345/dynamic",
	} {
		u, _ := url.Parse(rejected)
		if got := parseBiliURLTarget(u); got != nil {
			t.Errorf("parseBiliURLTarget(%q) = %+v, want nil", rejected, got)
		}
	}

	// Bare IDs (ep, ss, md, ml, BV, av).
	for _, bare := range []struct {
		in   string
		kind ContentType
	}{
		{"ep700001", ContentTypeBangumi},
		{"ss40001", ContentTypeBangumi},
		{"md28229233", ContentTypeBangumi},
		{"ml99999", ContentTypeFavlist},
		{"BV1xx411c7mD", ContentTypeUGC},
		{"av170001", ContentTypeUGC},
	} {
		got := parseBareBiliTarget(bare.in)
		if got == nil || got.kind != bare.kind {
			t.Fatalf("parseBareBiliTarget(%q) = %+v, want kind %q", bare.in, got, bare.kind)
		}
	}
}

func TestBangumiMDResolutionAndUGCRedirectAndEvilRedirectRejection(t *testing.T) {
	var (
		reviewHits atomic.Int32
		seasonHits atomic.Int32
		pgcPlayHit atomic.Int32
		evilHits   atomic.Int32
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		if origHost == "evil.example.com" {
			evilHits.Add(1)
			w.WriteHeader(http.StatusOK)
			return
		}
		if origHost != "api.bilibili.com" {
			http.NotFound(w, r)
			return
		}
		switch r.URL.Path {
		case "/pgc/review/user":
			reviewHits.Add(1)
			if r.URL.Query().Get("media_id") != "28229233" {
				t.Errorf("unexpected media_id: %q", r.URL.Query().Get("media_id"))
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"result": map[string]any{
					"media": map[string]any{"season_id": 40001},
				},
			})

		case "/pgc/view/web/season":
			seasonHits.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"result": map[string]any{
					"season_id":    40001,
					"season_title": "星际牛仔",
					"title":        "星际牛仔",
					"evaluate":     "经典科幻番剧",
					"cover":        "http://i0.hdslb.com/bfs/bangumi/ss40001.jpg",
					"up_info":      map[string]any{"mid": 928123, "uname": "哔哩哔哩番剧", "avatar": "http://i0.hdslb.com/face.jpg"},
					"episodes": []map[string]any{
						{
							"id": 700001, "aid": 170001, "bvid": "BV17x411w7KC", "cid": 880001,
							"title": "1", "long_title": "小行星蓝调", "duration": 1440000,
							"pub_time": 1735660800, "cover": "http://i0.hdslb.com/ep1.jpg",
							"dimension": map[string]any{"width": 1920, "height": 1080},
						},
						{
							"id": 700002, "aid": 170002, "bvid": "BV1xx411c7mD", "cid": 880002,
							"title": "2", "long_title": "迷途的狗", "duration": 1450000,
							"pub_time": 1735747200, "cover": "http://i0.hdslb.com/ep2.jpg",
						},
					},
					"section": []map[string]any{
						{
							"id": 1, "title": "预告PV",
							"episodes": []map[string]any{
								{"id": 700099, "aid": 170099, "cid": 880099, "title": "PV1", "duration": 90000},
							},
						},
					},
				},
			})

		case "/pgc/player/web/playurl":
			pgcPlayHit.Add(1)
			if r.URL.Query().Get("fnval") != "143312" {
				t.Errorf("expected pgc fnval=143312, got %q", r.URL.Query().Get("fnval"))
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"result": map[string]any{
					"quality": 80,
					"format":  "hdflv2",
					"support_formats": []map[string]any{
						{"quality": 80, "new_description": "1080P 高清", "codecs": []string{"avc1.640032"}},
					},
					"dash": map[string]any{
						"duration": 1440,
						"video": []map[string]any{
							{
								"id": 80, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/pgc_1080.m4s",
								"backupUrl": []string{"https://upos-sz-mirrorcos.bilivideo.com/pgc_1080.m4s"},
								"bandwidth": 3200000, "codecid": 7, "codecs": "avc1.640032", "width": 1920, "height": 1080,
							},
						},
						"audio": []map[string]any{
							{"id": 30280, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/pgc_audio.m4s", "bandwidth": 192000, "codecs": "mp4a.40.2"},
						},
					},
				},
			})

		case "/x/web-interface/view":
			bvid := r.URL.Query().Get("bvid")
			if bvid == "BV1redir1111" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"bvid":         "BV1redir1111",
						"aid":          170001,
						"title":        "重定向番剧",
						"redirect_url": "https://www.bilibili.com/bangumi/play/ep700002",
						"pages":        []map[string]any{{"cid": 880002, "page": 1, "duration": 1450}},
					},
				})
				return
			}
			// Evil redirect_url must be ignored and fall back to normal UGC playurl.
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"bvid":         "BV1evil11111",
					"aid":          170003,
					"title":        "恶意重定向防护",
					"redirect_url": "https://evil.example.com/bangumi/play/ep1",
					"pages":        []map[string]any{{"cid": 880003, "page": 1, "duration": 60}},
				},
			})

		case "/x/player/playurl":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"quality": 80,
					"format":  "mp4",
					"durl":    []map[string]any{{"url": "https://upos-sz-mirrorhw.bilivideo.com/safe_ugc.mp4", "length": 60000, "size": 4096}},
				},
			})

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	p := New(httpxtest.NewHostRewriteClient(srv))
	ctx := context.Background()

	// 1. /bangumi/media/md28229233 resolves media_id -> season_id -> ep1 + full unified episodes.
	res, err := p.Parse(ctx, &registry.ParseRequest{URL: "https://www.bilibili.com/bangumi/media/md28229233"})
	if err != nil {
		t.Fatalf("Parse md28229233 failed: %v", err)
	}
	if reviewHits.Load() != 1 || seasonHits.Load() != 1 || pgcPlayHit.Load() != 1 {
		t.Fatalf("unexpected hit counts: review=%d season=%d pgcPlay=%d", reviewHits.Load(), seasonHits.Load(), pgcPlayHit.Load())
	}
	if res.Media.Extra["content_type"] != string(ContentTypeBangumi) || res.Media.Extra["ep_id"] != "700001" || res.Media.Extra["season_id"] != "40001" {
		t.Fatalf("unexpected bangumi extra: %+v", res.Media.Extra)
	}
	eps, ok := res.Media.Extra["episodes"].([]UnifiedEpisode)
	if !ok || len(eps) != 3 || eps[2].Section != "预告PV" {
		t.Fatalf("expected 3 flattened bangumi episodes incl. section PV, got %+v", res.Media.Extra["episodes"])
	}

	// 2. UGC redirect_url -> Bangumi ep700002.
	resRedir, err := p.Parse(ctx, &registry.ParseRequest{URL: "https://www.bilibili.com/video/BV1redir1111"})
	if err != nil {
		t.Fatalf("Parse redirect_url failed: %v", err)
	}
	if resRedir.Media.Extra["content_type"] != string(ContentTypeBangumi) || resRedir.Media.Extra["ep_id"] != "700002" {
		t.Fatalf("expected UGC redirect_url to resolve Bangumi ep700002, got %+v", resRedir.Media.Extra)
	}

	// 3. Evil external redirect_url must NOT contact evil.example.com and parses normal UGC.
	resSafe, err := p.Parse(ctx, &registry.ParseRequest{URL: "https://www.bilibili.com/video/BV1evil11111"})
	if err != nil || resSafe.Media.URL != "https://upos-sz-mirrorhw.bilivideo.com/safe_ugc.mp4" {
		t.Fatalf("expected safe UGC fallback on evil redirect_url, got res=%+v err=%v", resSafe, err)
	}
	if evilHits.Load() != 0 {
		t.Fatalf("evil.example.com received %d requests!", evilHits.Load())
	}
}

func TestCheeseCourseParseAndExpand(t *testing.T) {
	var playHits atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(httpxtest.HeaderOriginalHost) != "api.bilibili.com" {
			http.NotFound(w, r)
			return
		}
		switch r.URL.Path {
		case "/pugv/view/web/season/v2":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"season_id": 888,
					"title":     "Go 语言底层原理课",
					"subtitle":  "深入 runtime 与调度器",
					"cover":     "http://i0.hdslb.com/cheese_cover.jpg",
					"up_info":   map[string]any{"mid": 777, "uname": "内核讲师", "avatar": "http://i0.hdslb.com/up.jpg"},
					"episodes": []map[string]any{
						{"id": 88801, "aid": 170001, "cid": 9001, "title": "第1课 GMP 模型", "duration": 600, "release_date": 1735660800},
						{"id": 88802, "aid": 170002, "cid": 9002, "title": "第2课 GC 三色标记", "duration": 720, "release_date": 1735747200},
					},
				},
			})
		case "/pugv/player/web/playurl":
			playHits.Add(1)
			if r.URL.Query().Get("fnval") != "4048" || r.URL.Query().Get("ep_id") != "88802" {
				t.Errorf("unexpected cheese playurl query: %s", r.URL.RawQuery)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"quality": 80,
					"dash": map[string]any{
						"duration": 720,
						"video": []map[string]any{
							{"id": 80, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/cheese_ep2.m4s", "bandwidth": 2500000, "codecid": 7, "codecs": "avc1.640032", "width": 1920, "height": 1080},
						},
						"audio": []map[string]any{
							{"id": 30280, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/cheese_ep2_a.m4s", "bandwidth": 192000, "codecs": "mp4a.40.2"},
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

	// ExpandEpisodes must make 0 playurl calls.
	col, err := p.ExpandEpisodes(ctx, "https://www.bilibili.com/cheese/play/ss888", "", 1, 20)
	if err != nil {
		t.Fatalf("ExpandEpisodes cheese failed: %v", err)
	}
	if playHits.Load() != 0 || col.ContentType != ContentTypeCheese || len(col.Episodes) != 2 {
		t.Fatalf("unexpected cheese ExpandEpisodes: playHits=%d col=%+v", playHits.Load(), col)
	}

	// Parse specific episode ep88802.
	res, err := p.Parse(ctx, &registry.ParseRequest{URL: "https://www.bilibili.com/cheese/play/ep88802"})
	if err != nil {
		t.Fatalf("Parse cheese ep88802 failed: %v", err)
	}
	if playHits.Load() != 1 || res.Media.Extra["content_type"] != string(ContentTypeCheese) || res.Media.Extra["ep_id"] != "88802" {
		t.Fatalf("unexpected cheese parse result: %+v", res.Media.Extra)
	}
}

func TestFestivalBVIDQueryAndInitialStateHTML(t *testing.T) {
	var htmlHits atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		switch {
		case origHost == "www.bilibili.com" && r.URL.Path == "/festival/ny2025":
			htmlHits.Add(1)
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte(`<!doctype html><html><script>window.__INITIAL_STATE__={"videoInfo":{"bvid":"BV1xx411c7mD"}};</script></html>`))

		case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/view":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"bvid":  "BV1xx411c7mD",
					"aid":   2,
					"title": "拜年纪活动页视频",
					"pages": []map[string]any{{"cid": 2001, "page": 1, "part": "P1", "duration": 120}},
				},
			})

		case origHost == "api.bilibili.com" && r.URL.Path == "/x/player/playurl":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"quality": 80,
					"format":  "mp4",
					"durl":    []map[string]any{{"url": "https://upos-sz-mirrorhw.bilivideo.com/fest.mp4", "length": 120000, "size": 8192}},
				},
			})

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	p := New(httpxtest.NewHostRewriteClient(srv))
	ctx := context.Background()

	// 1. With ?bvid= query parameter: 0 HTML page fetches!
	res1, err := p.Parse(ctx, &registry.ParseRequest{URL: "https://www.bilibili.com/festival/ny2025?bvid=BV1xx411c7mD"})
	if err != nil || res1.Media.Title != "拜年纪活动页视频" {
		t.Fatalf("Parse festival?bvid failed: res=%+v err=%v", res1, err)
	}
	if htmlHits.Load() != 0 {
		t.Fatalf("festival?bvid must not fetch HTML, got %d HTML hits", htmlHits.Load())
	}

	// 2. Without ?bvid=: scrapes window.__INITIAL_STATE__ from festival HTML.
	res2, err := p.Parse(ctx, &registry.ParseRequest{URL: "https://www.bilibili.com/festival/ny2025"})
	if err != nil || res2.Media.Title != "拜年纪活动页视频" {
		t.Fatalf("Parse festival HTML failed: res=%+v err=%v", res2, err)
	}
	if htmlHits.Load() != 1 {
		t.Fatalf("expected 1 HTML scrape for bare festival URL, got %d", htmlHits.Load())
	}
}

func TestFavlistCollectionSeriesAndSpaceParseAndExpand(t *testing.T) {
	var (
		playHits   atomic.Int32
		seriesMeta atomic.Int32
		arcSearch  atomic.Int32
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

		case "/x/v3/fav/folder/created/list-all":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"list": []map[string]any{{"id": 55501, "title": "默认收藏夹"}},
				},
			})

		case "/x/v3/fav/resource/list":
			if r.URL.Query().Get("media_id") != "55501" {
				t.Errorf("unexpected favlist media_id: %q", r.URL.Query().Get("media_id"))
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"info": map[string]any{
						"id": 55501, "title": "精选技术收藏", "cover": "http://i0.hdslb.com/fav.jpg", "media_count": 2,
						"upper": map[string]any{"mid": 12345, "name": "收藏UP"},
					},
					"medias": []map[string]any{
						{"id": 170001, "type": 2, "title": "收藏视频1", "bvid": "BV17x411w7KC", "duration": 180, "cover": "http://i0.hdslb.com/m1.jpg", "upper": map[string]any{"mid": 100, "name": "作者1"}},
						{"id": 170002, "type": 2, "title": "收藏视频2", "bvid": "BV1xx411c7mD", "duration": 240, "cover": "http://i0.hdslb.com/m2.jpg", "upper": map[string]any{"mid": 101, "name": "作者2"}},
					},
					"has_more": false,
				},
			})

		case "/x/series/series":
			seriesMeta.Add(1)
			if r.URL.Query().Get("series_id") == "777" {
				// Signal that 777 is a series (code=0 + non-empty meta).
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{"meta": map[string]any{"series_id": 777, "name": "系列列表777", "total": 1}},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"code": -404, "message": "not a series"})

		case "/x/series/archives":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"page": map[string]any{"num": 1, "size": 20, "total": 1},
					"archives": []map[string]any{
						{"aid": 170001, "bvid": "BV17x411w7KC", "title": "系列视频1", "duration": 150, "pic": "http://i0.hdslb.com/s1.jpg"},
					},
				},
			})

		case "/x/polymer/web-space/seasons_archives_list":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"meta": map[string]any{"season_id": 888, "name": "合集888", "cover": "http://i0.hdslb.com/c888.jpg", "total": 2},
					"page": map[string]any{"page_num": 1, "page_size": 20, "total": 2},
					"archives": []map[string]any{
						{"aid": 170001, "bvid": "BV17x411w7KC", "title": "合集视频1", "duration": 100, "pic": "http://i0.hdslb.com/c1.jpg"},
						{"aid": 2, "bvid": "BV1xx411c7mD", "title": "合集视频2", "duration": 200, "pic": "http://i0.hdslb.com/c2.jpg"},
					},
				},
			})

		case "/x/web-interface/card":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"card": map[string]any{"mid": "998877", "name": "空间UP主", "face": "http://i0.hdslb.com/space_face.jpg"},
				},
			})

		case "/x/space/wbi/arc/search":
			arcSearch.Add(1)
			if r.URL.Query().Get("w_rid") == "" || r.URL.Query().Get("wts") == "" {
				t.Errorf("space arc/search missing WBI signature: %s", r.URL.RawQuery)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"list": map[string]any{
						"vlist": []map[string]any{
							{"aid": 2, "bvid": "BV1xx411c7mD", "title": "空间投稿1", "length": "03:45", "pic": "http://i0.hdslb.com/sp1.jpg", "author": "空间UP主", "created": 1735660800},
						},
					},
					"page": map[string]any{"pn": 1, "ps": 20, "count": 25},
				},
			})

		case "/x/web-interface/view":
			bv := r.URL.Query().Get("bvid")
			if bv == "" {
				bv = "BV17x411w7KC"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"bvid":  bv,
					"aid":   170001,
					"title": "列表解析视频-" + bv,
					"pages": []map[string]any{{"cid": 3001, "page": 1, "part": "P1", "duration": 180}},
				},
			})

		case "/x/player/playurl":
			playHits.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"quality": 80,
					"format":  "mp4",
					"durl":    []map[string]any{{"url": "https://upos-sz-mirrorhw.bilivideo.com/list_item.mp4", "length": 180000, "size": 8192}},
				},
			})

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	p := New(httpxtest.NewHostRewriteClient(srv))
	ctx := context.Background()

	// 1. Space favlist without ?fid looks up default folder and expands with 0 playurl calls.
	favCol, err := p.ExpandEpisodes(ctx, "https://space.bilibili.com/12345/favlist", "", 1, 20)
	if err != nil {
		t.Fatalf("ExpandEpisodes favlist failed: %v", err)
	}
	if favCol.ContentType != ContentTypeFavlist || favCol.ID != "55501" || len(favCol.Episodes) != 2 || favCol.Total != 2 {
		t.Fatalf("unexpected favlist collection: %+v", favCol)
	}

	// 2. /list/{mid}?sid=777 disambiguates to series via /x/series/series.
	serCol, err := p.ExpandEpisodes(ctx, "https://www.bilibili.com/list/12345?sid=777", "", 1, 20)
	if err != nil {
		t.Fatalf("ExpandEpisodes series failed: %v", err)
	}
	if seriesMeta.Load() != 1 || serCol.ContentType != ContentTypeSeriesList || serCol.Title != "系列列表777" || len(serCol.Episodes) != 1 {
		t.Fatalf("unexpected series collection: %+v", serCol)
	}

	// 3. Explicit space season collection URL skips /x/series/series and hits seasons_archives_list.
	seaCol, err := p.ExpandEpisodes(ctx, "https://space.bilibili.com/12345/lists/888?type=season", "", 1, 20)
	if err != nil {
		t.Fatalf("ExpandEpisodes season failed: %v", err)
	}
	if seaCol.ContentType != ContentTypeSeasonList || seaCol.Title != "合集888" || len(seaCol.Episodes) != 2 {
		t.Fatalf("unexpected season collection: %+v", seaCol)
	}

	// 4. Space profile expands via WBI /x/space/wbi/arc/search + /x/web-interface/card with HasMore=true (25 > 20).
	spCol, err := p.ExpandEpisodes(ctx, "https://space.bilibili.com/998877", "", 1, 20)
	if err != nil {
		t.Fatalf("ExpandEpisodes space failed: %v", err)
	}
	if arcSearch.Load() != 1 || spCol.ContentType != ContentTypeSpace || spCol.Author != "空间UP主" || !spCol.HasMore || spCol.Total != 25 || spCol.Episodes[0].Duration != 225 {
		t.Fatalf("unexpected space collection: %+v", spCol)
	}
	if playHits.Load() != 0 {
		t.Fatalf("ExpandEpisodes must make 0 playurl calls, got %d", playHits.Load())
	}

	// 5. Parse() on /list/ml55501?bvid=BV1xx411c7mD returns JSON Format 3.0 MediaData for target BV + extra.episodes & extra.collection.
	res, err := p.Parse(ctx, &registry.ParseRequest{URL: "https://www.bilibili.com/list/ml55501?bvid=BV1xx411c7mD"})
	if err != nil {
		t.Fatalf("Parse favlist failed: %v", err)
	}
	if res.Media.Extra["bvid"] != "BV1xx411c7mD" || res.Media.Extra["content_type"] != string(ContentTypeFavlist) {
		t.Fatalf("unexpected favlist Parse extra: %+v", res.Media.Extra)
	}
	if eps, ok := res.Media.Extra["episodes"].([]UnifiedEpisode); !ok || len(eps) != 2 {
		t.Fatalf("expected 2 episodes in extra.episodes, got %+v", res.Media.Extra["episodes"])
	}
	if colMap, ok := res.Media.Extra["collection"].(map[string]any); !ok || colMap["id"] != "55501" || colMap["total"] != 2 {
		t.Fatalf("expected summary collection map in extra.collection, got %#v", res.Media.Extra["collection"])
	}
}

func TestResolveMediaForDownloadDASHProgressiveAndProbe(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		switch {
		case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/nav":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"wbi_img": map[string]any{
						"img_url": "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
						"sub_url": "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
					},
				},
			})

		case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/view":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"bvid":     "BV17x411w7KC",
					"aid":      170001,
					"title":    "下载解析综合测试",
					"desc":     "视频描述",
					"pic":      "http://i0.hdslb.com/cover.jpg",
					"pubdate":  1735660800, // 2025-01-01 00:00:00 Asia/Shanghai
					"duration": 300,
					"owner":    map[string]any{"mid": 42, "name": "测试UP", "face": "http://i0.hdslb.com/face.jpg"},
					"pages": []map[string]any{
						{"cid": 5001, "page": 1, "part": "开篇", "duration": 300, "dimension": map[string]any{"width": 3840, "height": 2160}},
					},
				},
			})

		case origHost == "api.bilibili.com" && r.URL.Path == "/x/player/wbi/playurl":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"quality": 120,
					"format":  "hdflv2_4k",
					"support_formats": []map[string]any{
						{"quality": 120, "new_description": "4K 超清", "codecs": []string{"avc1", "hev1"}},
						{"quality": 80, "new_description": "1080P 高清", "codecs": []string{"avc1"}},
					},
					"dash": map[string]any{
						"duration": 300,
						"video": []map[string]any{
							{
								"id": 120, "baseUrl": "https://xy1mcdn.bilivideo.cn/blocked.m4s",
								"backupUrl": []string{"https://upos-sz-mirrorhw.bilivideo.com/4k_hevc.m4s"},
								"bandwidth": 6000000, "codecid": 12, "codecs": "hev1.1.6.L150.90", "width": 3840, "height": 2160,
							},
							{
								"id": 120, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/4k_h264.m4s",
								"bandwidth": 5500000, "codecid": 7, "codecs": "avc1.640033", "width": 3840, "height": 2160,
							},
						},
						"audio": []map[string]any{
							{"id": 30280, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/a192.m4s", "bandwidth": 192000, "codecs": "mp4a.40.2"},
						},
						"flac": map[string]any{
							"display": true,
							"audio":   map[string]any{"id": 30251, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/aflac.m4s", "bandwidth": 900000, "codecs": "fLaC"},
						},
					},
				},
			})

		case origHost == "api.bilibili.com" && r.URL.Path == "/x/player/playurl":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"quality": 64,
					"format":  "mp4720",
					"durl": []map[string]any{
						{"order": 1, "length": 300000, "size": 5242880, "url": "https://upos-sz-mirrorhw.bilivideo.com/prog720.mp4"},
					},
				},
			})

		case origHost == "upos-sz-mirrorhw.bilivideo.com" && r.URL.Path == "/4k_hevc.m4s":
			w.Header().Set("Content-Type", "video/mp4")
			w.Header().Set("Content-Range", "bytes 0-0/52428800")
			w.Header().Set("ETag", `"vid-etag-4k"`)
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write([]byte{0})

		case origHost == "upos-sz-mirrorhw.bilivideo.com" && r.URL.Path == "/aflac.m4s":
			w.Header().Set("Content-Type", "audio/flac")
			w.Header().Set("Content-Range", "bytes 0-0/8388608")
			w.Header().Set("ETag", `"aud-etag-flac"`)
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write([]byte{0})

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	p := New(httpxtest.NewHostRewriteClient(srv))
	if p.Client() == nil || p.HostHealth() == nil {
		t.Fatal("expected non-nil Client() and HostHealth()")
	}
	if ck := p.ResolveCookie("SESSDATA=secret_dl_tok"); !strings.Contains(ck, "SESSDATA=secret_dl_tok") {
		t.Fatalf("unexpected ResolveCookie: %q", ck)
	}
	if ck := p.ResolveCookieForURL("https://b23.tv/abc", "SESSDATA=secret_dl_tok"); ck != "" {
		t.Fatalf("ResolveCookieForURL leaked cookie to b23.tv: %q", ck)
	}

	ctx := context.Background()
	rm, err := p.ResolveMediaForDownload(ctx, "https://www.bilibili.com/video/BV17x411w7KC", DownloadResolveOptions{
		Cookie:       "SESSDATA=secret_dl_tok",
		Codec:        "h265",
		AudioQuality: 30251,
		ProbeStreams: true,
	})
	if err != nil {
		t.Fatalf("ResolveMediaForDownload DASH failed: %v", err)
	}
	if rm.StreamMode != "dash" || rm.QualityID != 120 || rm.Codec != "h265" || rm.PublishDate != "2025-01-01" {
		t.Fatalf("unexpected ResolvedDownloadMedia summary: %+v", rm)
	}
	// Blocked mcdn baseUrl must be filtered out; winning video URL is upos-sz-mirrorhw with probed Size & ETag.
	if rm.Video == nil || rm.Video.URL != "https://upos-sz-mirrorhw.bilivideo.com/4k_hevc.m4s" || rm.Video.Size != 52428800 || rm.Video.ETag != "vid-etag-4k" {
		t.Fatalf("unexpected probed video stream: %+v", rm.Video)
	}
	if len(rm.Video.Candidates) < 2 || !rm.Video.Candidates[0].IsOriginal || rm.Video.Candidates[1].IsOriginal {
		t.Fatalf("expected two-layer CDN candidates on Video, got %+v", rm.Video.Candidates)
	}
	if rm.Audio == nil || rm.Audio.ID != 30251 || rm.Audio.Size != 8388608 || rm.Audio.ETag != "aud-etag-flac" {
		t.Fatalf("unexpected probed FLAC audio stream: %+v", rm.Audio)
	}
	if !slices.Contains(rm.AvailableCodecs, "h264") || !slices.Contains(rm.AvailableCodecs, "h265") {
		t.Fatalf("unexpected AvailableCodecs: %v", rm.AvailableCodecs)
	}
	// Security: Cookie field must NEVER serialize to JSON!
	rawJSON, err := json.Marshal(rm)
	if err != nil {
		t.Fatalf("json.Marshal(ResolvedDownloadMedia) failed: %v", err)
	}
	if strings.Contains(string(rawJSON), "secret_dl_tok") {
		t.Fatalf("ResolvedDownloadMedia JSON leaked Cookie: %s", string(rawJSON))
	}

	// Progressive MP4 mode
	rmProg, err := p.ResolveMediaForDownload(ctx, "https://www.bilibili.com/video/BV17x411w7KC", DownloadResolveOptions{
		Format: "mp4",
	})
	if err != nil {
		t.Fatalf("ResolveMediaForDownload progressive failed: %v", err)
	}
	if rmProg.StreamMode != "progressive" || len(rmProg.DurlSegments) != 1 || rmProg.Video == nil || rmProg.Video.URL != "https://upos-sz-mirrorhw.bilivideo.com/prog720.mp4" {
		t.Fatalf("unexpected progressive ResolvedDownloadMedia: %+v", rmProg)
	}

	// Unsupported URL returns CodeBadRequest cleanly.
	_, err = p.ResolveMediaForDownload(ctx, "https://www.bilibili.com/opus/12345", DownloadResolveOptions{})
	var appErr *contract.AppError
	if !errors.As(err, &appErr) || appErr.Code != contract.CodeBadRequest {
		t.Fatalf("expected CodeBadRequest for /opus/, got %v", err)
	}
}

func TestCollectionRedirectNoInfiniteLoopMultiPListAndParamBackfill(t *testing.T) {
	var (
		viewHits   atomic.Int32
		lastFavPN  atomic.Value
		lastPlayID atomic.Value
		htmlHits   atomic.Int32
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		switch {
		case origHost == "www.bilibili.com" && r.URL.Path == "/festival/spaced":
			htmlHits.Add(1)
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte(`<html><script>if (window.__INITIAL_STATE__ == undefined) {} window.__INITIAL_STATE__ = { "videoInfo": { "bvid": "BV17x411w7KC" } };</script></html>`))

		case origHost == "www.bilibili.com" && r.URL.Path == "/festival/huge":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write(bytes.Repeat([]byte("A"), int(maxFestivalHTMLBytes)+1024))

		case origHost == "api.bilibili.com" && r.URL.Path == "/x/v3/fav/resource/list":
			lastFavPN.Store(r.URL.Query().Get("pn"))
			if r.URL.Query().Get("pn") != "1" {
				// Simulate 1-page favlist returning empty on pn > 1.
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"info":     map[string]any{"id": 55501, "title": "单页收藏夹", "media_count": 1},
						"medias":   []map[string]any{},
						"has_more": false,
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"info": map[string]any{"id": 55501, "title": "单页收藏夹", "media_count": 1},
					"medias": []map[string]any{
						{"id": 2, "bvid": "BV1xx411c7mD", "title": "多P收藏视频", "duration": 300},
					},
					"has_more": false,
				},
			})

		case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/view":
			viewHits.Add(1)
			bv := r.URL.Query().Get("bvid")
			if bv == "BV1loop11111" {
				// Redirects back to a favlist URL pointing to itself — MUST NOT loop infinitely!
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"bvid":         "BV1loop11111",
						"aid":          999001,
						"title":        "列表循环重定向回归测试",
						"redirect_url": "https://www.bilibili.com/list/ml55501?bvid=BV1loop11111",
						"pages":        []map[string]any{{"cid": 9901, "page": 1, "part": "P1", "duration": 60}},
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"bvid":  firstNonEmpty(bv, "BV1xx411c7mD"),
					"aid":   2,
					"title": "多P视频-" + firstNonEmpty(bv, r.URL.Query().Get("aid")),
					"pages": []map[string]any{
						{"cid": 3001, "page": 1, "part": "第一讲", "duration": 120},
						{"cid": 3002, "page": 2, "part": "第二讲", "duration": 180},
					},
				},
			})

		case origHost == "api.bilibili.com" && r.URL.Path == "/x/player/playurl":
			lastPlayID.Store(r.URL.Query().Get("cid"))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"quality": 80,
					"format":  "mp4",
					"durl":    []map[string]any{{"url": "https://upos-sz-mirrorhw.bilivideo.com/ok.mp4", "length": 180000, "size": 4096}},
				},
			})

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	p := New(httpxtest.NewHostRewriteClient(srv))
	ctx := context.Background()

	// 1. UGC redirect_url pointing to a collection/favlist URL must NOT trigger infinite recursion
	//    and must succeed cleanly in both Parse() and ResolveMediaForDownload().
	resLoop, err := p.Parse(ctx, &registry.ParseRequest{URL: "https://www.bilibili.com/video/BV1loop11111"})
	if err != nil || resLoop.Media == nil || resLoop.Media.Title != "列表循环重定向回归测试" {
		t.Fatalf("Parse on list redirect_url failed: res=%+v err=%v", resLoop, err)
	}
	if viewHits.Load() != 1 {
		t.Fatalf("expected exactly 1 view call (no redirect loop), got %d", viewHits.Load())
	}
	rmLoop, err := p.ResolveMediaForDownload(ctx, "https://www.bilibili.com/video/BV1loop11111", DownloadResolveOptions{})
	if err != nil || rmLoop.CID != 9901 {
		t.Fatalf("ResolveMediaForDownload on list redirect_url failed: rm=%+v err=%v", rmLoop, err)
	}

	// 2. Collection URL with `?bvid=BV1xx411c7mD&p=2` fetches list page pn=1 AND selects video P2 (cid=3002).
	resMultiP, err := p.Parse(ctx, &registry.ParseRequest{
		URL: "https://www.bilibili.com/list/ml55501?bvid=BV1xx411c7mD&p=2",
	})
	if err != nil {
		t.Fatalf("Parse /list/ml55501?bvid=...&p=2 failed: %v", err)
	}
	if pn, _ := lastFavPN.Load().(string); pn != "1" {
		t.Fatalf("expected favlist pn=1 (not hijacked by ?p=2), got pn=%q", pn)
	}
	if cid, _ := lastPlayID.Load().(string); cid != "3002" {
		t.Fatalf("expected P2 cid=3002, got cid=%q", cid)
	}
	if resMultiP.Media.Extra["page"] != 2 || resMultiP.Media.Extra["part"] != "第二讲" {
		t.Fatalf("expected extra.page=2 & part=第二讲, got %+v", resMultiP.Media.Extra)
	}

	rmMultiP, err := p.ResolveMediaForDownload(ctx, "https://www.bilibili.com/list/ml55501?bvid=BV1xx411c7mD&p=2", DownloadResolveOptions{})
	if err != nil || rmMultiP.Page != 2 || rmMultiP.CID != 3002 {
		t.Fatalf("ResolveMediaForDownload /list/ml55501?bvid=...&p=2 failed: rm=%+v err=%v", rmMultiP, err)
	}

	// 3. Unencoded GET backfill: `req.URL` truncated before `&bvid=` with `Params["bvid"]` populated.
	resBackfill, err := p.Parse(ctx, &registry.ParseRequest{
		URL:    "https://www.bilibili.com/list/ml55501?ftype=2",
		Params: map[string]string{"bvid": "BV17x411w7KC", "p": "2"},
	})
	if err != nil || resBackfill.Media.Extra["bvid"] != "BV17x411w7KC" || resBackfill.Media.Extra["page"] != 2 {
		t.Fatalf("unencoded list bvid backfill failed: res=%+v err=%v", resBackfill, err)
	}

	// Festival URL with outer `Params["bvid"]` backfilled must NOT scrape HTML.
	beforeHTML := htmlHits.Load()
	resFestBackfill, err := p.Parse(ctx, &registry.ParseRequest{
		URL:    "https://www.bilibili.com/festival/spaced?foo=1",
		Params: map[string]string{"bvid": "BV17x411w7KC"},
	})
	if err != nil || resFestBackfill.Media.Extra["bvid"] != "BV17x411w7KC" || htmlHits.Load() != beforeHTML {
		t.Fatalf("festival bvid backfill failed or scraped HTML: res=%+v err=%v htmlDelta=%d", resFestBackfill, err, htmlHits.Load()-beforeHTML)
	}

	// 4. Festival HTML with `window.__INITIAL_STATE__ = {` (spaces around `=`) parses cleanly; >4 MiB HTML fails cleanly.
	resSpaced, err := p.Parse(ctx, &registry.ParseRequest{URL: "https://www.bilibili.com/festival/spaced"})
	if err != nil || resSpaced.Media.Extra["bvid"] != "BV17x411w7KC" {
		t.Fatalf("festival spaced __INITIAL_STATE__ failed: res=%+v err=%v", resSpaced, err)
	}
	if _, err := p.Parse(ctx, &registry.ParseRequest{URL: "https://www.bilibili.com/festival/huge"}); err == nil {
		t.Fatal("expected >4 MiB festival HTML to be rejected by size cap")
	}
}

func TestCheeseAndBangumiStreamModeAndFallbackTargetQN(t *testing.T) {
	var (
		cheeseFnvals []string
		pgcCalls     []string
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(httpxtest.HeaderOriginalHost) != "api.bilibili.com" {
			http.NotFound(w, r)
			return
		}
		switch r.URL.Path {
		case "/pugv/view/web/season/v2":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"season_id": 888,
					"title":     "课程流模式测试",
					"episodes":  []map[string]any{{"id": 88801, "aid": 170001, "cid": 9001, "title": "课时1", "duration": 60}},
				},
			})

		case "/pugv/player/web/playurl":
			fnval := r.URL.Query().Get("fnval")
			cheeseFnvals = append(cheeseFnvals, fnval)
			if fnval == "1" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"quality": 64,
						"format":  "mp4",
						"durl":    []map[string]any{{"url": "https://upos-sz-mirrorhw.bilivideo.com/cheese_prog.mp4", "length": 60000, "size": 2048}},
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"quality": 120,
					"dash": map[string]any{
						"duration": 60,
						"video": []map[string]any{
							{"id": 120, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/cheese_4k_hevc.m4s", "bandwidth": 5000000, "codecid": 12, "width": 3840, "height": 2160},
						},
						"audio": []map[string]any{
							{"id": 30280, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/cheese_a.m4s", "bandwidth": 192000, "codecs": "mp4a.40.2"},
						},
					},
				},
			})

		case "/pgc/view/web/season":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"result": map[string]any{
					"season_id": 40001,
					"title":     "番剧回退测试",
					"episodes":  []map[string]any{{"id": 700001, "aid": 170001, "cid": 880001, "title": "1", "duration": 60000}},
				},
			})

		case "/pgc/player/web/playurl":
			fnval := r.URL.Query().Get("fnval")
			qn := r.URL.Query().Get("qn")
			pgcCalls = append(pgcCalls, fnval+":"+qn)
			if fnval != "1" {
				// Simulate DASH unavailable so fetchBangumiPlayData falls back to progressive fnval=1.
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "result": map[string]any{"quality": 64}})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"result": map[string]any{
					"quality": 64,
					"format":  "mp4",
					"durl":    []map[string]any{{"url": "https://upos-sz-mirrorhw.bilivideo.com/pgc_prog64.mp4", "length": 60000, "size": 4096}},
				},
			})

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	p := New(httpxtest.NewHostRewriteClient(srv))
	ctx := context.Background()

	// 1. Cheese stream_mode=dash uses fnval=4048 (unlocking HEVC 4K); stream_mode=progressive uses fnval=1.
	resCheeseDash, err := p.Parse(ctx, &registry.ParseRequest{
		URL:    "https://www.bilibili.com/cheese/play/ep88801",
		Cookie: "SESSDATA=vip_tok",
		Params: map[string]string{"stream_mode": "dash", "codec": "h265"},
	})
	if err != nil || resCheeseDash.Media.Extra["stream_mode"] != "dash" || resCheeseDash.Media.Quality != "4K" {
		t.Fatalf("Cheese DASH failed: res=%+v err=%v", resCheeseDash, err)
	}
	resCheeseProg, err := p.Parse(ctx, &registry.ParseRequest{
		URL:    "https://www.bilibili.com/cheese/play/ep88801",
		Params: map[string]string{"stream_mode": "progressive"},
	})
	if err != nil || resCheeseProg.Media.Extra["stream_mode"] != "progressive" {
		t.Fatalf("Cheese progressive failed: res=%+v err=%v", resCheeseProg, err)
	}
	if !slices.Equal(cheeseFnvals, []string{"4048", "1"}) {
		t.Fatalf("expected cheese fnvals [4048, 1], got %v", cheeseFnvals)
	}

	// 2. Bangumi progressive fallback must pass targetQN (64), NOT initialQN (127)!
	rmPGC, err := p.ResolveMediaForDownload(ctx, "https://www.bilibili.com/bangumi/play/ep700001", DownloadResolveOptions{
		Cookie:  "SESSDATA=vip_tok",
		Quality: "720p",
	})
	if err != nil || rmPGC.StreamMode != "progressive" {
		t.Fatalf("Bangumi progressive fallback failed: rm=%+v err=%v", rmPGC, err)
	}
	if !slices.Equal(pgcCalls, []string{"143312:127", "1:64"}) {
		t.Fatalf("expected Bangumi calls [143312:127, 1:64], got %v", pgcCalls)
	}
}
