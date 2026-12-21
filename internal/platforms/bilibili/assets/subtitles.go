package assets

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/ZyphrZero/omniclip/internal/httpx"
	"github.com/ZyphrZero/omniclip/internal/shareurl"
)

const (
	defaultBiliAPIBaseURL = "https://api.bilibili.com"
	biliReferer           = "https://www.bilibili.com/"
	biliOrigin            = "https://www.bilibili.com"
	maxSubtitleBodyBytes  = 8 << 20
	aiSubtitlePrefix      = "ai-"
)

// WBISignFunc signs a set of query parameters with Bilibili's WBI algorithm (adding wts and w_rid).
// Keeping this as a callback avoids import cycles between package assets and parent package bilibili.
type WBISignFunc func(ctx context.Context, params url.Values, cookie string) (url.Values, error)

// PlayerV2Request identifies the video episode for `/x/player/wbi/v2`.
type PlayerV2Request struct {
	BVID       string
	AID        int64
	CID        int64
	EPID       int64
	Cookie     string
	APIBaseURL string // Optional override for testing; defaults to https://api.bilibili.com.
}

// SubtitleTrack describes an available Bilibili subtitle track returned by `/x/player/wbi/v2`.
type SubtitleTrack struct {
	ID          int64  `json:"id,omitempty"`
	Language    string `json:"lan"`
	LanguageDoc string `json:"lan_doc"`
	URL         string `json:"subtitle_url"`
	IsAI        bool   `json:"is_ai,omitempty"`
}

// PlayerV2Data aggregates subtitle tracks and video view_points chapters from `/x/player/wbi/v2`.
type PlayerV2Data struct {
	Subtitles []SubtitleTrack `json:"subtitles,omitempty"`
	Chapters  []Chapter       `json:"chapters,omitempty"`
}

// SubtitleCue represents a single timed cue from a Bilibili subtitle JSON document.
type SubtitleCue struct {
	From     float64 `json:"from"`
	To       float64 `json:"to"`
	Location int     `json:"location,omitempty"`
	Content  string  `json:"content"`
}

// iso639_2LanguageMap normalizes Bilibili BCP-47 language tags to ISO 639-2 codes for MKV muxing.
var iso639_2LanguageMap = map[string]string{
	"zh":      "chi",
	"zh-cn":   "chi",
	"zh-hans": "chi",
	"zh-hant": "chi",
	"zh-hk":   "chi",
	"zh-tw":   "chi",
	"en":      "eng",
	"en-us":   "eng",
	"en-gb":   "eng",
	"ja":      "jpn",
	"jp":      "jpn",
	"ko":      "kor",
	"es":      "spa",
	"ar":      "ara",
	"pt":      "por",
	"fr":      "fre",
	"de":      "ger",
	"ru":      "rus",
	"it":      "ita",
	"vi":      "vie",
	"th":      "tha",
	"id":      "ind",
	"ms":      "may",
	"hi":      "hin",
	"tr":      "tur",
	"pl":      "pol",
	"nl":      "dut",
	"tl":      "tgl",
}

// SubtitleISO639_2 maps a Bilibili language tag (including `ai-zh`, `ai-en`, etc.) to ISO 639-2.
func SubtitleISO639_2(lan string) string {
	key := strings.ToLower(strings.TrimSpace(lan))
	if code, ok := iso639_2LanguageMap[key]; ok {
		return code
	}
	if strings.HasPrefix(key, aiSubtitlePrefix) {
		if code, ok := iso639_2LanguageMap[strings.TrimPrefix(key, aiSubtitlePrefix)]; ok {
			return code
		}
	}
	return strings.TrimSpace(lan)
}

type playerV2Response struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    *struct {
		Subtitle struct {
			Subtitles []struct {
				ID          int64  `json:"id"`
				Lan         string `json:"lan"`
				LanDoc      string `json:"lan_doc"`
				SubtitleURL string `json:"subtitle_url"`
				Type        int    `json:"type"`
				AIType      int    `json:"ai_type"`
			} `json:"subtitles"`
		} `json:"subtitle"`
		ViewPoints []struct {
			Content string  `json:"content"`
			From    float64 `json:"from"`
			To      float64 `json:"to"`
		} `json:"view_points"`
	} `json:"data"`
}

// FetchPlayerV2 queries Bilibili's WBI-signed `/x/player/wbi/v2` endpoint for subtitle tracks
// and view_points chapters. Credentials are sent only when the target host is allowlisted in shareurl.
func FetchPlayerV2(ctx context.Context, client *httpx.Client, req PlayerV2Request, signWBI WBISignFunc) (*PlayerV2Data, error) {
	if req.CID <= 0 {
		return nil, errors.New("bilibili assets: cid must be positive")
	}
	if strings.TrimSpace(req.BVID) == "" && req.AID <= 0 {
		return nil, errors.New("bilibili assets: bvid or aid is required")
	}
	if client == nil {
		client = httpx.NewDefaultClient()
	}

	params := url.Values{}
	params.Set("cid", strconv.FormatInt(req.CID, 10))
	if bvid := strings.TrimSpace(req.BVID); bvid != "" {
		params.Set("bvid", bvid)
	}
	if req.AID > 0 {
		params.Set("aid", strconv.FormatInt(req.AID, 10))
	}
	if req.EPID > 0 {
		params.Set("ep_id", strconv.FormatInt(req.EPID, 10))
	}

	if signWBI != nil {
		signed, err := signWBI(ctx, params, req.Cookie)
		if err != nil {
			return nil, fmt.Errorf("bilibili assets: sign player/v2 wbi query: %w", err)
		}
		if signed != nil {
			params = signed
		}
	}

	baseURL := strings.TrimRight(strings.TrimSpace(req.APIBaseURL), "/")
	if baseURL == "" {
		baseURL = defaultBiliAPIBaseURL
	}
	endpoint := baseURL + "/x/player/wbi/v2?" + encodeWBIValues(params)

	headers := map[string]string{
		"User-Agent": httpx.DesktopUA,
		"Accept":     "application/json, text/plain, */*",
		"Referer":    biliReferer,
		"Origin":     biliOrigin,
	}
	if cookie := strings.TrimSpace(req.Cookie); cookie != "" && shareurl.AllowsCredentials("bilibili", endpoint) {
		headers["Cookie"] = cookie
	}

	body, status, _, err := client.GetBytes(ctx, endpoint, headers, client.MaxBodyBytes())
	if err != nil {
		return nil, fmt.Errorf("bilibili assets: fetch player/v2: %w", err)
	}
	if status == http.StatusPreconditionFailed {
		return nil, fmt.Errorf("bilibili assets: player/v2 blocked by risk control (HTTP %d)", status)
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("bilibili assets: player/v2 returned HTTP %d", status)
	}

	var parsed playerV2Response
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, fmt.Errorf("bilibili assets: decode player/v2 json: %w", err)
	}
	if parsed.Code != 0 {
		return nil, fmt.Errorf("bilibili assets: player/v2 API error %d: %s", parsed.Code, strings.TrimSpace(parsed.Message))
	}

	result := &PlayerV2Data{}
	if parsed.Data == nil {
		return result, nil
	}

	for _, s := range parsed.Data.Subtitle.Subtitles {
		subURL := normalizeHTTPSURL(s.SubtitleURL)
		if subURL == "" {
			continue
		}
		lan := strings.TrimSpace(s.Lan)
		lanDoc := strings.TrimSpace(s.LanDoc)
		if lanDoc == "" {
			lanDoc = lan
		}
		isAI := strings.HasPrefix(strings.ToLower(lan), aiSubtitlePrefix) || s.Type == 1 || s.AIType != 0
		result.Subtitles = append(result.Subtitles, SubtitleTrack{
			ID:          s.ID,
			Language:    lan,
			LanguageDoc: lanDoc,
			URL:         subURL,
			IsAI:        isAI,
		})
	}

	vps := parsed.Data.ViewPoints
	for i, vp := range vps {
		start := vp.From
		end := vp.To
		if start < 0 {
			start = 0
		}
		if end <= start && i+1 < len(vps) && vps[i+1].From > start {
			end = vps[i+1].From
		}
		if end <= start {
			continue
		}
		result.Chapters = append(result.Chapters, Chapter{
			Title:    strings.TrimSpace(vp.Content),
			StartSec: start,
			EndSec:   end,
		})
	}

	return result, nil
}

// DownloadSubtitleJSON fetches a Bilibili subtitle JSON document from subURL without sending cookies.
func DownloadSubtitleJSON(ctx context.Context, client *httpx.Client, subURL string) ([]SubtitleCue, error) {
	normURL := normalizeHTTPSURL(subURL)
	if normURL == "" {
		return nil, errors.New("bilibili assets: subtitle URL is empty")
	}
	u, err := url.Parse(normURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
		return nil, fmt.Errorf("bilibili assets: invalid subtitle URL %q", subURL)
	}
	if client == nil {
		client = httpx.NewDefaultClient()
	}

	// Never send authentication cookies to subtitle CDN hosts.
	headers := map[string]string{
		"User-Agent": httpx.DesktopUA,
		"Accept":     "application/json, text/plain, */*",
		"Referer":    biliReferer,
	}

	body, status, _, err := client.GetBytes(ctx, normURL, headers, maxSubtitleBodyBytes)
	if err != nil {
		return nil, fmt.Errorf("bilibili assets: download subtitle: %w", err)
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("bilibili assets: subtitle download returned HTTP %d", status)
	}

	var envelope struct {
		Body []SubtitleCue `json:"body"`
	}
	if err := json.Unmarshal(body, &envelope); err == nil && envelope.Body != nil {
		return envelope.Body, nil
	}

	var rawList []SubtitleCue
	if err := json.Unmarshal(body, &rawList); err == nil {
		return rawList, nil
	}

	return nil, errors.New("bilibili assets: invalid subtitle JSON payload")
}

// FormatSRT converts subtitle cues into standard SubRip (.srt) text.
func FormatSRT(cues []SubtitleCue) string {
	var b strings.Builder
	idx := 0
	for _, cue := range cues {
		content := strings.TrimRight(strings.ReplaceAll(cue.Content, "\r\n", "\n"), "\n")
		if strings.TrimSpace(content) == "" {
			continue
		}
		start := math.Max(0, cue.From)
		end := math.Max(start, cue.To)
		idx++
		if idx > 1 {
			b.WriteByte('\n')
		}
		fmt.Fprintf(&b, "%d\n%s --> %s\n%s\n", idx, formatSRTTime(start), formatSRTTime(end), content)
	}
	return b.String()
}

// FormatASS converts subtitle cues into an ASS v4.00+ subtitle script scaled to width x height.
func FormatASS(cues []SubtitleCue, width, height int) string {
	if width <= 0 {
		width = 1280
	}
	if height <= 0 {
		height = 720
	}
	fontSize := max(24, height/20)
	marginV := max(16, height/36)

	var b strings.Builder
	fmt.Fprintf(&b, "[Script Info]\n"+
		"; Script generated by OmniClip\n"+
		"ScriptType: v4.00+\n"+
		"WrapStyle: 2\n"+
		"Collisions: Normal\n"+
		"ScaledBorderAndShadow: yes\n"+
		"PlayResX: %d\n"+
		"PlayResY: %d\n\n"+
		"[V4+ Styles]\n"+
		"Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n"+
		"Style: Default,Microsoft YaHei,%d,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,1.5,0.5,2,20,20,%d,1\n\n"+
		"[Events]\n"+
		"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n",
		width, height, fontSize, marginV,
	)

	for _, cue := range cues {
		text := escapeASSText(cue.Content)
		if text == "" {
			continue
		}
		start := math.Max(0, cue.From)
		end := math.Max(start, cue.To)
		fmt.Fprintf(&b, "Dialogue: 0,%s,%s,Default,,0,0,0,,%s\n",
			formatASSTimeSec(start), formatASSTimeSec(end), text)
	}
	return b.String()
}

// FormatSubtitleJSON serializes cues into indented Bilibili-compatible subtitle JSON (`{"body":[...]}`).
func FormatSubtitleJSON(cues []SubtitleCue) ([]byte, error) {
	if cues == nil {
		cues = []SubtitleCue{}
	}
	payload := struct {
		Body []SubtitleCue `json:"body"`
	}{Body: cues}
	raw, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(raw, '\n'), nil
}

func formatSRTTime(seconds float64) string {
	totalMS := int64(math.Round(seconds * 1000))
	if totalMS < 0 {
		totalMS = 0
	}
	ms := totalMS % 1000
	totalSec := totalMS / 1000
	s := totalSec % 60
	m := (totalSec / 60) % 60
	h := totalSec / 3600
	return fmt.Sprintf("%02d:%02d:%02d,%03d", h, m, s, ms)
}

func formatASSTimeSec(seconds float64) string {
	return formatASSTimeMS(int64(math.Round(seconds * 1000)))
}

func formatASSTimeMS(ms int64) string {
	if ms < 0 {
		ms = 0
	}
	cs := (ms / 10) % 100
	totalSec := ms / 1000
	s := totalSec % 60
	m := (totalSec / 60) % 60
	h := totalSec / 3600
	return fmt.Sprintf("%d:%02d:%02d.%02d", h, m, s, cs)
}

func escapeASSText(text string) string {
	text = strings.ReplaceAll(text, "\r\n", "\n")
	text = strings.ReplaceAll(text, "\r", "\n")
	text = strings.TrimSpace(text)
	if text == "" {
		return ""
	}
	text = strings.ReplaceAll(text, "{", `\{`)
	text = strings.ReplaceAll(text, "}", `\}`)
	text = strings.ReplaceAll(text, "\n", `\N`)
	return text
}

func normalizeHTTPSURL(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if strings.HasPrefix(s, "//") {
		return "https:" + s
	}
	if strings.HasPrefix(strings.ToLower(s), "http://") {
		return "https://" + s[len("http://"):]
	}
	return s
}

func encodeWBIValues(v url.Values) string {
	return strings.ReplaceAll(v.Encode(), "+", "%20")
}
