package assets

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"context"
	"encoding/binary"
	"encoding/json"
	"encoding/xml"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/ZyphrZero/omniclip/internal/httpx/httpxtest"
)

// --- Filename Template & Path Sanitizer Tests ---

func TestRenderFilename_OptionalSegmentsAndVars(t *testing.T) {
	tests := []struct {
		name string
		tmpl string
		vars TemplateVars
		want string
	}{
		{
			name: "default single part with empty part drops optional page segment",
			tmpl: DefaultFilenameTemplate,
			vars: TemplateVars{
				Title:      "Go 1.27 并发实战",
				Part:       "",
				BVID:       "BV1xx411c7mD",
				Page:       1,
				TotalPages: 1,
				Quality:    "1080p",
			},
			want: "Go 1.27 并发实战_BV1xx411c7mD_1080p",
		},
		{
			name: "default single part with identical part drops optional page segment",
			tmpl: DefaultFilenameTemplate,
			vars: TemplateVars{
				Title:      "单P视频",
				Part:       "单P视频",
				BVID:       "BV1xx411c7mD",
				Page:       1,
				TotalPages: 1,
				Quality:    "4K",
			},
			want: "单P视频_BV1xx411c7mD_4K",
		},
		{
			name: "default multi-P keeps page and part",
			tmpl: DefaultFilenameTemplate,
			vars: TemplateVars{
				Title:      "系统设计课",
				Part:       "第一章 缓存",
				BVID:       "BV1ab411c7xy",
				Page:       2,
				TotalPages: 5,
				Quality:    "1080p60",
			},
			want: "系统设计课_P2_第一章 缓存_BV1ab411c7xy_1080p60",
		},
		{
			name: "default multi-P with empty part keeps P2 cleanly without double underscore",
			tmpl: DefaultFilenameTemplate,
			vars: TemplateVars{
				Title:      "合集课程",
				Part:       "",
				BVID:       "BV1ab411c7xy",
				Page:       2,
				TotalPages: 4,
				Quality:    "1080p",
			},
			want: "合集课程_P2_BV1ab411c7xy_1080p",
		},
		{
			name: "explicit page outside optional works even on single page",
			tmpl: "P{page:02d}_{title}_{author}_{publish_date}_{codec}",
			vars: TemplateVars{
				Title:       "测试",
				Page:        1,
				TotalPages:  1,
				Author:      "UP主",
				PublishDate: "2026-04-01",
				Codec:       "h265",
			},
			want: "P01_测试_UP主_2026-04-01_h265",
		},
		{
			name: "optional index and series omitted when zero/empty",
			tmpl: "<{index:03d}_><{series_title}_>{title}<_ep{epid}><_ss{ssid}>",
			vars: TemplateVars{
				Title: "独立作品",
				Index: 0,
				EPID:  "0",
				SSID:  "",
			},
			want: "独立作品",
		},
		{
			name: "optional index and series rendered when non-empty",
			tmpl: "<{index:03d}_><{series_title}_>{title}<_ep{epid}>",
			vars: TemplateVars{
				Title:       "第一集",
				SeriesTitle: "番剧名",
				Index:       7,
				EPID:        "123456",
			},
			want: "007_番剧名_第一集_ep123456",
		},
		{
			name: "angle brackets in variable value cannot inject optional syntax",
			tmpl: "{title}_{bvid}",
			vars: TemplateVars{
				Title: "A<{empty}>B",
				BVID:  "BV1xx411c7mD",
			},
			want: "A_{empty}_B_BV1xx411c7mD",
		},
		{
			name: "trailing empty fields do not leave dangling underscores",
			tmpl: "{title}_{bvid}_{quality}_{codec}",
			vars: TemplateVars{
				Title: "Demo",
				BVID:  "BV1xx411c7mD",
			},
			want: "Demo_BV1xx411c7mD",
		},
		{
			name: "all empty vars falls back to bilibili_video",
			tmpl: "{title}<_P{page}_{part}>",
			vars: TemplateVars{},
			want: FallbackFilename,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := RenderFilename(tc.tmpl, tc.vars)
			if got != tc.want {
				t.Fatalf("RenderFilename(%q) = %q, want %q", tc.tmpl, got, tc.want)
			}
		})
	}
}

func TestSanitizePathSegment_SecurityAndBounds(t *testing.T) {
	// Path traversal neutralization.
	trav := SanitizePathSegment("../../etc/passwd")
	if strings.Contains(trav, "..") || strings.ContainsAny(trav, `/\`) {
		t.Fatalf("traversal characters survived sanitization: %q", trav)
	}
	if SanitizePathSegment("..") != "" || SanitizePathSegment("...") != "" || SanitizePathSegment("   . . ") != "" {
		t.Fatalf("dot/space-only segments must sanitize to empty")
	}

	// Illegal characters and control chars.
	dirty := "a/b\\c:d*e?f\"g<h>i|j\x00\x07\nk"
	clean := SanitizePathSegment(dirty)
	if strings.ContainsAny(clean, `/\:*?"<>|`+"\x00\x07\n") {
		t.Fatalf("forbidden characters survived sanitization: %q", clean)
	}

	// Windows reserved device names (case-insensitive, with or without extension).
	for _, reserved := range []string{"CON", "con", "prn.txt", "AUX", "nul.mp4", "COM1", "com9.ass", "LPT1", "lpt9"} {
		got := SanitizePathSegment(reserved)
		if !strings.HasPrefix(got, "_") {
			t.Fatalf("expected Windows reserved name %q to be prefixed with '_', got %q", reserved, got)
		}
		if RenderFilename("{title}", TemplateVars{Title: reserved}) != got {
			t.Fatalf("RenderFilename failed to neutralize reserved name %q", reserved)
		}
	}

	// UTF-8 rune cap without splitting multibyte characters.
	longTitle := strings.Repeat("哔", 200)
	capped := SanitizePathSegment(longTitle)
	if !utf8.ValidString(capped) {
		t.Fatalf("truncated string is not valid UTF-8")
	}
	if utf8.RuneCountInString(capped) != MaxFilenameRunes {
		t.Fatalf("expected %d runes, got %d", MaxFilenameRunes, utf8.RuneCountInString(capped))
	}
}

// --- Player v2 Subtitles & Chapters Tests ---

func TestFetchPlayerV2_AndSubtitleFormatters(t *testing.T) {
	var seenPlayerCookie string
	var seenSubCookie string
	var seenWBIQuery url.Values

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		switch {
		case origHost == "api.bilibili.com" && r.URL.Path == "/x/player/wbi/v2":
			seenPlayerCookie = r.Header.Get("Cookie")
			seenWBIQuery = r.URL.Query()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"code": 0,
				"message": "0",
				"data": {
					"subtitle": {
						"subtitles": [
							{
								"id": 1001,
								"lan": "ai-zh",
								"lan_doc": "中文（自动生成）",
								"subtitle_url": "//aisubtitle.hdslb.com/bfs/ai_subtitle/demo.json?auth=ok",
								"type": 1,
								"ai_type": 1
							},
							{
								"id": 1002,
								"lan": "en-US",
								"lan_doc": "English",
								"subtitle_url": "http://aisubtitle.hdslb.com/bfs/subtitle/en.json"
							}
						]
					},
					"view_points": [
						{"content": "开场白", "from": 0, "to": 35.5},
						{"content": "核心架构 = 1; #2", "from": 35.5, "to": 0},
						{"content": "总结", "from": 120, "to": 180}
					]
				}
			}`))
		case origHost == "aisubtitle.hdslb.com" && r.URL.Path == "/bfs/ai_subtitle/demo.json":
			seenSubCookie = r.Header.Get("Cookie")
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"body": [
					{"from": 0.5, "to": 2.75, "location": 2, "content": "你好，世界"},
					{"from": 3.0, "to": 5.125, "location": 2, "content": "第一行\n第二行 {tag}"}
				]
			}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	client := httpxtest.NewHostRewriteClient(srv)
	signWBI := func(_ context.Context, params url.Values, _ string) (url.Values, error) {
		cloned := url.Values{}
		for k, v := range params {
			cloned[k] = append([]string(nil), v...)
		}
		cloned.Set("wts", "1700000000")
		cloned.Set("w_rid", "deadbeef0123456789abcdef01234567")
		return cloned, nil
	}

	data, err := FetchPlayerV2(context.Background(), client, PlayerV2Request{
		BVID:   "BV1xx411c7mD",
		CID:    987654,
		Cookie: "SESSDATA=secret_token; buvid3=test",
	}, signWBI)
	if err != nil {
		t.Fatalf("FetchPlayerV2 failed: %v", err)
	}

	if seenPlayerCookie != "SESSDATA=secret_token; buvid3=test" {
		t.Fatalf("expected Cookie on api.bilibili.com, got %q", seenPlayerCookie)
	}
	if seenWBIQuery.Get("w_rid") != "deadbeef0123456789abcdef01234567" || seenWBIQuery.Get("bvid") != "BV1xx411c7mD" {
		t.Fatalf("unexpected player/v2 query: %v", seenWBIQuery)
	}
	if len(data.Subtitles) != 2 {
		t.Fatalf("expected 2 subtitle tracks, got %d", len(data.Subtitles))
	}
	if data.Subtitles[0].URL != "https://aisubtitle.hdslb.com/bfs/ai_subtitle/demo.json?auth=ok" || !data.Subtitles[0].IsAI {
		t.Fatalf("unexpected first subtitle track: %+v", data.Subtitles[0])
	}
	if data.Subtitles[1].URL != "https://aisubtitle.hdslb.com/bfs/subtitle/en.json" || data.Subtitles[1].IsAI {
		t.Fatalf("unexpected second subtitle track: %+v", data.Subtitles[1])
	}
	if SubtitleISO639_2("ai-zh") != "chi" || SubtitleISO639_2("en-US") != "eng" {
		t.Fatalf("unexpected ISO 639-2 mapping")
	}

	if len(data.Chapters) != 3 {
		t.Fatalf("expected 3 chapters, got %d: %+v", len(data.Chapters), data.Chapters)
	}
	if data.Chapters[1].EndSec != 120 {
		t.Fatalf("expected chapter[1] fallback end=120, got %v", data.Chapters[1].EndSec)
	}

	// Download subtitle JSON and assert NO cookies leak to CDN host.
	cues, err := DownloadSubtitleJSON(context.Background(), client, data.Subtitles[0].URL)
	if err != nil {
		t.Fatalf("DownloadSubtitleJSON failed: %v", err)
	}
	if seenSubCookie != "" {
		t.Fatalf("security violation: cookies leaked to subtitle CDN host: %q", seenSubCookie)
	}
	if len(cues) != 2 || cues[0].Content != "你好，世界" {
		t.Fatalf("unexpected subtitle cues: %+v", cues)
	}

	// SRT formatting.
	srt := FormatSRT(cues)
	if !strings.Contains(srt, "00:00:00,500 --> 00:00:02,750\n你好，世界") {
		t.Fatalf("unexpected SRT output:\n%s", srt)
	}
	if !strings.Contains(srt, "2\n00:00:03,000 --> 00:00:05,125\n第一行\n第二行 {tag}") {
		t.Fatalf("unexpected second SRT cue:\n%s", srt)
	}

	// ASS formatting (5.125s = 5125ms -> 0:00:05.12 centisecond precision).
	ass := FormatASS(cues, 1920, 1080)
	if !strings.Contains(ass, "PlayResX: 1920\nPlayResY: 1080") {
		t.Fatalf("missing ASS resolution header:\n%s", ass)
	}
	if !strings.Contains(ass, `Dialogue: 0,0:00:03.00,0:00:05.12,Default,,0,0,0,,第一行\N第二行 \{tag\}`) {
		t.Fatalf("unexpected ASS dialogue escaping:\n%s", ass)
	}

	// JSON formatting round-trip.
	subJSON, err := FormatSubtitleJSON(cues)
	if err != nil {
		t.Fatalf("FormatSubtitleJSON failed: %v", err)
	}
	var roundTrip struct {
		Body []SubtitleCue `json:"body"`
	}
	if err := json.Unmarshal(subJSON, &roundTrip); err != nil || len(roundTrip.Body) != 2 {
		t.Fatalf("subtitle JSON round-trip failed: err=%v body=%+v", err, roundTrip.Body)
	}
}

func TestFetchPlayerV2_RiskControlAndAIDEPID(t *testing.T) {
	var seenQuery url.Values
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenQuery = r.URL.Query()
		if r.URL.Query().Get("cid") == "412" {
			http.Error(w, "risk", http.StatusPreconditionFailed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"code":0,"data":{"subtitle":{"subtitles":[]},"view_points":[]}}`))
	}))
	defer srv.Close()

	client := httpxtest.NewHostRewriteClient(srv)
	if _, err := FetchPlayerV2(context.Background(), client, PlayerV2Request{AID: 100, CID: 200, EPID: 300}, nil); err != nil {
		t.Fatalf("FetchPlayerV2(aid/epid) failed: %v", err)
	}
	if seenQuery.Get("aid") != "100" || seenQuery.Get("ep_id") != "300" {
		t.Fatalf("expected aid=100 & ep_id=300, got %v", seenQuery)
	}
	if _, err := FetchPlayerV2(context.Background(), client, PlayerV2Request{BVID: "BV1xx411c7mD", CID: 412}, nil); err == nil {
		t.Fatalf("expected 412 error")
	}
}

// --- Danmaku Protobuf Wire Decoder, XML Fallback & Converters Tests ---

func encodeTestVarintField(buf *bytes.Buffer, fieldNum uint64, val uint64) {
	var tmp [binary.MaxVarintLen64]byte
	n := binary.PutUvarint(tmp[:], (fieldNum<<3)|0)
	buf.Write(tmp[:n])
	n = binary.PutUvarint(tmp[:], val)
	buf.Write(tmp[:n])
}

func encodeTestBytesField(buf *bytes.Buffer, fieldNum uint64, data []byte) {
	var tmp [binary.MaxVarintLen64]byte
	n := binary.PutUvarint(tmp[:], (fieldNum<<3)|2)
	buf.Write(tmp[:n])
	n = binary.PutUvarint(tmp[:], uint64(len(data)))
	buf.Write(tmp[:n])
	buf.Write(data)
}

func encodeTestFixed64Field(buf *bytes.Buffer, fieldNum uint64, val uint64) {
	var tmp [binary.MaxVarintLen64]byte
	n := binary.PutUvarint(tmp[:], (fieldNum<<3)|1)
	buf.Write(tmp[:n])
	var raw [8]byte
	binary.LittleEndian.PutUint64(raw[:], val)
	buf.Write(raw[:])
}

func encodeTestFixed32Field(buf *bytes.Buffer, fieldNum uint64, val uint32) {
	var tmp [binary.MaxVarintLen64]byte
	n := binary.PutUvarint(tmp[:], (fieldNum<<3)|5)
	buf.Write(tmp[:n])
	var raw [4]byte
	binary.LittleEndian.PutUint32(raw[:], val)
	buf.Write(raw[:])
}

func buildTestDmSegReply(elems []DanmakuElem) []byte {
	var reply bytes.Buffer
	for _, e := range elems {
		var elemBuf bytes.Buffer
		encodeTestVarintField(&elemBuf, 1, uint64(e.ID))
		encodeTestVarintField(&elemBuf, 2, uint64(e.Progress))
		encodeTestVarintField(&elemBuf, 3, uint64(e.Mode))
		encodeTestVarintField(&elemBuf, 4, uint64(e.FontSize))
		encodeTestVarintField(&elemBuf, 5, uint64(e.Color))
		encodeTestBytesField(&elemBuf, 6, []byte(e.MidHash))
		encodeTestBytesField(&elemBuf, 7, []byte(e.Content))
		encodeTestVarintField(&elemBuf, 8, uint64(e.CTime))
		encodeTestVarintField(&elemBuf, 9, uint64(e.Weight))
		// Unknown fields (fixed32, fixed64, string) to verify skipping works cleanly.
		encodeTestFixed32Field(&elemBuf, 29, 0x12345678)
		encodeTestFixed64Field(&elemBuf, 30, 0xCAFEBABEDEADBEEF)
		encodeTestBytesField(&elemBuf, 22, []byte("anim_payload"))
		encodeTestVarintField(&elemBuf, 11, uint64(e.Pool))
		encodeTestBytesField(&elemBuf, 12, []byte(e.IDStr))

		encodeTestBytesField(&reply, 1, elemBuf.Bytes())
	}
	// Extra unknown top-level fields on DmSegMobileReply (state=2, ai_flag=3).
	encodeTestVarintField(&reply, 2, 0)
	encodeTestBytesField(&reply, 3, []byte{0x08, 0x01})
	return reply.Bytes()
}

func TestDecodeDmSegMobileReply_ValidAndMalformed(t *testing.T) {
	input := []DanmakuElem{
		{
			ID:       900000000012345,
			Progress: 12345,
			Mode:     1,
			FontSize: 25,
			Color:    0xFF0000,
			MidHash:  "a1b2c3d4",
			Content:  "前方高能！<test> & ok",
			CTime:    1700000001,
			Weight:   8,
			Pool:     0,
			IDStr:    "900000000012345",
		},
		{
			ID:       900000000012346,
			Progress: 25000,
			Mode:     5,
			FontSize: 25,
			Color:    0x00FF00,
			MidHash:  "deadbeef",
			Content:  "顶部弹幕",
			CTime:    1700000002,
			Weight:   5,
			Pool:     1,
			IDStr:    "900000000012346",
		},
	}

	wire := buildTestDmSegReply(input)
	decoded, err := DecodeDmSegMobileReply(wire)
	if err != nil {
		t.Fatalf("DecodeDmSegMobileReply failed: %v", err)
	}
	if len(decoded) != 2 {
		t.Fatalf("expected 2 elems, got %d", len(decoded))
	}
	for i := range input {
		if decoded[i] != input[i] {
			t.Fatalf("elem[%d] mismatch:\ngot:  %+v\nwant: %+v", i, decoded[i], input[i])
		}
	}

	// Malformed inputs must fail cleanly without panicking.
	malformedCases := [][]byte{
		{0x00},                         // field number 0
		{0x0A, 0xFF, 0xFF, 0x7F},       // length exceeds remaining bytes
		{0x0A, 0x05, 0x08, 0x01},       // truncated nested message
		{0x09, 0x01, 0x02},             // truncated fixed64
		{0x0D, 0x01, 0x02},             // truncated fixed32
		{0x0B},                         // unsupported wire type 3 (SGROUP)
		{0x80, 0x80, 0x80, 0x80, 0x80}, // truncated varint
	}
	for idx, bad := range malformedCases {
		if _, err := DecodeDmSegMobileReply(bad); err == nil {
			t.Fatalf("malformedCase[%d] unexpectedly succeeded", idx)
		}
	}
}

func TestDanmakuXML_RoundTripAndCompression_AndASS(t *testing.T) {
	elems := []DanmakuElem{
		{
			ID:       101,
			Progress: 1500,
			Mode:     1,
			FontSize: 25,
			Color:    0xFF0080,
			MidHash:  "u1",
			Content:  "滚动弹幕 <1> & \"2\"",
			CTime:    1700000100,
			Weight:   7,
			IDStr:    "101",
		},
		{
			ID:       102,
			Progress: 1500,
			Mode:     1,
			FontSize: 25,
			Color:    0xFFFFFF,
			MidHash:  "u2",
			Content:  "同时间第二条滚动弹幕",
			CTime:    1700000101,
			Weight:   6,
			IDStr:    "102",
		},
		{
			ID:       103,
			Progress: 2000,
			Mode:     5,
			FontSize: 25,
			Color:    0x00FF00,
			MidHash:  "u3",
			Content:  "顶部弹幕",
			CTime:    1700000102,
			IDStr:    "103",
		},
		{
			ID:       104,
			Progress: 2500,
			Mode:     4,
			FontSize: 25,
			Color:    0x0000FF,
			MidHash:  "u4",
			Content:  "底部弹幕 {inject}",
			CTime:    1700000103,
			IDStr:    "104",
		},
	}

	xmlBytes, err := FormatDanmakuXML(555666, elems)
	if err != nil {
		t.Fatalf("FormatDanmakuXML failed: %v", err)
	}
	if !strings.Contains(string(xmlBytes), "<chatid>555666</chatid>") {
		t.Fatalf("missing chatid in xml:\n%s", string(xmlBytes))
	}

	// Plain XML round-trip.
	parsed, err := ParseDanmakuXML(xmlBytes)
	if err != nil {
		t.Fatalf("ParseDanmakuXML(plain) failed: %v", err)
	}
	if len(parsed) != len(elems) || parsed[0].Content != elems[0].Content || parsed[0].Progress != 1500 {
		t.Fatalf("XML roundtrip mismatch: %+v", parsed)
	}

	// Raw RFC 1951 deflate round-trip (matches comment.bilibili.com/{cid}.xml).
	var flateBuf bytes.Buffer
	fw, err := flate.NewWriter(&flateBuf, flate.DefaultCompression)
	if err != nil {
		t.Fatalf("flate.NewWriter failed: %v", err)
	}
	_, _ = fw.Write(xmlBytes)
	_ = fw.Close()

	parsedDeflate, err := ParseDanmakuXML(flateBuf.Bytes())
	if err != nil {
		t.Fatalf("ParseDanmakuXML(deflate) failed: %v", err)
	}
	if len(parsedDeflate) != len(elems) {
		t.Fatalf("deflate XML parse count=%d, want %d", len(parsedDeflate), len(elems))
	}

	// Gzip round-trip.
	var gzBuf bytes.Buffer
	gw := gzip.NewWriter(&gzBuf)
	_, _ = gw.Write(xmlBytes)
	_ = gw.Close()

	parsedGzip, err := ParseDanmakuXML(gzBuf.Bytes())
	if err != nil {
		t.Fatalf("ParseDanmakuXML(gzip) failed: %v", err)
	}
	if len(parsedGzip) != len(elems) {
		t.Fatalf("gzip XML parse count=%d, want %d", len(parsedGzip), len(elems))
	}

	// ASS conversion with collision placement and BGR color encoding.
	ass := FormatDanmakuASS(elems, 1280, 720)
	if !strings.Contains(ass, `\move(1280,0,`) {
		t.Fatalf("expected first scrolling danmaku on row 0:\n%s", ass)
	}
	// Second scrolling danmaku at identical timestamp must be placed on row 1 (y = 42 for 720p fontSize=36+6).
	if !strings.Contains(ass, `\move(1280,42,`) {
		t.Fatalf("expected collision-avoided second scrolling danmaku on row 1 (y=42):\n%s", ass)
	}
	// RGB 0xFF0080 -> BGR 0x8000FF.
	if !strings.Contains(ass, `\c&H8000FF&`) {
		t.Fatalf("expected BGR color conversion for 0xFF0080:\n%s", ass)
	}
	// Top and bottom alignments + escaped braces.
	if !strings.Contains(ass, `\an8\pos(640,0)`) || !strings.Contains(ass, `\an2\pos(640,720)`) {
		t.Fatalf("expected top/bottom static positioning:\n%s", ass)
	}
	if !strings.Contains(ass, `底部弹幕 \{inject\}`) {
		t.Fatalf("expected escaped ASS braces in danmaku text:\n%s", ass)
	}
}

func TestFetchDanmaku_ProtobufSegmentsAndXMLFallback(t *testing.T) {
	t.Run("multi-segment protobuf fetch with dedup and sort", func(t *testing.T) {
		var segmentsRequested []string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get(httpxtest.HeaderOriginalHost) == "api.bilibili.com" && r.URL.Path == "/x/v2/dm/wbi/web/seg.so" {
				seg := r.URL.Query().Get("segment_index")
				segmentsRequested = append(segmentsRequested, seg)
				w.Header().Set("Content-Type", "application/octet-stream")
				if seg == "1" {
					_, _ = w.Write(buildTestDmSegReply([]DanmakuElem{
						{ID: 2, Progress: 20000, Mode: 1, Content: "第二条"},
						{ID: 1, Progress: 5000, Mode: 1, Content: "第一条"},
					}))
					return
				}
				_, _ = w.Write(buildTestDmSegReply([]DanmakuElem{
					{ID: 2, Progress: 20000, Mode: 1, Content: "第二条"}, // duplicate across segment boundary
					{ID: 3, Progress: 400000, Mode: 5, Content: "第二段弹幕"},
				}))
				return
			}
			http.NotFound(w, r)
		}))
		defer srv.Close()

		client := httpxtest.NewHostRewriteClient(srv)
		elems, err := FetchDanmaku(context.Background(), client, DanmakuRequest{
			CID:         123456,
			AID:         789,
			DurationSec: 500, // ceil(500/360) = 2 segments
		}, nil)
		if err != nil {
			t.Fatalf("FetchDanmaku protobuf failed: %v", err)
		}
		if len(segmentsRequested) != 2 || segmentsRequested[0] != "1" || segmentsRequested[1] != "2" {
			t.Fatalf("unexpected segments requested: %v", segmentsRequested)
		}
		if len(elems) != 3 {
			t.Fatalf("expected 3 deduplicated elems, got %d: %+v", len(elems), elems)
		}
		if elems[0].ID != 1 || elems[1].ID != 2 || elems[2].ID != 3 {
			t.Fatalf("expected sorted elems [1,2,3], got %+v", elems)
		}
	})

	t.Run("seg.so 412 falls back cleanly to deflated comment xml without leaking cookie", func(t *testing.T) {
		var seenXMLCookie string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
			switch {
			case origHost == "api.bilibili.com" && r.URL.Path == "/x/v2/dm/wbi/web/seg.so":
				http.Error(w, "risk control", http.StatusPreconditionFailed)
			case origHost == "comment.bilibili.com" && r.URL.Path == "/123456.xml":
				seenXMLCookie = r.Header.Get("Cookie")
				xmlPayload, _ := FormatDanmakuXML(123456, []DanmakuElem{
					{ID: 88, Progress: 3200, Mode: 1, FontSize: 25, Color: 16777215, Content: "XML回退成功", IDStr: "88"},
				})
				var buf bytes.Buffer
				fw, _ := flate.NewWriter(&buf, flate.DefaultCompression)
				_, _ = fw.Write(xmlPayload)
				_ = fw.Close()
				w.Header().Set("Content-Type", "text/xml")
				w.Header().Set("Content-Encoding", "deflate")
				_, _ = w.Write(buf.Bytes())
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		client := httpxtest.NewHostRewriteClient(srv)
		elems, err := FetchDanmaku(context.Background(), client, DanmakuRequest{
			CID:         123456,
			DurationSec: 120,
			Cookie:      "SESSDATA=secret_value",
		}, nil)
		if err != nil {
			t.Fatalf("FetchDanmaku XML fallback failed: %v", err)
		}
		if seenXMLCookie != "" {
			t.Fatalf("security violation: cookies leaked to comment.bilibili.com: %q", seenXMLCookie)
		}
		if len(elems) != 1 || elems[0].Content != "XML回退成功" {
			t.Fatalf("unexpected fallback elems: %+v", elems)
		}
	})
}

// --- Chapters & Metadata Tests ---

func TestFormatFFMetadata_EscapingAndChapters(t *testing.T) {
	meta := VideoMetadata{
		Title:       `Title=A; #B\C`,
		Author:      "测试UP",
		SeriesTitle: "合集名",
		BVID:        "BV1xx411c7mD",
		PublishTime: 1700000000, // 2023-11-15 in Asia/Shanghai
		DurationSec: 200,
		Desc:        "Line1\nLine2=val; #comment",
		WebpageURL:  "https://www.bilibili.com/video/BV1xx411c7mD",
	}
	chapters := []Chapter{
		{Title: "Intro = 1; #start", StartSec: 0, EndSec: 45.5},
		{Title: "Finale\\End\nPart", StartSec: 45.5, EndSec: 0}, // EndSec=0 falls back to meta.DurationSec
	}

	ff := FormatFFMetadata(meta, chapters)
	if !strings.HasPrefix(ff, ";FFMETADATA1\n") {
		t.Fatalf("missing ;FFMETADATA1 header:\n%s", ff)
	}
	if !strings.Contains(ff, `title=Title\=A\; \#B\\C`) {
		t.Fatalf("global title not properly escaped:\n%s", ff)
	}
	if !strings.Contains(ff, "date=2023-11-15\n") {
		t.Fatalf("expected Asia/Shanghai date 2023-11-15:\n%s", ff)
	}
	if !strings.Contains(ff, "description=Line1\\\nLine2\\=val\\; \\#comment\n") {
		t.Fatalf("multiline description not properly escaped:\n%s", ff)
	}
	if !strings.Contains(ff, "[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=45500\ntitle=Intro \\= 1\\; \\#start\n") {
		t.Fatalf("chapter 1 mismatch:\n%s", ff)
	}
	if !strings.Contains(ff, "[CHAPTER]\nTIMEBASE=1/1000\nSTART=45500\nEND=200000\ntitle=Finale\\\\End\\\nPart\n") {
		t.Fatalf("chapter 2 fallback end or escaping mismatch:\n%s", ff)
	}
}

func TestFormatNFO_AndMetadataJSON(t *testing.T) {
	// Standalone UGC movie NFO with XML special chars and illegal control bytes.
	ugcMeta := VideoMetadata{
		Title:       "Go & Rust <比较>\x00",
		BVID:        "BV1xx411c7mD",
		AID:         12345,
		Author:      "开发者<A&B>",
		Mid:         67890,
		AuthorFace:  "//i0.hdslb.com/bfs/face/demo.jpg",
		Desc:        "简介 & 说明",
		PublishDate: "2026-04-01",
		DurationSec: 125,
		Tags:        []string{"Golang", "后端"},
		CoverURL:    "//i0.hdslb.com/bfs/archive/cover.jpg",
	}

	movieNFO, err := FormatNFO(ugcMeta)
	if err != nil {
		t.Fatalf("FormatNFO(movie) failed: %v", err)
	}
	var parsedMovie nfoMovie
	if err := xml.Unmarshal(movieNFO, &parsedMovie); err != nil {
		t.Fatalf("generated movie NFO is not valid XML: %v\n%s", err, string(movieNFO))
	}
	if parsedMovie.Title != "Go & Rust <比较>" || parsedMovie.Year != "2026" || parsedMovie.Runtime != 3 {
		t.Fatalf("unexpected parsed movie NFO: %+v", parsedMovie)
	}
	if len(parsedMovie.Actors) != 1 || parsedMovie.Actors[0].Profile != "https://space.bilibili.com/67890" {
		t.Fatalf("unexpected NFO actor: %+v", parsedMovie.Actors)
	}

	// Bangumi / episode NFO -> <episodedetails>.
	epMeta := VideoMetadata{
		Title:       "某科学的番剧",
		Part:        "第01话",
		SeriesTitle: "某科学的番剧",
		EPID:        555111,
		SSID:        444222,
		Page:        1,
		TotalPages:  12,
		Author:      "官方",
		PublishDate: "2025-10-01",
		DurationSec: 1440,
	}
	epNFO, err := FormatNFO(epMeta)
	if err != nil {
		t.Fatalf("FormatNFO(episode) failed: %v", err)
	}
	var parsedEp nfoEpisodeDetails
	if err := xml.Unmarshal(epNFO, &parsedEp); err != nil {
		t.Fatalf("generated episodedetails NFO is not valid XML: %v\n%s", err, string(epNFO))
	}
	if parsedEp.Title != "第01话" || parsedEp.ShowTitle != "某科学的番剧" || parsedEp.Episode != 1 {
		t.Fatalf("unexpected parsed episode NFO: %+v", parsedEp)
	}

	// Metadata JSON round-trip.
	metaJSON, err := FormatMetadataJSON(ugcMeta)
	if err != nil {
		t.Fatalf("FormatMetadataJSON failed: %v", err)
	}
	var decoded VideoMetadata
	if err := json.Unmarshal(metaJSON, &decoded); err != nil || decoded.BVID != "BV1xx411c7mD" {
		t.Fatalf("metadata JSON round-trip failed: err=%v decoded=%+v", err, decoded)
	}
}

// --- Cover Downloader Tests ---

func TestDownloadCover_AtomicWriteAndSniffing(t *testing.T) {
	pngMagic := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D}
	jpgMagic := []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00}
	webpMagic := []byte{'R', 'I', 'F', 'F', 0x24, 0x00, 0x00, 0x00, 'W', 'E', 'B', 'P', 'V', 'P', '8', ' '}

	var seenReferer string
	var seenCookie string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenReferer = r.Header.Get("Referer")
		seenCookie = r.Header.Get("Cookie")
		switch r.URL.Path {
		case "/cover.png":
			w.Header().Set("Content-Type", "application/octet-stream") // verify magic sniffing overrides octet-stream
			_, _ = w.Write(pngMagic)
		case "/cover.jpg":
			w.Header().Set("Content-Type", "image/jpeg")
			_, _ = w.Write(jpgMagic)
		case "/cover.webp":
			w.Header().Set("Content-Type", "image/webp")
			_, _ = w.Write(webpMagic)
		case "/not-image":
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte("<html>404</html>"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	client := httpxtest.NewHostRewriteClient(srv)
	tmpDir := t.TempDir()

	// 1. Protocol-relative // URL + PNG magic sniffing + atomic write.
	savedPath, mimeType, err := DownloadCover(context.Background(), client, "//i0.hdslb.com/cover.png", filepath.Join(tmpDir, "sub", "video_cover"))
	if err != nil {
		t.Fatalf("DownloadCover(png) failed: %v", err)
	}
	if seenReferer != biliReferer {
		t.Fatalf("expected Referer %q, got %q", biliReferer, seenReferer)
	}
	if seenCookie != "" {
		t.Fatalf("security violation: cookies sent on cover request: %q", seenCookie)
	}
	if !strings.HasSuffix(savedPath, ".png") || mimeType != "image/png" {
		t.Fatalf("unexpected png result: path=%q mime=%q", savedPath, mimeType)
	}
	gotBytes, err := os.ReadFile(savedPath)
	if err != nil || !bytes.Equal(gotBytes, pngMagic) {
		t.Fatalf("saved cover bytes mismatch: err=%v got=%x", err, gotBytes)
	}

	// Verify no stray .tmp files left behind.
	entries, err := os.ReadDir(filepath.Dir(savedPath))
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected exactly 1 final file in dir, got %d (err=%v)", len(entries), err)
	}

	// 2. WebP magic sniffing.
	webpPath, webpMIME, err := DownloadCover(context.Background(), client, "https://i0.hdslb.com/cover.webp", filepath.Join(tmpDir, "cover_w"))
	if err != nil || !strings.HasSuffix(webpPath, ".webp") || webpMIME != "image/webp" {
		t.Fatalf("unexpected webp result: path=%q mime=%q err=%v", webpPath, webpMIME, err)
	}

	// 3. Overwrite existing file atomically with JPEG.
	jpgBase := filepath.Join(tmpDir, "overwrite_test")
	if err := os.WriteFile(jpgBase+".jpg", []byte("stale"), 0o644); err != nil {
		t.Fatalf("seed file failed: %v", err)
	}
	jpgPath, jpgMIME, err := DownloadCover(context.Background(), client, "https://i0.hdslb.com/cover.jpg", jpgBase)
	if err != nil || jpgPath != jpgBase+".jpg" || jpgMIME != "image/jpeg" {
		t.Fatalf("unexpected jpg overwrite result: path=%q mime=%q err=%v", jpgPath, jpgMIME, err)
	}
	gotJPG, _ := os.ReadFile(jpgPath)
	if !bytes.Equal(gotJPG, jpgMagic) {
		t.Fatalf("atomic overwrite did not replace content")
	}

	// 4. Reject HTML error page served with 200 OK.
	if _, _, err := DownloadCover(context.Background(), client, "https://i0.hdslb.com/not-image", filepath.Join(tmpDir, "bad")); err == nil {
		t.Fatalf("expected HTML response to be rejected as non-image")
	}

	// 5. Direct writeFileAtomically + removeFileWithWindowsRetry idempotency checks.
	atomTarget := filepath.Join(tmpDir, "atomic_retry_test.bin")
	if err := writeFileAtomically(atomTarget, []byte("v1")); err != nil {
		t.Fatalf("writeFileAtomically v1 failed: %v", err)
	}
	if err := writeFileAtomically(atomTarget, []byte("v2_replaced")); err != nil {
		t.Fatalf("writeFileAtomically v2 overwrite failed: %v", err)
	}
	if got, err := os.ReadFile(atomTarget); err != nil || string(got) != "v2_replaced" {
		t.Fatalf("writeFileAtomically content = %q, err=%v", string(got), err)
	}
	if err := removeFileWithWindowsRetry(atomTarget); err != nil {
		t.Fatalf("removeFileWithWindowsRetry existing file failed: %v", err)
	}
	if err := removeFileWithWindowsRetry(atomTarget); err != nil && !os.IsNotExist(err) {
		t.Fatalf("removeFileWithWindowsRetry missing file unexpected error: %v", err)
	}
}
