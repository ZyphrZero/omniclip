package twitter

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/httpx/httpxtest"
	"github.com/ZyphrZero/omniclip/internal/platforms/douyin"
	"github.com/ZyphrZero/omniclip/internal/registry"
	"github.com/ZyphrZero/omniclip/internal/shareurl"
)

func buildMockHomeHTML(keyBytes []byte, ondemandHash string) string {
	b64Key := base64.StdEncoding.EncodeToString(keyBytes)
	var svgs strings.Builder
	// Build 4 loading-x-anim SVGs, each with 16 cubic-bezier rows of 11 integers.
	for animIdx := 0; animIdx < 4; animIdx++ {
		var cRows []string
		for r := 0; r < 16; r++ {
			base := (animIdx*17 + r*11) % 200
			cRows = append(cRows, fmt.Sprintf("%d %d %d %d %d %d %d %d %d %d %d",
				base+10, base+20, base+30,
				base+40, base+50, base+60,
				120,
				64, 128, 192, 220,
			))
		}
		dAttr := "M 0 0 0 0C" + strings.Join(cRows, "C")
		svgs.WriteString(fmt.Sprintf(`<svg id="loading-x-anim-%d"><g><path d="M0 0"/><path d="%s"/></g></svg>`, animIdx, dAttr))
	}
	return fmt.Sprintf(`<!doctype html><html><head><meta name="twitter-site-verification" content="%s"/></head><body>%s<script>window.__CHUNK_MAP__={123:"ondemand.s",456:"other"};window.__HASH_MAP__={123:"%s"};</script></body></html>`,
		b64Key, svgs.String(), ondemandHash)
}

func buildMockOndemandJS() string {
	return `function a(n){return (n[2], 16) + (n[3], 16) * (n[4], 16) * (n[7], 16);}`
}

func TestPlatformInfoMatchesShareURLHosts(t *testing.T) {
	p := New(nil)
	info := p.Info()
	if info.Name != "twitter" {
		t.Fatalf("Info().Name = %q, want twitter", info.Name)
	}
	wantHosts := shareurl.PlatformHosts("twitter")
	if !slices.Equal(info.Domains, wantHosts) {
		t.Fatalf("Info().Domains = %v, want %v", info.Domains, wantHosts)
	}
}

func TestParseTwitterCookie_HeaderAndNetscapeFormats(t *testing.T) {
	// 1. Standard Cookie string with Cookie: prefix and extra fields
	hdr, authTok, ct0, ok := ParseTwitterCookie("Cookie: twid=u%3D999; auth_token=tok_abc123; ct0=csrf_xyz789; lang=zh-cn")
	if !ok || authTok != "tok_abc123" || ct0 != "csrf_xyz789" {
		t.Fatalf("standard cookie parse failed: ok=%v auth=%q ct0=%q hdr=%q", ok, authTok, ct0, hdr)
	}
	if !strings.HasPrefix(hdr, "auth_token=tok_abc123; ct0=csrf_xyz789") || !strings.Contains(hdr, "twid=u%3D999") {
		t.Fatalf("unexpected normalized header: %q", hdr)
	}

	// 2. Netscape cookies.txt format (including #HttpOnly_ and .twitter.com fallback)
	netscapeText := "\ufeff# Netscape HTTP Cookie File\n" +
		"#HttpOnly_.x.com\tTRUE\t/\tTRUE\t1893456000\tauth_token\tns_auth_001\n" +
		".twitter.com\tTRUE\t/\tTRUE\t1893456000\tct0\tns_ct0_002\n" +
		".x.com\tTRUE\t/\tFALSE\t1893456000\ttwid\tu%3D42\n" +
		".bilibili.com\tTRUE\t/\tTRUE\t1893456000\tSESSDATA\tforeign_secret\n"
	hdr2, auth2, ct02, ok2 := ParseTwitterCookie(netscapeText)
	if !ok2 || auth2 != "ns_auth_001" || ct02 != "ns_ct0_002" {
		t.Fatalf("netscape cookie parse failed: ok=%v auth=%q ct0=%q hdr=%q", ok2, auth2, ct02, hdr2)
	}
	if strings.Contains(hdr2, "SESSDATA") || strings.Contains(hdr2, "foreign_secret") {
		t.Fatalf("netscape parser leaked non-twitter domain cookie: %q", hdr2)
	}

	// 3. Invalid / incomplete cookies rejected
	for _, bad := range []string{
		"",
		"auth_token=xxxxxxxxxxx; ct0=xxxxxxxxxxx;",
		"auth_token=only_auth_no_ct0",
		"ct0=only_ct0_no_auth",
		"guest_id=v1%3A12345",
	} {
		if _, _, _, badOK := ParseTwitterCookie(bad); badOK {
			t.Errorf("ParseTwitterCookie(%q) expected false, got true", bad)
		}
	}
}

func TestClientTransactionDeterministicParity(t *testing.T) {
	keyBytes := make([]byte, 48)
	for i := range keyBytes {
		keyBytes[i] = byte((i*13 + 7) & 0xff)
	}
	html := buildMockHomeHTML(keyBytes, "deadbeef01")
	js := buildMockOndemandJS()

	ct, err := NewClientTransaction(html, js)
	if err != nil {
		t.Fatalf("NewClientTransaction failed: %v", err)
	}
	if ct.animationKey == "" {
		t.Fatal("expected non-empty animationKey")
	}

	const (
		method    = "GET"
		path      = "/i/api/graphql/_8aYOgEDz35BrBcBal1-_w/TweetDetail"
		timeNow   = uint32(55123456)
		randomNum = byte(0x42)
	)
	tid := ct.GenerateIDDeterministic(method, path, timeNow, randomNum)
	if strings.Contains(tid, "=") {
		t.Fatalf("expected unpadded base64 transaction id, got %q", tid)
	}

	raw, err := base64.RawStdEncoding.DecodeString(tid)
	if err != nil {
		t.Fatalf("decode transaction id: %v", err)
	}
	if len(raw) != 1+len(keyBytes)+4+16+1 {
		t.Fatalf("decoded length = %d, want %d", len(raw), 1+len(keyBytes)+4+16+1)
	}
	if raw[0] != randomNum {
		t.Fatalf("leading random byte = 0x%x, want 0x%x", raw[0], randomNum)
	}

	// Unmask XOR payload and verify keyBytes, little-endian timeNow, SHA-256 prefix, and trailing byte 3.
	unmasked := make([]byte, len(raw)-1)
	for i := range unmasked {
		unmasked[i] = raw[i+1] ^ randomNum
	}
	if !slices.Equal(unmasked[:len(keyBytes)], keyBytes) {
		t.Fatal("unmasked keyBytes mismatch")
	}
	wantHash := sha256.Sum256([]byte(fmt.Sprintf("%s!%s!%d%s%s", method, path, timeNow, txDefaultKeyword, ct.animationKey)))
	gotHash := unmasked[len(keyBytes)+4 : len(keyBytes)+4+16]
	if !slices.Equal(gotHash, wantHash[:16]) {
		t.Fatalf("unmasked hash prefix = %x, want %x", gotHash, wantHash[:16])
	}
	if unmasked[len(unmasked)-1] != txAdditionalRandomNumber {
		t.Fatalf("trailing byte = %d, want %d", unmasked[len(unmasked)-1], txAdditionalRandomNumber)
	}
}

func TestCookielessSingleTweet_SyndicationVideoGalleryShortLinkAndEmbedHost(t *testing.T) {
	var (
		tcoSawCookie  atomic.Bool
		syndSawCookie atomic.Bool
		fxtwitterHits atomic.Int32
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		switch {
		case strings.Contains(origHost, "fxtwitter"):
			fxtwitterHits.Add(1)
			w.WriteHeader(http.StatusInternalServerError)

		case origHost == "t.co" && r.URL.Path == "/ShortVid1":
			if r.Header.Get("Cookie") != "" {
				tcoSawCookie.Store(true)
			}
			http.Redirect(w, r, "https://x.com/matchach/status/1855589540905590962", http.StatusFound)

		case origHost == "cdn.syndication.twimg.com" && r.URL.Path == "/tweet-result":
			if r.Header.Get("Cookie") != "" {
				syndSawCookie.Store(true)
			}
			id := r.URL.Query().Get("id")
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			switch id {
			case "1855589540905590962":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"__typename":         "Tweet",
					"id_str":             "1855589540905590962",
					"text":               "无水印双码率测试视频 #OmniClip https://t.co/mediaPic",
					"created_at":         "2025-05-18T12:00:00.000Z",
					"favorite_count":     2048,
					"conversation_count": 64,
					"user": map[string]any{
						"id_str":                  "10001",
						"name":                    "抹茶",
						"screen_name":             "matchach",
						"profile_image_url_https": "https://pbs.twimg.com/profile_images/1/ava_normal.jpg",
					},
					"entities": map[string]any{
						"hashtags": []map[string]any{{"text": "OmniClip"}},
					},
					"mediaDetails": []map[string]any{
						{
							"id_str":          "9001",
							"type":            "video",
							"media_url_https": "https://pbs.twimg.com/ext_tw_video_thumb/9001/pu/img/cover.jpg",
							"original_info":   map[string]any{"width": 1920, "height": 1080},
							"video_info": map[string]any{
								"duration_millis": 15400,
								"variants": []map[string]any{
									{
										"content_type": "application/x-mpegURL",
										"url":          "https://video.twimg.com/ext_tw_video/9001/pu/pl/master.m3u8",
									},
									{
										"bitrate":      2176000,
										"content_type": "video/mp4",
										"url":          "https://video.twimg.com/ext_tw_video/9001/pu/vid/avc1/1280x720/hd720.mp4",
									},
									{
										"bitrate":      8320000,
										"content_type": "video/mp4",
										"url":          "https://video.twimg.com/ext_tw_video/9001/pu/vid/avc1/1920x1080/hd1080.mp4",
									},
								},
							},
						},
					},
				})
			case "1855589540905590963":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"__typename": "Tweet",
					"id_str":     "1855589540905590963",
					"text":       "双图原画图集 https://t.co/picLink",
					"created_at": "2025-05-19T08:30:00.000Z",
					"user": map[string]any{
						"id_str":                  "10001",
						"name":                    "抹茶",
						"screen_name":             "matchach",
						"profile_image_url_https": "https://pbs.twimg.com/profile_images/1/ava_normal.png",
					},
					"mediaDetails": []map[string]any{
						{
							"id_str":          "9101",
							"type":            "photo",
							"media_url_https": "https://pbs.twimg.com/media/GaPhoto1.jpg",
							"original_info":   map[string]any{"width": 2048, "height": 2048},
						},
						{
							"id_str":          "9102",
							"type":            "photo",
							"media_url_https": "https://pbs.twimg.com/media/GaPhoto2.png",
							"original_info":   map[string]any{"width": 1600, "height": 900},
						},
					},
				})
			case "1855589540905590964":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"__typename": "TweetTombstone",
					"tombstone": map[string]any{
						"text": map[string]any{
							"text": "Age-restricted adult content. This content might not be appropriate for people under 18 years old. To view this media, you’ll need to log in to X.",
						},
					},
				})
			default:
				w.WriteHeader(http.StatusNotFound)
			}

		default:
			t.Errorf("unexpected upstream request: %s %s%s", r.Method, origHost, r.URL.RequestURI())
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	parser := New(httpxtest.NewHostRewriteClient(srv))

	// 1. Short link t.co -> default highest bitrate 1080p MP4
	resVid, err := parser.Parse(context.Background(), &registry.ParseRequest{
		URL: "https://t.co/ShortVid1",
	})
	if err != nil {
		t.Fatalf("Parse video via t.co failed: %v", err)
	}
	if resVid.Media == nil || resVid.Media.Type != contract.MediaTypeVideo {
		t.Fatalf("expected video MediaData, got %+v", resVid)
	}
	if resVid.Media.URL != "https://video.twimg.com/ext_tw_video/9001/pu/vid/avc1/1920x1080/hd1080.mp4" {
		t.Errorf("unexpected primary video URL: %q", resVid.Media.URL)
	}
	if resVid.Media.Quality != "1080p" || len(resVid.Media.VideoBackup) != 2 {
		t.Errorf("expected 1080p + 2 MP4 backups, got quality=%q backups=%d", resVid.Media.Quality, len(resVid.Media.VideoBackup))
	}
	if resVid.Media.Author.Avatar != "https://pbs.twimg.com/profile_images/1/ava_400x400.jpg" {
		t.Errorf("expected _400x400 upgraded avatar, got %q", resVid.Media.Author.Avatar)
	}
	if strings.Contains(resVid.Media.Desc, "t.co/mediaPic") {
		t.Errorf("expected trailing t.co stripped from desc, got %q", resVid.Media.Desc)
	}

	// 2. fxtwitter.com normalized to x.com with 0 fxtwitter hits + explicit quality=720p
	res720, err := parser.Parse(context.Background(), &registry.ParseRequest{
		URL:     "https://fxtwitter.com/matchach/status/1855589540905590962",
		Quality: "720p",
	})
	if err != nil {
		t.Fatalf("Parse fxtwitter 720p failed: %v", err)
	}
	if res720.Media.URL != "https://video.twimg.com/ext_tw_video/9001/pu/vid/avc1/1280x720/hd720.mp4" {
		t.Errorf("expected 720p variant URL, got %q", res720.Media.URL)
	}
	if fxtwitterHits.Load() != 0 {
		t.Errorf("expected 0 requests to fxtwitter.com, got %d", fxtwitterHits.Load())
	}

	// 3. Multi-image gallery with default `orig` and explicit `png` format
	resImgOrig, err := parser.Parse(context.Background(), &registry.ParseRequest{
		URL: "https://x.com/matchach/status/1855589540905590963",
	})
	if err != nil {
		t.Fatalf("Parse image orig failed: %v", err)
	}
	if resImgOrig.Media.Type != contract.MediaTypeImage || len(resImgOrig.Media.Images) != 2 {
		t.Fatalf("expected 2-image gallery, got %+v", resImgOrig.Media)
	}
	if resImgOrig.Media.Images[0] != "https://pbs.twimg.com/media/GaPhoto1.jpg?name=orig" {
		t.Errorf("unexpected orig image[0]: %q", resImgOrig.Media.Images[0])
	}

	resImgPNG, err := parser.Parse(context.Background(), &registry.ParseRequest{
		URL:    "https://x.com/matchach/status/1855589540905590963",
		Params: map[string]string{"image_format": "png"},
	})
	if err != nil {
		t.Fatalf("Parse image png failed: %v", err)
	}
	if resImgPNG.Media.Images[0] != "https://pbs.twimg.com/media/GaPhoto1.jpg?format=png&name=4096x4096" {
		t.Errorf("unexpected png image[0]: %q", resImgPNG.Media.Images[0])
	}

	// 4. Age-restricted tombstone without Cookie returns CodeUnauthorized (401)
	_, tombErr := parser.Parse(context.Background(), &registry.ParseRequest{
		URL: "https://x.com/matchach/status/1855589540905590964",
	})
	var appErr *contract.AppError
	if !errors.As(tombErr, &appErr) || appErr.Code != contract.CodeUnauthorized {
		t.Fatalf("expected CodeUnauthorized for age-restricted tweet without cookie, got %v", tombErr)
	}

	if tcoSawCookie.Load() || syndSawCookie.Load() {
		t.Fatalf("credentials leaked to t.co=%v or syndication=%v", tcoSawCookie.Load(), syndSawCookie.Load())
	}
}

func TestAuthenticatedGraphQL_TweetDetailComments404TIDRefreshTimelineAndSearch(t *testing.T) {
	keyBytes := make([]byte, 48)
	for i := range keyBytes {
		keyBytes[i] = byte((i*9 + 3) & 0xff)
	}
	homeHTML := buildMockHomeHTML(keyBytes, "cafe1234")
	ondemandJS := buildMockOndemandJS()

	var (
		ondemandSawCookie atomic.Bool
		homeSawCookie     atomic.Bool
		detailCalls       atomic.Int32
		profileCalls      atomic.Int32
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		cookie := r.Header.Get("Cookie")

		switch {
		case origHost == "x.com" && r.URL.Path == "/home":
			if strings.Contains(cookie, "auth_token=valid_tok") {
				homeSawCookie.Store(true)
			}
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte(homeHTML))

		case origHost == "abs.twimg.com" && r.URL.Path == "/responsive-web/client-web/ondemand.s.cafe1234a.js":
			if cookie != "" {
				ondemandSawCookie.Store(true)
			}
			w.Header().Set("Content-Type", "application/javascript")
			_, _ = w.Write([]byte(ondemandJS))

		case origHost == "x.com" && strings.HasSuffix(r.URL.Path, "/TweetDetail"):
			if r.Header.Get("X-Csrf-Token") != "valid_ct0" || r.Header.Get("X-Client-Transaction-Id") == "" {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			callNum := detailCalls.Add(1)
			// Simulate stale TID returning 404 on very first attempt so TransactionProvider refreshes & retries!
			if callNum == 1 {
				w.WriteHeader(http.StatusNotFound)
				return
			}

			var vars map[string]any
			_ = json.Unmarshal([]byte(r.URL.Query().Get("variables")), &vars)
			cursor, _ := vars["cursor"].(string)

			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			if cursor == "" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"data": map[string]any{
						"threaded_conversation_with_injections_v2": map[string]any{
							"instructions": []map[string]any{
								{
									"type": "TimelineAddEntries",
									"entries": []map[string]any{
										{
											"entryId": "tweet-1900000000000000001",
											"content": map[string]any{
												"itemContent": map[string]any{
													"tweet_results": map[string]any{
														"result": map[string]any{
															"__typename": "TweetWithVisibilityResults",
															"tweet": map[string]any{
																"rest_id": "1900000000000000001",
																"core": map[string]any{
																	"user_results": map[string]any{
																		"result": map[string]any{
																			"rest_id": "777",
																			"core":    map[string]any{"name": "长文作者", "screen_name": "longwriter"},
																			"avatar":  map[string]any{"image_url": "https://pbs.twimg.com/profile_images/777/pic_normal.jpg"},
																		},
																	},
																},
																"views": map[string]any{"count": "98765"},
																"note_tweet": map[string]any{
																	"note_tweet_results": map[string]any{
																		"result": map[string]any{"text": "这是完整的 NoteTweet 超长推文正文内容"},
																	},
																},
																"edit_control": map[string]any{
																	"editable_until_msecs": "1747573200000",
																},
																"legacy": map[string]any{
																	"id_str":         "1900000000000000001",
																	"full_text":      "截断短文本",
																	"favorite_count": 500,
																	"reply_count":    12,
																	"retweet_count":  30,
																	"quote_count":    5,
																	"bookmark_count": 88,
																	"extended_entities": map[string]any{
																		"media": []map[string]any{
																			{
																				"id_str":          "m1",
																				"type":            "photo",
																				"media_url_https": "https://pbs.twimg.com/media/NoteImg1.jpg",
																				"original_info":   map[string]any{"width": 1200, "height": 800},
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
										{
											"entryId": "conversationthread-101",
											"content": map[string]any{
												"items": []map[string]any{
													{
														"entryId": "conversationthread-101-tweet-201",
														"item": map[string]any{
															"itemContent": map[string]any{
																"tweet_results": map[string]any{
																	"result": map[string]any{
																		"rest_id": "201",
																		"core": map[string]any{
																			"user_results": map[string]any{
																				"result": map[string]any{
																					"legacy": map[string]any{"name": "评论员A", "screen_name": "replier_a"},
																				},
																			},
																		},
																		"legacy": map[string]any{
																			"created_at":     "Sun May 18 12:10:00 +0000 2025",
																			"full_text":      "一级评论带图 https://t.co/cmtpic",
																			"favorite_count": 19,
																			"extended_entities": map[string]any{
																				"media": []map[string]any{
																					{
																						"id_str":          "cm1",
																						"type":            "photo",
																						"media_url_https": "https://pbs.twimg.com/media/ReplyPic1.jpg",
																					},
																				},
																			},
																		},
																	},
																},
															},
														},
													},
													{
														"entryId": "conversationthread-101-tweet-202",
														"item": map[string]any{
															"itemContent": map[string]any{
																"tweet_results": map[string]any{
																	"result": map[string]any{
																		"rest_id": "202",
																		"core": map[string]any{
																			"user_results": map[string]any{
																				"result": map[string]any{
																					"legacy": map[string]any{"name": "回复者B", "screen_name": "replier_b"},
																				},
																			},
																		},
																		"legacy": map[string]any{
																			"created_at":     "Sun May 18 12:12:00 +0000 2025",
																			"full_text":      "二级楼中楼回复",
																			"favorite_count": 3,
																		},
																	},
																},
															},
														},
													},
												},
											},
										},
										{
											"entryId": "cursor-bottom-1",
											"content": map[string]any{
												"cursorType": "Bottom",
												"value":      "CURSOR_PAGE_2",
											},
										},
									},
								},
							},
						},
					},
				})
			} else {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"data": map[string]any{
						"threaded_conversation_with_injections_v2": map[string]any{
							"instructions": []map[string]any{
								{
									"type": "TimelineAddEntries",
									"entries": []map[string]any{
										{
											"entryId": "conversationthread-102",
											"content": map[string]any{
												"items": []map[string]any{
													{
														"entryId": "conversationthread-102-tweet-203",
														"item": map[string]any{
															"itemContent": map[string]any{
																"tweet_results": map[string]any{
																	"result": map[string]any{
																		"rest_id": "203",
																		"core": map[string]any{
																			"user_results": map[string]any{
																				"result": map[string]any{
																					"legacy": map[string]any{"name": "第二页评论C", "screen_name": "replier_c"},
																				},
																			},
																		},
																		"legacy": map[string]any{
																			"created_at": "Sun May 18 12:20:00 +0000 2025",
																			"full_text":  "第二页评论内容",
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
								{
									"type":      "TimelineTerminateTimeline",
									"direction": "Bottom",
								},
							},
						},
					},
				})
			}

		case origHost == "x.com" && strings.HasSuffix(r.URL.Path, "/UserByScreenName"):
			profileCalls.Add(1)
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{
					"user": map[string]any{
						"result": map[string]any{
							"rest_id": "88801",
							"core":    map[string]any{"name": "画师Matcha", "screen_name": "matchach"},
							"avatar":  map[string]any{"image_url": "https://pbs.twimg.com/profile_images/88801/m_normal.jpg"},
							"banner":  map[string]any{"image_url": "https://pbs.twimg.com/profile_banners/88801/1700000000"},
							"legacy": map[string]any{
								"statuses_count": 320,
								"media_count":    145,
								"description":    "Illustrator",
							},
						},
					},
				},
			})

		case origHost == "x.com" && strings.HasSuffix(r.URL.Path, "/UserMedia"):
			var vars map[string]any
			_ = json.Unmarshal([]byte(r.URL.Query().Get("variables")), &vars)
			cursor, _ := vars["cursor"].(string)

			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			if cursor == "" {
				// Page 1: TimelineAddEntries -> content.items
				_ = json.NewEncoder(w).Encode(map[string]any{
					"data": map[string]any{
						"user": map[string]any{
							"result": map[string]any{
								"timeline_v2": map[string]any{
									"timeline": map[string]any{
										"instructions": []map[string]any{
											{
												"type": "TimelineAddEntries",
												"entries": []map[string]any{
													{
														"entryId": "profile-grid-0",
														"content": map[string]any{
															"items": []map[string]any{
																{
																	"entryId": "profile-grid-0-tweet-3001",
																	"item": map[string]any{
																		"itemContent": map[string]any{
																			"tweet_results": map[string]any{
																				"result": map[string]any{
																					"rest_id": "3001",
																					"legacy": map[string]any{
																						"id_str":     "3001",
																						"created_at": "Sun May 18 10:00:00 +0000 2025",
																						"full_text":  "主页第一页作品",
																						"extended_entities": map[string]any{
																							"media": []map[string]any{
																								{"id_str": "pm1", "type": "photo", "media_url_https": "https://pbs.twimg.com/media/Grid1.jpg"},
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
													{
														"entryId": "cursor-bottom-grid1",
														"content": map[string]any{
															"cursorType": "Bottom",
															"value":      "GRID_CURSOR_2",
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
			} else {
				// Page 2: TimelineAddToModule -> moduleItems
				_ = json.NewEncoder(w).Encode(map[string]any{
					"data": map[string]any{
						"user": map[string]any{
							"result": map[string]any{
								"timeline_v2": map[string]any{
									"timeline": map[string]any{
										"instructions": []map[string]any{
											{
												"type": "TimelineAddToModule",
												"moduleItems": []map[string]any{
													{
														"entryId": "profile-grid-0-tweet-3002",
														"item": map[string]any{
															"itemContent": map[string]any{
																"tweet_results": map[string]any{
																	"result": map[string]any{
																		"rest_id": "3002",
																		"legacy": map[string]any{
																			"id_str":     "3002",
																			"created_at": "Sat May 17 10:00:00 +0000 2025",
																			"full_text":  "主页第二页作品",
																			"extended_entities": map[string]any{
																				"media": []map[string]any{
																					{"id_str": "pm2", "type": "photo", "media_url_https": "https://pbs.twimg.com/media/Grid2.jpg"},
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
											{
												"type":      "TimelineTerminateTimeline",
												"direction": "Bottom",
											},
										},
									},
								},
							},
						},
					},
				})
			}

		case origHost == "x.com" && strings.HasSuffix(r.URL.Path, "/SearchTimeline"):
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{
					"search_by_raw_query": map[string]any{
						"search_timeline": map[string]any{
							"timeline": map[string]any{
								"instructions": []map[string]any{
									{
										"type": "TimelineAddEntries",
										"entries": []map[string]any{
											{
												"entryId": "media-grid-0",
												"content": map[string]any{
													"items": []map[string]any{
														{
															"entryId": "media-grid-0-tweet-4001",
															"item": map[string]any{
																"itemContent": map[string]any{
																	"tweet_results": map[string]any{
																		"result": map[string]any{
																			"rest_id": "4001",
																			"core": map[string]any{
																				"user_results": map[string]any{
																					"result": map[string]any{
																						"legacy": map[string]any{"name": "TagUser", "screen_name": "tag_user"},
																					},
																				},
																			},
																			"legacy": map[string]any{
																				"id_str":     "4001",
																				"created_at": "Sun May 18 09:00:00 +0000 2025",
																				"full_text":  "#ヨルクラ 搜索结果",
																				"extended_entities": map[string]any{
																					"media": []map[string]any{
																						{"id_str": "sm1", "type": "photo", "media_url_https": "https://pbs.twimg.com/media/Search1.jpg"},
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
									{
										"type":      "TimelineTerminateTimeline",
										"direction": "Bottom",
									},
								},
							},
						},
					},
				},
			})

		default:
			t.Errorf("unexpected request: %s %s%s", r.Method, origHost, r.URL.RequestURI())
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	parser := New(httpxtest.NewHostRewriteClient(srv))
	cookie := "auth_token=valid_tok; ct0=valid_ct0"

	// 1. Single tweet via GraphQL TweetDetail with 404 TID refresh + 2-page comments & reply image
	resTweet, err := parser.Parse(context.Background(), &registry.ParseRequest{
		URL:    "https://x.com/longwriter/status/1900000000000000001",
		Cookie: cookie,
		Params: map[string]string{
			"include_comments":  "1",
			"comment_max_pages": "2",
		},
	})
	if err != nil {
		t.Fatalf("GraphQL TweetDetail parse failed: %v", err)
	}
	if resTweet.Media.Desc != "这是完整的 NoteTweet 超长推文正文内容" {
		t.Errorf("expected NoteTweet full text, got %q", resTweet.Media.Desc)
	}
	if resTweet.Media.CreateTime != 1747569600 {
		t.Errorf("expected edit_control timestamp 1747569600, got %d", resTweet.Media.CreateTime)
	}
	cmts, ok := resTweet.Media.Extra["comments"].([]douyin.CommentItem)
	if !ok || len(cmts) != 2 {
		t.Fatalf("expected 2 L1 comments across 2 pages, got %#v", resTweet.Media.Extra["comments"])
	}
	if len(cmts[0].SubComments) != 1 || cmts[0].SubComments[0].Content != "二级楼中楼回复" {
		t.Errorf("expected L2 sub-comment on first thread, got %+v", cmts[0].SubComments)
	}
	if len(cmts[0].MediaIDs) != 1 {
		t.Errorf("expected reply image media_id on comment 0, got %+v", cmts[0].MediaIDs)
	}
	st, ok := resTweet.Media.Extra["comment_status"].(douyin.CommentStatus)
	if !ok || !st.Loaded || st.PictureCount != 1 || st.CommentCount != 2 {
		t.Errorf("unexpected comment_status: %+v", st)
	}

	// 2. User timeline Page 1 (count=1 -> stops after page 1 with cursor GRID_CURSOR_2) & Page 2 (reusing user_id without extra UserByScreenName call!)
	resPage1, err := parser.Parse(context.Background(), &registry.ParseRequest{
		URL:    "https://x.com/matchach",
		Count:  1,
		Cookie: cookie,
	})
	if err != nil {
		t.Fatalf("User timeline page 1 failed: %v", err)
	}
	items1, ok := resPage1.CustomData.([]*contract.MediaData)
	if !ok || len(items1) != 1 {
		t.Fatalf("expected 1 item on page 1, got %#v", resPage1.CustomData)
	}
	pag1, _ := resPage1.ExtraFields["pagination"].(Pagination)
	if !pag1.HasMore || pag1.Cursor != "GRID_CURSOR_2" || pag1.Profile == nil || pag1.Profile.RestID != "88801" {
		t.Fatalf("unexpected page 1 pagination: %+v", pag1)
	}
	if profileCalls.Load() != 1 {
		t.Fatalf("expected 1 UserByScreenName call, got %d", profileCalls.Load())
	}

	resPage2, err := parser.Parse(context.Background(), &registry.ParseRequest{
		URL:    "https://x.com/matchach",
		Count:  1,
		Cookie: cookie,
		Params: map[string]string{
			"cursor":  pag1.Cursor,
			"user_id": pag1.UserID,
		},
	})
	if err != nil {
		t.Fatalf("User timeline page 2 failed: %v", err)
	}
	items2, _ := resPage2.CustomData.([]*contract.MediaData)
	if len(items2) != 1 || items2[0].Images[0] != "https://pbs.twimg.com/media/Grid2.jpg?name=orig" {
		t.Fatalf("unexpected page 2 items: %+v", items2)
	}
	if profileCalls.Load() != 1 {
		t.Errorf("page 2 with cached user_id should skip UserByScreenName, got %d calls", profileCalls.Load())
	}

	// 3. Profile mode returns avatar + banner as 3.0 image MediaData
	resProf, err := parser.Parse(context.Background(), &registry.ParseRequest{
		URL:    "https://x.com/matchach",
		Mode:   "profile",
		Cookie: cookie,
	})
	if err != nil || resProf.Media == nil || len(resProf.Media.Images) != 2 {
		t.Fatalf("profile mode expected 2 images (avatar + banner), got res=%+v err=%v", resProf, err)
	}

	// 4. Hashtag Search mode
	resSearch, err := parser.Parse(context.Background(), &registry.ParseRequest{
		RawText: "#ヨルクラ",
		Mode:    "search",
		Cookie:  cookie,
	})
	if err != nil {
		t.Fatalf("SearchTimeline failed: %v", err)
	}
	searchItems, _ := resSearch.CustomData.([]*contract.MediaData)
	if len(searchItems) != 1 || searchItems[0].Author.ID != "tag_user" {
		t.Fatalf("unexpected search items: %+v", searchItems)
	}

	if !homeSawCookie.Load() {
		t.Error("expected x.com/home to receive authenticated Cookie")
	}
	if ondemandSawCookie.Load() {
		t.Error("abs.twimg.com must NEVER receive authenticated Cookie")
	}
}

func TestXWebTransactionBundleChainAndGuestGraphQLFallback(t *testing.T) {
	xwebHomeHTML := `<!doctype html><html><head>` +
		`<meta name="twitter-site-verification" content="s/hBfmmFPpppAKg3X49FMV5y+Q2oZum9ZcZE45usxwgm5pSzd6bXo4k9OLLU2TaZ" />` +
		`<link rel="modulepreload" href="https://abs.twimg.com/x-web/x-web/entry-client-logged-in-c485892a5085c.js" />` +
		`</head><body>` +
		`<svg id="loading-x-anim-0"><path d="M0 0"/><path d="M 0 0 C 10 20 30 40 50 60 70 80 90 100 110C 12 22 32 42 52 62 72 82 92 102 112C 14 24 34 44 54 64 74 84 94 104 114C 16 26 36 46 56 66 76 86 96 106 116C 18 28 38 48 58 68 78 88 98 108 118C 20 30 40 50 60 70 80 90 100 110 120C 22 32 42 52 62 72 82 92 102 112 122C 24 34 44 54 64 74 84 94 104 114 124C 26 36 46 56 66 76 86 96 106 116 126C 28 38 48 58 68 78 88 98 108 118 128C 30 40 50 60 70 80 90 100 110 120 130C 32 42 52 62 72 82 92 102 112 122 132C 34 44 54 64 74 84 94 104 114 124 134C 36 46 56 66 76 86 96 106 116 126 136C 38 48 58 68 78 88 98 108 118 128 138C 40 50 60 70 80 90 100 110 120 130 140"/></svg>` +
		`<svg id="loading-x-anim-1"><path d="M0 0"/><path d="M 0 0 C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115"/></svg>` +
		`<svg id="loading-x-anim-2"><path d="M0 0"/><path d="M 0 0 C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120"/></svg>` +
		`<svg id="loading-x-anim-3"><path d="M0 0"/><path d="M 0 0 C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125"/></svg>` +
		`</body></html>`

	var absSawCookie atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		switch {
		case origHost == "cdn.syndication.twimg.com":
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"Forbidden."}`))

		case origHost == "api.x.com" && r.URL.Path == "/1.1/guest/activate.json":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"guest_token":"9988776655"}`))

		case origHost == "api.x.com" && strings.HasSuffix(r.URL.Path, "/TweetResultByRestId"):
			if r.Header.Get("X-Guest-Token") != "9988776655" {
				t.Errorf("missing X-Guest-Token header")
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{
					"tweetResult": map[string]any{
						"result": map[string]any{
							"__typename": "Tweet",
							"rest_id":    "200001",
							"core": map[string]any{
								"user_results": map[string]any{
									"result": map[string]any{
										"rest_id": "55",
										"core":    map[string]any{"name": "GuestAuthor", "screen_name": "guest_author"},
									},
								},
							},
							"legacy": map[string]any{
								"id_str":    "200001",
								"full_text": "Guest GraphQL 公开推文回退测试",
								"extended_entities": map[string]any{
									"media": []map[string]any{
										{"id_str": "gm1", "type": "photo", "media_url_https": "https://pbs.twimg.com/media/GuestPic.jpg"},
									},
								},
							},
						},
					},
				},
			})

		case origHost == "x.com" && r.URL.Path == "/home":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte(xwebHomeHTML))

		case origHost == "abs.twimg.com" && r.URL.Path == "/x-web/x-web/entry-client-logged-in-c485892a5085c.js":
			if r.Header.Get("Cookie") != "" {
				absSawCookie.Store(true)
			}
			_, _ = w.Write([]byte(`import{x}from"./assets/startup-dynamic-ca67ced801e31.js";`))

		case origHost == "abs.twimg.com" && r.URL.Path == "/x-web/x-web/assets/startup-dynamic-ca67ced801e31.js":
			if r.Header.Get("Cookie") != "" {
				absSawCookie.Store(true)
			}
			_, _ = w.Write([]byte(`function mc(){return R(()=>import("./ca0cb9d7eb5e3.js").then(e=>e.default()))}function fve(){i.set("x-client-transaction-id",r)}`))

		case origHost == "abs.twimg.com" && r.URL.Path == "/x-web/x-web/assets/ca0cb9d7eb5e3.js":
			if r.Header.Get("Cookie") != "" {
				absSawCookie.Store(true)
			}
			_, _ = w.Write([]byte(`function calc(e){return [parseInt(e[1],16),parseInt(e[7],16),parseInt(e[0],16),parseInt(e[18],16)]}`))

		default:
			t.Errorf("unexpected request: %s %s%s", r.Method, origHost, r.URL.RequestURI())
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	client := httpxtest.NewHostRewriteClient(srv)
	parser := New(client)

	// 1. Syndication 403 -> automatic cookieless Guest Token GraphQL upgrade
	resGuest, err := parser.Parse(context.Background(), &registry.ParseRequest{
		URL: "https://x.com/guest_author/status/200001",
	})
	if err != nil {
		t.Fatalf("cookieless Guest GraphQL fallback failed: %v", err)
	}
	if resGuest.Media == nil || resGuest.Media.Extra["source"] != "guest_graphql" {
		t.Fatalf("expected source=guest_graphql, got %+v", resGuest.Media)
	}

	// 2. 2026 x-web 3-hop bundle chain produces valid X-Client-Transaction-ID without leaking cookies to abs.twimg.com
	txID, err := parser.txProvider.GenerateID(
		context.Background(),
		AuthCredentials{CookieHeader: "auth_token=a; ct0=b", AuthToken: "a", CT0: "b", HasAuth: true},
		http.MethodGet,
		"https://x.com/i/api/graphql/_8aYOgEDz35BrBcBal1-_w/TweetDetail",
	)
	if err != nil || txID == "" {
		t.Fatalf("x-web GenerateID failed: id=%q err=%v", txID, err)
	}
	if absSawCookie.Load() {
		t.Fatal("abs.twimg.com x-web bundles must NEVER receive user cookies")
	}
}

func TestSelfLikesWithoutUsernameResolvesAccountFromCookie(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		switch {
		case origHost == "api.x.com" && r.URL.Path == "/1.1/account/settings.json":
			if !strings.Contains(r.Header.Get("Cookie"), "auth_token=my_tok") || r.Header.Get("X-Csrf-Token") != "my_ct0" {
				t.Errorf("missing auth headers on account/settings.json")
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"screen_name":"self_creator"}`))

		case origHost == "x.com" && strings.HasSuffix(r.URL.Path, "/UserByScreenName"):
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{
					"user": map[string]any{
						"result": map[string]any{
							"rest_id": "90909",
							"core":    map[string]any{"name": "本人账号", "screen_name": "self_creator"},
							"legacy":  map[string]any{"statuses_count": 50, "media_count": 12},
						},
					},
				},
			})

		case origHost == "x.com" && strings.HasSuffix(r.URL.Path, "/Likes"):
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{
					"user": map[string]any{
						"result": map[string]any{
							"timeline_v2": map[string]any{
								"timeline": map[string]any{
									"instructions": []map[string]any{
										{
											"type": "TimelineAddEntries",
											"entries": []map[string]any{
												{
													"entryId": "tweet-77701",
													"content": map[string]any{
														"itemContent": map[string]any{
															"tweet_results": map[string]any{
																"result": map[string]any{
																	"rest_id": "77701",
																	"core": map[string]any{
																		"user_results": map[string]any{
																			"result": map[string]any{
																				"core": map[string]any{"name": "他人推主", "screen_name": "other_artist"},
																			},
																		},
																	},
																	"legacy": map[string]any{
																		"id_str":    "77701",
																		"full_text": "点赞他人的插画作品",
																		"extended_entities": map[string]any{
																			"media": []map[string]any{
																				{"id_str": "lm1", "type": "photo", "media_url_https": "https://pbs.twimg.com/media/LikedPic.jpg"},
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
										{
											"type":      "TimelineTerminateTimeline",
											"direction": "Bottom",
										},
									},
								},
							},
						},
					},
				},
			})

		case origHost == "x.com" && r.URL.Path == "/home":
			w.WriteHeader(http.StatusNotFound)

		default:
			t.Errorf("unexpected request: %s %s%s", r.Method, origHost, r.URL.RequestURI())
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	parser := New(httpxtest.NewHostRewriteClient(srv))
	res, err := parser.Parse(context.Background(), &registry.ParseRequest{
		Mode:   "likes",
		Cookie: "auth_token=my_tok; ct0=my_ct0",
	})
	if err != nil {
		t.Fatalf("cookieless-username self likes failed: %v", err)
	}
	items, ok := res.CustomData.([]*contract.MediaData)
	if !ok || len(items) != 1 || items[0].Author.ID != "other_artist" {
		t.Fatalf("unexpected self likes items: %#v", res.CustomData)
	}
	pag, _ := res.ExtraFields["pagination"].(Pagination)
	if pag.ScreenName != "self_creator" || pag.UserID != "90909" {
		t.Fatalf("expected resolved self pagination, got %+v", pag)
	}
}

func TestRelayLikesQuery2026SchemaAndSelfCookie(t *testing.T) {
	xwebHTML := `<!doctype html><html><head>` +
		`<meta name="twitter-site-verification" content="s/hBfmmFPpppAKg3X49FMV5y+Q2oZum9ZcZE45usxwgm5pSzd6bXo4k9OLLU2TaZ" />` +
		`<link rel="modulepreload" href="https://abs.twimg.com/x-web/x-web/entry-client-logged-out-c485892a5085c.js" />` +
		`</head><body>` +
		`<svg id="loading-x-anim-0"><path d="M0 0"/><path d="M 0 0 C 10 20 30 40 50 60 70 80 90 100 110C 12 22 32 42 52 62 72 82 92 102 112C 14 24 34 44 54 64 74 84 94 104 114C 16 26 36 46 56 66 76 86 96 106 116C 18 28 38 48 58 68 78 88 98 108 118C 20 30 40 50 60 70 80 90 100 110 120C 22 32 42 52 62 72 82 92 102 112 122C 24 34 44 54 64 74 84 94 104 114 124C 26 36 46 56 66 76 86 96 106 116 126C 28 38 48 58 68 78 88 98 108 118 128C 30 40 50 60 70 80 90 100 110 120 130C 32 42 52 62 72 82 92 102 112 122 132C 34 44 54 64 74 84 94 104 114 124 134C 36 46 56 66 76 86 96 106 116 126 136C 38 48 58 68 78 88 98 108 118 128 138C 40 50 60 70 80 90 100 110 120 130 140"/></svg>` +
		`<svg id="loading-x-anim-1"><path d="M0 0"/><path d="M 0 0 C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115C 15 25 35 45 55 65 75 85 95 105 115"/></svg>` +
		`<svg id="loading-x-anim-2"><path d="M0 0"/><path d="M 0 0 C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120C 20 30 40 50 60 70 80 90 100 110 120"/></svg>` +
		`<svg id="loading-x-anim-3"><path d="M0 0"/><path d="M 0 0 C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125C 25 35 45 55 65 75 85 95 105 115 125"/></svg>` +
		`</body></html>`

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		switch {
		case origHost == "api.x.com" && r.URL.Path == "/1.1/account/settings.json":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"screen_name":"relay_me"}`))

		case origHost == "x.com" && strings.HasSuffix(r.URL.Path, "/UserByScreenName"):
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{
					"user": map[string]any{
						"result": map[string]any{
							"rest_id": "51515",
							"core":    map[string]any{"name": "Relay本人", "screen_name": "relay_me"},
							"avatar":  map[string]any{"image_url": "https://pbs.twimg.com/profile_images/1/me_normal.jpg"},
						},
					},
				},
			})

		case origHost == "x.com" && r.URL.Path == "/home":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte(xwebHTML))

		case origHost == "abs.twimg.com" && r.URL.Path == "/x-web/x-web/entry-client-logged-out-c485892a5085c.js":
			w.Header().Set("Content-Type", "application/javascript")
			_, _ = w.Write([]byte(`const d = "/assets/startup-dynamic-ca67ced801e31.js";`))

		case origHost == "abs.twimg.com" && r.URL.Path == "/x-web/x-web/assets/startup-dynamic-ca67ced801e31.js":
			w.Header().Set("Content-Type", "application/javascript")
			_, _ = w.Write([]byte(`function loadTx(){return import("./ced99f24aae09.js").then(e=>e.default())}`))

		case origHost == "abs.twimg.com" && r.URL.Path == "/x-web/x-web/assets/ced99f24aae09.js":
			w.Header().Set("Content-Type", "application/javascript")
			_, _ = w.Write([]byte(`function calc(e){return [parseInt(e[1],16),parseInt(e[7],16),parseInt(e[0],16),parseInt(e[18],16)]}`))

		case origHost == "api.x.com" && r.URL.Path == "/graphql/zlvSW7pprB4SChkzna6-qA/likesQuery":
			if r.Header.Get("X-Client-Transaction-Id") == "" {
				t.Errorf("expected X-Client-Transaction-Id on Relay likesQuery")
			}
			if r.URL.Query().Get("features") != "" {
				t.Errorf("Relay likesQuery must omit features query param, got %q", r.URL.Query().Get("features"))
			}
			if !strings.Contains(r.URL.Query().Get("variables"), `"userId":"51515"`) {
				t.Errorf("expected userId 51515 in Relay variables, got %s", r.URL.Query().Get("variables"))
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{
					"user_result_by_rest_id": map[string]any{
						"result": map[string]any{
							"__typename": "User",
							"favorites_by_time_timeline_v2": map[string]any{
								"timeline": map[string]any{
									"instructions": []map[string]any{
										{
											"__typename": "TimelineAddEntries",
											"entries": []map[string]any{
												{
													"entry_id": "tweet-88801",
													"content": map[string]any{
														"itemContent": map[string]any{
															"tweet_results": map[string]any{
																"result": map[string]any{
																	"__typename": "TweetWithVisibilityResults",
																	"tweet": map[string]any{
																		"rest_id": "88801",
																		"core": map[string]any{
																			"user_results": map[string]any{
																				"result": map[string]any{
																					"rest_id": "333",
																					"core":    map[string]any{"name": "Relay作者", "screen_name": "relay_artist"},
																				},
																			},
																		},
																		"details": map[string]any{
																			"created_at_ms":    int64(1760000000000),
																			"full_text":        "2026 Relay 喜欢视频 https://t.co/xyz",
																			"hashtag_entities": []map[string]any{{"text": "Relay2026"}},
																		},
																		"counts": map[string]any{
																			"favorite_count": 1280,
																			"reply_count":    42,
																		},
																		"legacy": map[string]any{
																			"entities": map[string]any{
																				"media": []map[string]any{
																					{"expanded_url": "https://x.com/relay_artist/status/88801/video/1"},
																				},
																			},
																		},
																		"media_entities2": []map[string]any{
																			{
																				"id_str":          "m888",
																				"type":            "video",
																				"media_url_https": "https://pbs.twimg.com/ext_tw_video_thumb/888/pu/img/thumb.jpg",
																				"original_info":   map[string]any{"width": 1080, "height": 1920},
																				"video_info": map[string]any{
																					"duration_millis": 15000,
																					"variants": []map[string]any{
																						{
																							"bitrate":      8000000,
																							"content_type": "video/mp4",
																							"url":          "https://video.twimg.com/ext_tw_video/888/pu/vid/avc1/1080x1920/clip.mp4",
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
												{
													"entry_id": "cursor-bottom-888",
													"content": map[string]any{
														"__typename":  "TimelineTimelineCursor",
														"cursor_type": "Bottom",
														"value":       "DAABCgABRelayNextCursor",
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
			t.Errorf("unexpected request: %s %s%s", r.Method, origHost, r.URL.RequestURI())
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	parser := New(httpxtest.NewHostRewriteClient(srv))
	res, err := parser.Parse(context.Background(), &registry.ParseRequest{
		URL:    "https://x.com/i/history/likes",
		Count:  1,
		Cookie: "auth_token=relay_tok; ct0=relay_ct0",
	})
	if err != nil {
		t.Fatalf("Relay 2026 likesQuery failed: %v", err)
	}
	items, ok := res.CustomData.([]*contract.MediaData)
	if !ok || len(items) != 1 {
		t.Fatalf("expected 1 liked video from Relay likesQuery, got %#v", res.CustomData)
	}
	got := items[0]
	if got.Type != contract.MediaTypeVideo || got.Author.ID != "relay_artist" || got.Desc != "2026 Relay 喜欢视频" {
		t.Fatalf("unexpected Relay liked MediaData: %+v", got)
	}
	if !strings.Contains(got.URL, "1080x1920/clip.mp4") {
		t.Fatalf("expected 1080p MP4 from media_entities2, got %q", got.URL)
	}
	pag, _ := res.ExtraFields["pagination"].(Pagination)
	if !pag.HasMore || pag.Cursor != "DAABCgABRelayNextCursor" || pag.ScreenName != "relay_me" {
		t.Fatalf("unexpected Relay pagination: %+v", pag)
	}
}
