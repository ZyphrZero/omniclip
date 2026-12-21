package bilibili

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/httpx"
	"github.com/ZyphrZero/omniclip/internal/registry"
	"github.com/ZyphrZero/omniclip/internal/shareurl"
)

// ContentType classifies the resolved Bilibili content source.
type ContentType string

const (
	ContentTypeUGC        ContentType = "ugc"
	ContentTypeBangumi    ContentType = "bangumi"
	ContentTypeCheese     ContentType = "cheese"
	ContentTypeFavlist    ContentType = "favlist"
	ContentTypeSeasonList ContentType = "season"
	ContentTypeSeriesList ContentType = "series"
	ContentTypeSpace      ContentType = "space"
)

// Bilibili official BV1 <-> AID conversion constants.
const (
	bvidXORCode          uint64 = 23442827791579
	bvidMaskCode         uint64 = (1 << 51) - 1
	bvidMaxAID           uint64 = 1 << 51
	bvidBase             uint64 = 58
	bvidAlphabet                = "FcwAPNKTMug3GV5Lj7EJnHpWsx4tb8haYeviqBz6rkCy12mUSDQX9RdoZf"
	maxFestivalHTMLBytes int64  = 4 << 20 // 4 MiB cap on festival HTML scraping
)

var (
	reBangumiEPPath    = regexp.MustCompile(`(?i)^/bangumi/play/ep([1-9][0-9]{0,19})/?$`)
	reBangumiSSPath    = regexp.MustCompile(`(?i)^/bangumi/play/ss([1-9][0-9]{0,19})/?$`)
	reBangumiMDPath    = regexp.MustCompile(`(?i)^/bangumi/media/md([1-9][0-9]{0,19})/?$`)
	reCheeseEPPath     = regexp.MustCompile(`(?i)^/cheese/play/ep([1-9][0-9]{0,19})/?$`)
	reCheeseSSPath     = regexp.MustCompile(`(?i)^/cheese/play/ss([1-9][0-9]{0,19})/?$`)
	reFestivalPath     = regexp.MustCompile(`(?i)^/festival/([A-Za-z0-9_-]+)/?$`)
	reListMLPath       = regexp.MustCompile(`(?i)^/list/ml([1-9][0-9]{0,19})/?$`)
	reListMidPath      = regexp.MustCompile(`(?i)^/list/([1-9][0-9]{0,19})/?$`)
	reSpaceFavlistPath = regexp.MustCompile(`(?i)^/([1-9][0-9]{0,19})/favlist/?$`)
	reSpaceListsPath   = regexp.MustCompile(`(?i)^/([1-9][0-9]{0,19})/lists/([1-9][0-9]{0,19})/?$`)
	reSpaceCollPath    = regexp.MustCompile(`(?i)^/([1-9][0-9]{0,19})/channel/collectiondetail/?$`)
	reSpaceSeriesPath  = regexp.MustCompile(`(?i)^/([1-9][0-9]{0,19})/channel/seriesdetail/?$`)
	reSpaceHomePath    = regexp.MustCompile(`(?i)^/([1-9][0-9]{0,19})(?:/video)?/?$`)

	reBareEPID = regexp.MustCompile(`(?i)^ep([1-9][0-9]{0,19})$`)
	reBareSSID = regexp.MustCompile(`(?i)^ss([1-9][0-9]{0,19})$`)
	reBareMDID = regexp.MustCompile(`(?i)^md([1-9][0-9]{0,19})$`)
	reBareMLID = regexp.MustCompile(`(?i)^ml([1-9][0-9]{0,19})$`)

	reInitialStateBVID = regexp.MustCompile(`"bvid"\s*:\s*"(BV[0-9A-Za-z]{10})"`)
)

// AIDToBVID converts a positive Bilibili numeric avid to its canonical BV1 identifier locally.
func AIDToBVID(aid int64) string {
	if aid <= 0 || uint64(aid) >= bvidMaxAID {
		return ""
	}
	b := []byte{'B', 'V', '1', '0', '0', '0', '0', '0', '0', '0', '0', '0'}
	tmp := (bvidMaxAID | uint64(aid)) ^ bvidXORCode
	for idx := 11; idx >= 3 && tmp > 0; idx-- {
		b[idx] = bvidAlphabet[tmp%bvidBase]
		tmp /= bvidBase
	}
	b[3], b[9] = b[9], b[3]
	b[4], b[7] = b[7], b[4]
	return string(b)
}

// BVIDToAID converts a canonical BV1 identifier to its numeric avid locally.
func BVIDToAID(bvid string) (int64, bool) {
	bv := matchBVID(bvid)
	if len(bv) != 12 || bv[2] != '1' {
		return 0, false
	}
	b := []byte(bv)
	b[3], b[9] = b[9], b[3]
	b[4], b[7] = b[7], b[4]
	var tmp uint64
	for i := 3; i < 12; i++ {
		idx := strings.IndexByte(bvidAlphabet, b[i])
		if idx < 0 {
			return 0, false
		}
		tmp = tmp*bvidBase + uint64(idx)
	}
	if (tmp >> 51) != 1 {
		return 0, false
	}
	aid := (tmp & bvidMaskCode) ^ bvidXORCode
	if aid == 0 || aid >= bvidMaxAID {
		return 0, false
	}
	return int64(aid), true
}

// DashVideoMeta represents a filtered Bilibili DASH video stream under `extra.dash_video`.
type DashVideoMeta struct {
	ID        int      `json:"id"`
	Label     string   `json:"label"`
	URL       string   `json:"url"`
	BackupURL []string `json:"backup_url,omitempty"`
	Bandwidth int64    `json:"bandwidth,omitempty"`
	Width     int      `json:"width,omitempty"`
	Height    int      `json:"height,omitempty"`
	FrameRate string   `json:"frame_rate,omitempty"`
	Codec     string   `json:"codec,omitempty"`
	CodecID   int      `json:"codec_id,omitempty"`
	Format    string   `json:"format"`
}

// QualityOption describes an advertised or unlocked quality tier in `extra.available_qualities`.
type QualityOption struct {
	ID        int      `json:"id"`
	Label     string   `json:"label"`
	Desc      string   `json:"desc,omitempty"`
	Codecs    []string `json:"codecs,omitempty"`
	Unlocked  bool     `json:"unlocked"`
	NeedLogin bool     `json:"need_login,omitempty"`
	NeedVIP   bool     `json:"need_vip,omitempty"`
}

// UnifiedEpisode describes a selectable episode across multi-P, ugc_season, bangumi, cheese, space, favlist, and collections.
type UnifiedEpisode struct {
	Index          int         `json:"index"`
	ContentType    ContentType `json:"content_type"`
	Section        string      `json:"section,omitempty"`
	Title          string      `json:"title"`
	Part           string      `json:"part,omitempty"`
	BVID           string      `json:"bvid,omitempty"`
	AID            string      `json:"aid,omitempty"`
	CID            string      `json:"cid,omitempty"`
	EPID           string      `json:"ep_id,omitempty"`
	SSID           string      `json:"season_id,omitempty"`
	Page           int         `json:"page,omitempty"`
	Duration       int64       `json:"duration"`
	DurationFormat string      `json:"duration_format"`
	Cover          string      `json:"cover,omitempty"`
	URL            string      `json:"url"`
	Badge          string      `json:"badge,omitempty"`
	Author         string      `json:"author,omitempty"`
	PubTime        int64       `json:"pub_time,omitempty"`
}

// EpisodeCollection represents a paginated list/collection of Bilibili episodes for batch selection or downloading.
type EpisodeCollection struct {
	ContentType ContentType      `json:"content_type"`
	ID          string           `json:"id,omitempty"`
	Title       string           `json:"title"`
	Cover       string           `json:"cover,omitempty"`
	Author      string           `json:"author,omitempty"`
	AuthorID    string           `json:"author_id,omitempty"`
	Page        int              `json:"page"`
	PageSize    int              `json:"page_size"`
	Total       int              `json:"total"`
	HasMore     bool             `json:"has_more"`
	Episodes    []UnifiedEpisode `json:"episodes"`
}

type parsedBiliTarget struct {
	kind           ContentType
	bvid           string
	aid            string
	epID           string
	seasonID       string
	mediaID        string // md_id for bangumi or fid/ml_id for favlist
	mid            string
	listID         string // season_id or series_id
	listHint       string // "season" | "series" | "" (needs disambiguation)
	festivalURL    string // non-empty when festival HTML needs BVID scraping
	page           int    // 1-based video multi-P / episode index
	collectionPage int    // 1-based list pagination (`pn`) for favlist / season / series / space
	pageSize       int
	rawURL         string
}

func isCollectionTargetKind(kind ContentType) bool {
	switch kind {
	case ContentTypeFavlist, ContentTypeSeasonList, ContentTypeSeriesList, ContentTypeSpace:
		return true
	default:
		return false
	}
}

// parseBiliURLTarget matches full Bilibili URLs in strict priority order:
// list / favlist / space / festival / bangumi / cheese / video.
// Returns nil for unsupported/non-video paths (e.g. /opus/, /read/, www.bilibili.com/space/1).
func parseBiliURLTarget(u *url.URL) *parsedBiliTarget {
	if u == nil {
		return nil
	}
	if u.Path != u.EscapedPath() {
		return nil
	}
	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	p := u.Path
	q := u.Query()

	// 1. space.bilibili.com routes
	if host == "space.bilibili.com" {
		if m := reSpaceFavlistPath.FindStringSubmatch(p); len(m) == 2 {
			fid := strings.TrimSpace(q.Get("fid"))
			if fid != "" && !rePositiveDigitsID.MatchString(fid) {
				return nil
			}
			return &parsedBiliTarget{
				kind:    ContentTypeFavlist,
				mid:     m[1],
				mediaID: fid,
				rawURL:  u.String(),
			}
		}
		if m := reSpaceListsPath.FindStringSubmatch(p); len(m) == 3 {
			hint := strings.ToLower(strings.TrimSpace(q.Get("type")))
			kind := ContentTypeSeasonList
			if hint == "series" {
				kind = ContentTypeSeriesList
			}
			return &parsedBiliTarget{
				kind:     kind,
				mid:      m[1],
				listID:   m[2],
				listHint: hint,
				rawURL:   u.String(),
			}
		}
		if m := reSpaceCollPath.FindStringSubmatch(p); len(m) == 2 {
			sid := strings.TrimSpace(q.Get("sid"))
			if !rePositiveDigitsID.MatchString(sid) {
				return nil
			}
			return &parsedBiliTarget{
				kind:     ContentTypeSeasonList,
				mid:      m[1],
				listID:   sid,
				listHint: "season",
				rawURL:   u.String(),
			}
		}
		if m := reSpaceSeriesPath.FindStringSubmatch(p); len(m) == 2 {
			sid := strings.TrimSpace(q.Get("sid"))
			if !rePositiveDigitsID.MatchString(sid) {
				return nil
			}
			return &parsedBiliTarget{
				kind:     ContentTypeSeriesList,
				mid:      m[1],
				listID:   sid,
				listHint: "series",
				rawURL:   u.String(),
			}
		}
		if m := reSpaceHomePath.FindStringSubmatch(p); len(m) == 2 {
			return &parsedBiliTarget{
				kind:   ContentTypeSpace,
				mid:    m[1],
				rawURL: u.String(),
			}
		}
		return nil
	}

	// 2. Main Bilibili web/mobile hosts (`bilibili.com`, `www.bilibili.com`, `m.bilibili.com`)
	if host != "bilibili.com" && host != "www.bilibili.com" && host != "m.bilibili.com" {
		return nil
	}

	// 2a. Favlist `/list/ml{id}` (matched BEFORE bare BV / query bvid)
	if m := reListMLPath.FindStringSubmatch(p); len(m) == 2 {
		t := &parsedBiliTarget{
			kind:    ContentTypeFavlist,
			mediaID: m[1],
			rawURL:  u.String(),
		}
		if bv := matchBVID(q.Get("bvid")); bv != "" {
			t.bvid = bv
		}
		return t
	}

	// 2b. Collection / Series `/list/{mid}?sid=...&oid=...&bvid=...`
	if m := reListMidPath.FindStringSubmatch(p); len(m) == 2 {
		sid := strings.TrimSpace(q.Get("sid"))
		if rePositiveDigitsID.MatchString(sid) {
			hint := strings.ToLower(strings.TrimSpace(q.Get("type")))
			kind := ContentTypeSeasonList
			if hint == "series" {
				kind = ContentTypeSeriesList
			}
			t := &parsedBiliTarget{
				kind:     kind,
				mid:      m[1],
				listID:   sid,
				listHint: hint,
				rawURL:   u.String(),
			}
			if bv := matchBVID(q.Get("bvid")); bv != "" {
				t.bvid = bv
			} else if oid := strings.TrimSpace(q.Get("oid")); rePositiveDigitsID.MatchString(oid) {
				t.aid = oid
			}
			return t
		}
		// `/list/{mid}` without sid -> UP space archive list
		return &parsedBiliTarget{
			kind:   ContentTypeSpace,
			mid:    m[1],
			bvid:   matchBVID(q.Get("bvid")),
			rawURL: u.String(),
		}
	}

	// 2c. Festival `/festival/{id}`
	if reFestivalPath.MatchString(p) {
		if bv := matchBVID(q.Get("bvid")); bv != "" {
			return &parsedBiliTarget{
				kind:   ContentTypeUGC,
				bvid:   bv,
				page:   extractPageFromURL(u.String()),
				rawURL: u.String(),
			}
		}
		return &parsedBiliTarget{
			kind:        ContentTypeUGC,
			festivalURL: u.String(),
			page:        extractPageFromURL(u.String()),
			rawURL:      u.String(),
		}
	}

	// 2d. Bangumi / PGC
	if m := reBangumiEPPath.FindStringSubmatch(p); len(m) == 2 {
		return &parsedBiliTarget{kind: ContentTypeBangumi, epID: m[1], rawURL: u.String()}
	}
	if m := reBangumiSSPath.FindStringSubmatch(p); len(m) == 2 {
		return &parsedBiliTarget{kind: ContentTypeBangumi, seasonID: m[1], rawURL: u.String()}
	}
	if m := reBangumiMDPath.FindStringSubmatch(p); len(m) == 2 {
		return &parsedBiliTarget{kind: ContentTypeBangumi, mediaID: m[1], rawURL: u.String()}
	}

	// 2e. Cheese / Courses
	if m := reCheeseEPPath.FindStringSubmatch(p); len(m) == 2 {
		return &parsedBiliTarget{kind: ContentTypeCheese, epID: m[1], rawURL: u.String()}
	}
	if m := reCheeseSSPath.FindStringSubmatch(p); len(m) == 2 {
		return &parsedBiliTarget{kind: ContentTypeCheese, seasonID: m[1], rawURL: u.String()}
	}

	// 2f. UGC `/video/BV...` or `/video/av...` (or explicit `?bvid=` / `?aid=` query)
	if bv, av := extractIDFromParsedURL(u); bv != "" || av != "" {
		return &parsedBiliTarget{
			kind:   ContentTypeUGC,
			bvid:   bv,
			aid:    av,
			page:   extractPageFromURL(u.String()),
			rawURL: u.String(),
		}
	}

	return nil
}

func parseBareBiliTarget(text string) *parsedBiliTarget {
	s := strings.TrimSpace(text)
	if s == "" {
		return nil
	}
	if bv := matchBVID(s); bv != "" {
		return &parsedBiliTarget{kind: ContentTypeUGC, bvid: bv}
	}
	if m := reBareAVID.FindStringSubmatch(s); len(m) == 2 {
		return &parsedBiliTarget{kind: ContentTypeUGC, aid: m[1]}
	}
	if m := reBareEPID.FindStringSubmatch(s); len(m) == 2 {
		return &parsedBiliTarget{kind: ContentTypeBangumi, epID: m[1]}
	}
	if m := reBareSSID.FindStringSubmatch(s); len(m) == 2 {
		return &parsedBiliTarget{kind: ContentTypeBangumi, seasonID: m[1]}
	}
	if m := reBareMDID.FindStringSubmatch(s); len(m) == 2 {
		return &parsedBiliTarget{kind: ContentTypeBangumi, mediaID: m[1]}
	}
	if m := reBareMLID.FindStringSubmatch(s); len(m) == 2 {
		return &parsedBiliTarget{kind: ContentTypeFavlist, mediaID: m[1]}
	}
	return nil
}

func resolveExplicitPageSize(req *registry.ParseRequest, fallback int) int {
	if req == nil {
		return fallback
	}
	if req.Count > 0 {
		return clampPageSize(req.Count)
	}
	for _, key := range []string{"ps", "page_size", "count"} {
		if v := req.Param(key, ""); v != "" {
			if n, err := strconv.Atoi(v); err == nil && n > 0 {
				return clampPageSize(n)
			}
		}
	}
	return fallback
}

func clampPageSize(n int) int {
	if n <= 0 {
		return 20
	}
	if n > 40 {
		return 40
	}
	return n
}

func extractQueryPositiveInt(rawURL string, keys ...string) int {
	u, err := url.Parse(rawURL)
	if err != nil || u == nil {
		return 0
	}
	q := u.Query()
	for _, key := range keys {
		if raw := strings.TrimSpace(q.Get(key)); raw != "" {
			if n, convErr := strconv.Atoi(raw); convErr == nil && n > 0 {
				return n
			}
		}
	}
	return 0
}

func resolveParamPositiveInt(req *registry.ParseRequest, keys ...string) int {
	if req == nil {
		return 0
	}
	for _, key := range keys {
		if raw := strings.TrimSpace(req.Param(key, "")); raw != "" {
			if n, err := strconv.Atoi(raw); err == nil && n > 0 {
				return n
			}
		}
	}
	return 0
}

func firstPositiveInt(vals ...int) int {
	for _, v := range vals {
		if v > 0 {
			return v
		}
	}
	return 0
}

func (p *Parser) resolveBiliTarget(ctx context.Context, req *registry.ParseRequest) (*parsedBiliTarget, error) {
	explicitPage := resolveExplicitPage(req)
	explicitPN := resolveParamPositiveInt(req, "pn", "collection_page")
	if explicitPage <= 0 && explicitPN > 0 {
		explicitPage = explicitPN
	}
	pageSize := resolveExplicitPageSize(req, 20)

	// Extract any URL input FIRST so full URL patterns always take precedence over bare IDs
	// and invalid/unknown domains cannot bypass validation via extra params.
	rawURL, hasInvalidSchemeURL := extractInputURL(req)
	if hasInvalidSchemeURL {
		return nil, contract.ErrBadRequest("视频链接格式不正确")
	}

	if rawURL != "" {
		res, resolveErr := shareurl.Resolve(ctx, p.client, rawURL, "bilibili", shareurl.ResolveOptions{
			UserAgent: httpx.DesktopUA,
			Accept:    "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
			StopWhen: func(u *url.URL) bool {
				return parseBiliURLTarget(u) != nil
			},
		})
		if resolveErr != nil {
			if errors.Is(resolveErr, context.DeadlineExceeded) {
				return nil, contract.WrapError(contract.CodeGatewayTimeout, "哔哩哔哩短链解析超时", resolveErr)
			}
			if isBadShareURLError(resolveErr) {
				return nil, contract.WrapError(contract.CodeBadRequest, "不支持的哔哩哔哩链接或域名", resolveErr)
			}
			return nil, contract.WrapError(contract.CodeInternalError, "哔哩哔哩短链解析失败", resolveErr)
		}

		var target *parsedBiliTarget
		if res.Parsed != nil && res.Parsed.Parsed != nil {
			target = parseBiliURLTarget(res.Parsed.Parsed)
		}
		if target == nil {
			return nil, contract.ErrBadRequest("无法从链接中识别有效的哔哩哔哩视频或列表地址")
		}

		// Backfill target.bvid / target.aid from outer request params when an unencoded
		// GET URL (e.g. `/list/ml123?ftype=2&bvid=BV...` or `/festival/...&bvid=BV...`) had
		// its inner `&bvid=` / `&aid=` split into req.Params by server query recovery.
		if req != nil && target.bvid == "" && target.aid == "" {
			if bv := matchBVID(req.Param("bvid", "")); bv != "" {
				target.bvid = bv
				target.festivalURL = ""
			} else if av := strings.TrimSpace(req.Param("aid", "")); rePositiveDigitsID.MatchString(av) {
				target.aid = av
				target.festivalURL = ""
			}
		}

		urlPN := firstPositiveInt(
			extractQueryPositiveInt(res.FinalURL, "pn", "collection_page"),
			extractQueryPositiveInt(rawURL, "pn", "collection_page"),
		)
		urlPartP := firstPositiveInt(
			extractPageFromURL(res.FinalURL),
			extractPageFromURL(rawURL),
		)

		if isCollectionTargetKind(target.kind) {
			if target.bvid != "" || target.aid != "" {
				// Collection URL targeting a specific video: keep list pagination (`pn` / `collection_page`,
				// default 1) strictly separate from multi-P video part (`?p=2` / `page` / `req.Page`).
				target.collectionPage = max(1, firstPositiveInt(explicitPN, urlPN, 1))
				partPage := 0
				if req != nil && req.Page > 0 {
					partPage = req.Page
				}
				if partPage <= 0 {
					partPage = resolveParamPositiveInt(req, "p", "page")
				}
				if partPage <= 0 {
					partPage = urlPartP
				}
				target.page = max(1, partPage)
			} else {
				// Pure collection URL without a specific video: `pn` / `page` / `req.Page` controls list pagination.
				urlGenericPage := firstPositiveInt(
					extractQueryPositiveInt(res.FinalURL, "page", "p"),
					extractQueryPositiveInt(rawURL, "page", "p"),
				)
				reqPage := 0
				if req != nil && req.Page > 0 {
					reqPage = req.Page
				}
				target.collectionPage = max(1, firstPositiveInt(
					explicitPN,
					reqPage,
					resolveParamPositiveInt(req, "page", "p"),
					urlPN,
					urlGenericPage,
					1,
				))
				target.page = 1
			}
		} else {
			if explicitPage > 0 {
				target.page = explicitPage
			} else if target.page <= 0 && urlPartP > 0 {
				target.page = urlPartP
			}
		}
		target.pageSize = pageSize
		target.rawURL = res.FinalURL

		if target.festivalURL != "" {
			bvid, err := p.resolveFestivalBVID(ctx, target.festivalURL, req)
			if err != nil {
				return nil, err
			}
			target.bvid = bvid
			target.festivalURL = ""
		}
		return target, nil
	}

	// No URL provided: inspect explicit parameters and bare identifiers.
	if req != nil {
		if bvidParam := req.Param("bvid", ""); bvidParam != "" {
			if bv := matchBVID(bvidParam); bv != "" {
				return &parsedBiliTarget{kind: ContentTypeUGC, bvid: bv, page: explicitPage, pageSize: pageSize}, nil
			}
		}
		if aidParam := req.Param("aid", ""); aidParam != "" && rePositiveDigitsID.MatchString(aidParam) {
			return &parsedBiliTarget{kind: ContentTypeUGC, aid: aidParam, page: explicitPage, pageSize: pageSize}, nil
		}
		if epParam := firstNonEmpty(req.Param("ep_id", ""), req.Param("epid", "")); epParam != "" {
			epDigits := strings.TrimPrefix(strings.ToLower(epParam), "ep")
			if rePositiveDigitsID.MatchString(epDigits) {
				kind := ContentTypeBangumi
				if strings.EqualFold(req.Param("content_type", ""), "cheese") {
					kind = ContentTypeCheese
				}
				return &parsedBiliTarget{kind: kind, epID: epDigits, page: explicitPage, pageSize: pageSize}, nil
			}
		}
		if ssParam := firstNonEmpty(req.Param("season_id", ""), req.Param("ssid", "")); ssParam != "" {
			ssDigits := strings.TrimPrefix(strings.ToLower(ssParam), "ss")
			if rePositiveDigitsID.MatchString(ssDigits) {
				kind := ContentTypeBangumi
				if strings.EqualFold(req.Param("content_type", ""), "cheese") {
					kind = ContentTypeCheese
				}
				return &parsedBiliTarget{kind: kind, seasonID: ssDigits, page: explicitPage, pageSize: pageSize}, nil
			}
		}
		if mdParam := firstNonEmpty(req.Param("media_id", ""), req.Param("mdid", "")); mdParam != "" {
			mdDigits := strings.TrimPrefix(strings.ToLower(mdParam), "md")
			if rePositiveDigitsID.MatchString(mdDigits) {
				return &parsedBiliTarget{kind: ContentTypeBangumi, mediaID: mdDigits, page: explicitPage, pageSize: pageSize}, nil
			}
		}
		if fidParam := firstNonEmpty(req.Param("fid", ""), req.Param("mlid", "")); fidParam != "" {
			fidDigits := strings.TrimPrefix(strings.ToLower(fidParam), "ml")
			if rePositiveDigitsID.MatchString(fidDigits) {
				colPage := max(1, firstPositiveInt(explicitPN, explicitPage, 1))
				return &parsedBiliTarget{kind: ContentTypeFavlist, mediaID: fidDigits, page: 1, collectionPage: colPage, pageSize: pageSize}, nil
			}
		}
		if midParam := req.Param("mid", ""); midParam != "" && rePositiveDigitsID.MatchString(midParam) {
			colPage := max(1, firstPositiveInt(explicitPN, explicitPage, 1))
			return &parsedBiliTarget{kind: ContentTypeSpace, mid: midParam, page: 1, collectionPage: colPage, pageSize: pageSize}, nil
		}
		for _, candidate := range []string{req.ID, req.URL, req.RawText} {
			if bare := parseBareBiliTarget(candidate); bare != nil {
				if isCollectionTargetKind(bare.kind) {
					bare.collectionPage = max(1, firstPositiveInt(explicitPN, explicitPage, 1))
					bare.page = 1
				} else {
					bare.page = explicitPage
				}
				bare.pageSize = pageSize
				return bare, nil
			}
		}
	}

	return nil, contract.ErrBadRequest("请输入有效的哔哩哔哩视频链接或BV/av/ep/ss/md号")
}

func (p *Parser) resolveFestivalBVID(ctx context.Context, festivalURL string, req *registry.ParseRequest) (string, error) {
	if _, err := shareurl.ParseForPlatform(festivalURL, "bilibili"); err != nil {
		return "", contract.ErrBadRequest("不支持的哔哩哔哩专题页链接")
	}
	cookie := p.resolveCookieForURL(festivalURL, req)
	headers := map[string]string{
		"User-Agent": httpx.DesktopUA,
		"Accept":     "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
		"Referer":    "https://www.bilibili.com/",
	}
	if cookie != "" {
		headers["Cookie"] = ensureBuvidCookie(cookie)
	}
	maxBytes := maxFestivalHTMLBytes
	if clientMax := p.client.MaxBodyBytes(); clientMax > 0 && clientMax < maxBytes {
		maxBytes = clientMax
	}
	body, status, _, err := p.client.GetBytes(ctx, festivalURL, headers, maxBytes)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return "", contract.WrapError(contract.CodeGatewayTimeout, "哔哩哔哩专题页请求超时", err)
		}
		return "", contract.WrapError(contract.CodeInternalError, "哔哩哔哩专题页获取失败", err)
	}
	if status < 200 || status >= 300 {
		return "", contract.ErrNotFound("无法访问该哔哩哔哩专题页")
	}

	html := string(body)
	if stateJSON := extractWindowInitialStateJSON(html); stateJSON != "" {
		var st struct {
			VideoInfo *struct {
				Bvid string `json:"bvid"`
			} `json:"videoInfo"`
			VideoSections []struct {
				Episodes []struct {
					Bvid string `json:"bvid"`
				} `json:"episodes"`
			} `json:"videoSections"`
		}
		if json.Unmarshal([]byte(stateJSON), &st) == nil {
			if st.VideoInfo != nil {
				if bv := matchBVID(st.VideoInfo.Bvid); bv != "" {
					return bv, nil
				}
			}
			for _, sec := range st.VideoSections {
				for _, ep := range sec.Episodes {
					if bv := matchBVID(ep.Bvid); bv != "" {
						return bv, nil
					}
				}
			}
		}
	}
	if m := reInitialStateBVID.FindStringSubmatch(html); len(m) == 2 {
		if bv := matchBVID(m[1]); bv != "" {
			return bv, nil
		}
	}
	return "", contract.ErrNotFound("未能在专题页中识别到视频 BV 号")
}

func extractWindowInitialStateJSON(html string) string {
	const keyMarker = "window.__INITIAL_STATE__"
	search := html
	var rest string
	for {
		idx := strings.Index(search, keyMarker)
		if idx < 0 {
			return ""
		}
		afterKey := strings.TrimLeft(search[idx+len(keyMarker):], " \t\r\n")
		if len(afterKey) == 0 || afterKey[0] != '=' || (len(afterKey) > 1 && afterKey[1] == '=') {
			search = search[idx+len(keyMarker):]
			continue
		}
		cand := strings.TrimLeft(afterKey[1:], " \t\r\n")
		if len(cand) == 0 || cand[0] != '{' {
			search = search[idx+len(keyMarker):]
			continue
		}
		rest = cand
		break
	}
	depth := 0
	inStr := false
	escaped := false
	for i := 0; i < len(rest); i++ {
		c := rest[i]
		if inStr {
			if escaped {
				escaped = false
				continue
			}
			if c == '\\' {
				escaped = true
				continue
			}
			if c == '"' {
				inStr = false
			}
			continue
		}
		switch c {
		case '"':
			inStr = true
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return rest[:i+1]
			}
		}
	}
	return ""
}

// --- Quality Discovery & Support Formats ---

type biliSupportFormat struct {
	Quality        int      `json:"quality"`
	Format         string   `json:"format"`
	NewDescription string   `json:"new_description"`
	DisplayDesc    string   `json:"display_desc"`
	Codecs         []string `json:"codecs"`
	NeedLogin      bool     `json:"need_login"`
	NeedVip        bool     `json:"need_vip"`
}

func highestDashVideoID(pd *biliPlayData) int {
	if pd == nil {
		return 0
	}
	best := pd.Quality
	if pd.Dash != nil {
		for _, v := range pd.Dash.Video {
			if v.ID > best {
				best = v.ID
			}
		}
	}
	return best
}

func hasDashVideoQN(pd *biliPlayData, qn int) bool {
	if pd == nil || pd.Dash == nil || qn <= 0 {
		return false
	}
	for _, v := range pd.Dash.Video {
		if v.ID == qn && strings.TrimSpace(firstNonEmpty(v.BaseURL, v.BaseURL2)) != "" {
			return true
		}
	}
	return false
}

func isQNAdvertised(pd *biliPlayData, qn int) bool {
	if pd == nil || qn <= 0 {
		return false
	}
	for _, sf := range pd.SupportFormats {
		if sf.Quality == qn {
			return true
		}
	}
	return slices.Contains(pd.AcceptQuality, qn)
}

func mergeSupplementPlayData(base, sup *biliPlayData) {
	if base == nil || sup == nil || base.Dash == nil || sup.Dash == nil {
		return
	}
	seenV := make(map[string]struct{}, len(base.Dash.Video))
	for _, v := range base.Dash.Video {
		key := fmt.Sprintf("%d|%d|%s|%s", v.ID, v.CodecID, normalizeDashCodecWithID(v.Codecs, v.CodecID), firstNonEmpty(v.BaseURL, v.BaseURL2))
		seenV[key] = struct{}{}
	}
	for _, v := range sup.Dash.Video {
		key := fmt.Sprintf("%d|%d|%s|%s", v.ID, v.CodecID, normalizeDashCodecWithID(v.Codecs, v.CodecID), firstNonEmpty(v.BaseURL, v.BaseURL2))
		if _, dup := seenV[key]; !dup {
			seenV[key] = struct{}{}
			base.Dash.Video = append(base.Dash.Video, v)
		}
	}
	if len(base.Dash.Audio) == 0 && len(sup.Dash.Audio) > 0 {
		base.Dash.Audio = append(base.Dash.Audio, sup.Dash.Audio...)
	}
	if base.Dash.Dolby == nil && sup.Dash.Dolby != nil {
		base.Dash.Dolby = sup.Dash.Dolby
	}
	if base.Dash.Flac == nil && sup.Dash.Flac != nil {
		base.Dash.Flac = sup.Dash.Flac
	}
}

func isBilibiliVIPQuality(qn int) bool {
	return qn == 100 || qn >= 112
}

func isBilibiliLoginQuality(qn int) bool {
	return qn == 74 || qn == 80
}

func buildQualityDiscovery(pd *biliPlayData, requestedQN int, explicitQN bool, hasAuthCookie bool) (qualities []QualityOption, codecs []string, isVIPRequired bool) {
	if pd == nil {
		return nil, nil, false
	}
	hasDASH := pd.Dash != nil && len(pd.Dash.Video) > 0
	highestID := highestDashVideoID(pd)
	qMap := make(map[int]*QualityOption)
	codecSet := make(map[string]struct{})
	hasExplicitLockedHighTier := false

	addCodec := func(list *[]string, raw string, codecID int) {
		c := normalizeDashCodecWithID(raw, codecID)
		if c == "" {
			return
		}
		if !slices.Contains(*list, c) {
			*list = append(*list, c)
		}
		codecSet[c] = struct{}{}
	}

	for _, sf := range pd.SupportFormats {
		if sf.Quality <= 0 {
			continue
		}
		explicitLocked := sf.NeedVip || sf.NeedLogin
		if explicitLocked && sf.Quality > 80 {
			hasExplicitLockedHighTier = true
		}
		unlocked := sf.Quality <= highestID && !explicitLocked
		if !hasDASH && hasAuthCookie && !explicitLocked && pd.IsPreview != 1 {
			// Progressive `fnval=1` caps `pd.Quality` at 64/80 by format limitation, not account entitlement.
			unlocked = true
		}
		needVIP := sf.NeedVip || isBilibiliVIPQuality(sf.Quality)
		needLogin := sf.NeedLogin || (!needVIP && isBilibiliLoginQuality(sf.Quality))
		opt := &QualityOption{
			ID:        sf.Quality,
			Label:     qnToLabel(sf.Quality),
			Desc:      strings.TrimSpace(firstNonEmpty(sf.NewDescription, sf.DisplayDesc)),
			Unlocked:  unlocked,
			NeedLogin: needLogin,
			NeedVIP:   needVIP,
		}
		for _, rawC := range sf.Codecs {
			addCodec(&opt.Codecs, rawC, 0)
		}
		qMap[sf.Quality] = opt
	}

	for i, aq := range pd.AcceptQuality {
		if aq <= 0 {
			continue
		}
		if _, exists := qMap[aq]; !exists {
			desc := ""
			if i < len(pd.AcceptDescription) {
				desc = strings.TrimSpace(pd.AcceptDescription[i])
			}
			unlocked := aq <= highestID
			if !hasDASH && hasAuthCookie && pd.IsPreview != 1 && !hasExplicitLockedHighTier {
				unlocked = true
			}
			needVIP := isBilibiliVIPQuality(aq)
			needLogin := !needVIP && isBilibiliLoginQuality(aq)
			qMap[aq] = &QualityOption{
				ID:        aq,
				Label:     qnToLabel(aq),
				Desc:      desc,
				Unlocked:  unlocked,
				NeedLogin: needLogin,
				NeedVIP:   needVIP,
			}
		}
	}

	if pd.Dash != nil {
		for _, v := range pd.Dash.Video {
			if v.ID <= 0 {
				continue
			}
			opt, exists := qMap[v.ID]
			if !exists {
				needVIP := isBilibiliVIPQuality(v.ID)
				needLogin := !needVIP && isBilibiliLoginQuality(v.ID)
				opt = &QualityOption{
					ID:        v.ID,
					Label:     qnToLabel(v.ID),
					Unlocked:  true,
					NeedLogin: needLogin,
					NeedVIP:   needVIP,
				}
				qMap[v.ID] = opt
			} else {
				opt.Unlocked = true
			}
			addCodec(&opt.Codecs, v.Codecs, v.CodecID)
		}
	}

	if len(qMap) == 0 && pd.Quality > 0 {
		needVIP := isBilibiliVIPQuality(pd.Quality)
		needLogin := !needVIP && isBilibiliLoginQuality(pd.Quality)
		qMap[pd.Quality] = &QualityOption{
			ID:        pd.Quality,
			Label:     qnToLabel(pd.Quality),
			Unlocked:  true,
			NeedLogin: needLogin,
			NeedVIP:   needVIP,
		}
	}

	qualities = make([]QualityOption, 0, len(qMap))
	maxAdvertised := 0
	hasLockedAboveGuest := false
	for _, opt := range qMap {
		if opt.ID > maxAdvertised {
			maxAdvertised = opt.ID
		}
		if !opt.Unlocked && opt.ID > 80 {
			hasLockedAboveGuest = true
		}
		slices.SortFunc(opt.Codecs, func(a, b string) int {
			return cmp.Compare(dashCodecRank(a, ""), dashCodecRank(b, ""))
		})
		qualities = append(qualities, *opt)
	}
	slices.SortFunc(qualities, func(a, b QualityOption) int {
		return cmp.Compare(b.ID, a.ID)
	})

	for c := range codecSet {
		codecs = append(codecs, c)
	}
	slices.SortFunc(codecs, func(a, b string) int {
		return cmp.Compare(dashCodecRank(a, ""), dashCodecRank(b, ""))
	})

	if pd.IsPreview == 1 {
		isVIPRequired = true
	} else if !hasDASH && hasAuthCookie {
		// On authenticated progressive MP4 (`pd.Dash == nil`), only flag VIP when upstream
		// `support_formats` explicitly marks tiers above guest ceiling as locked.
		isVIPRequired = hasExplicitLockedHighTier && hasLockedAboveGuest
	} else if explicitQN && requestedQN > highestID && isQNAdvertised(pd, requestedQN) {
		isVIPRequired = true
	} else if (maxAdvertised > highestID && maxAdvertised >= 112) || hasLockedAboveGuest {
		isVIPRequired = true
	}
	return qualities, codecs, isVIPRequired
}

func normalizeDashCodecWithID(codecs string, codecID int) string {
	switch codecID {
	case 7:
		return "h264"
	case 12:
		return "h265"
	case 13:
		return "av1"
	}
	return normalizeDashCodec(codecs)
}

func codecToID(codec string, rawID int) int {
	if rawID == 7 || rawID == 12 || rawID == 13 {
		return rawID
	}
	switch codec {
	case "h264":
		return 7
	case "h265":
		return 12
	case "av1":
		return 13
	default:
		return rawID
	}
}

func normalizeDashAudioID(id int) int {
	// Bilibili Dolby Atmos sometimes reports 30255; normalize to canonical 30250.
	if id == 30255 {
		return 30250
	}
	return id
}

func audioFormatForID(id int, codec string) string {
	switch normalizeDashAudioID(id) {
	case 30251:
		return "flac"
	case 30250:
		return "ec3"
	}
	switch codec {
	case "flac":
		return "flac"
	case "dolby":
		return "ec3"
	default:
		return "m4s"
	}
}

// --- Bangumi / PGC API Models & Handlers ---

type pgcReviewUserResponse struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Result  *struct {
		Media *struct {
			MediaID  int64 `json:"media_id"`
			SeasonID int64 `json:"season_id"`
		} `json:"media"`
	} `json:"result"`
}

type pgcSeasonResponse struct {
	Code    int              `json:"code"`
	Message string           `json:"message"`
	Result  *pgcSeasonResult `json:"result"`
}

type pgcSeasonResult struct {
	SeasonID    int64        `json:"season_id"`
	SeasonTitle string       `json:"season_title"`
	Title       string       `json:"title"`
	Cover       string       `json:"cover"`
	Evaluate    string       `json:"evaluate"`
	UpInfo      *pgcUpInfo   `json:"up_info"`
	Stat        *pgcStat     `json:"stat"`
	Episodes    []pgcEpisode `json:"episodes"`
	Section     []pgcSection `json:"section"`
}

type pgcUpInfo struct {
	Mid    int64  `json:"mid"`
	Uname  string `json:"uname"`
	Avatar string `json:"avatar"`
}

type pgcStat struct {
	Views     *int64 `json:"views"`
	Likes     *int64 `json:"likes"`
	Reply     *int64 `json:"reply"`
	Favorites *int64 `json:"favorites"`
	Coins     *int64 `json:"coins"`
	Danmakus  *int64 `json:"danmakus"`
	Share     *int64 `json:"share"`
}

type pgcSection struct {
	ID       int64        `json:"id"`
	Title    string       `json:"title"`
	Episodes []pgcEpisode `json:"episodes"`
}

type pgcEpisode struct {
	ID        int64  `json:"id"` // ep_id
	Aid       int64  `json:"aid"`
	Bvid      string `json:"bvid"`
	Cid       int64  `json:"cid"`
	Title     string `json:"title"`
	LongTitle string `json:"long_title"`
	ShareCopy string `json:"share_copy"`
	Cover     string `json:"cover"`
	Duration  int64  `json:"duration"` // milliseconds in PGC season response
	PubTime   int64  `json:"pub_time"`
	Badge     string `json:"badge"`
	Link      string `json:"link"`
	Dimension struct {
		Width  int `json:"width"`
		Height int `json:"height"`
	} `json:"dimension"`
}

type pgcPlayResponse struct {
	Code    int           `json:"code"`
	Message string        `json:"message"`
	Result  *biliPlayData `json:"result"`
	Data    *biliPlayData `json:"data"`
}

func (p *Parser) fetchBangumiSeason(ctx context.Context, target *parsedBiliTarget, baseCookie string) (*pgcSeasonResult, string, error) {
	activeCookie := baseCookie
	seasonID := target.seasonID
	epID := target.epID

	if seasonID == "" && epID == "" && target.mediaID != "" {
		revURL := p.apiBaseURL + "/pgc/review/user?media_id=" + url.QueryEscape(target.mediaID)
		var revResp pgcReviewUserResponse
		usedCk, status, err := p.biliGetJSON(ctx, revURL, activeCookie, &revResp)
		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				return nil, usedCk, contract.WrapError(contract.CodeGatewayTimeout, "哔哩哔哩番剧信息请求超时", err)
			}
			return nil, usedCk, contract.WrapError(contract.CodeInternalError, "哔哩哔哩番剧媒体信息获取失败", err)
		}
		activeCookie = usedCk
		if status == http.StatusPreconditionFailed || revResp.Code == -412 || revResp.Code == -352 {
			return nil, activeCookie, contract.ErrTooManyRequests("触发哔哩哔哩风控限制，请稍后重试、完成扫码登录或配置 BILIBILI_COOKIE")
		}
		if revResp.Code != 0 || revResp.Result == nil || revResp.Result.Media == nil || revResp.Result.Media.SeasonID <= 0 {
			return nil, activeCookie, mapBiliAPIError(revResp.Code, revResp.Message)
		}
		seasonID = strconv.FormatInt(revResp.Result.Media.SeasonID, 10)
	}

	q := url.Values{}
	if epID != "" {
		q.Set("ep_id", epID)
	} else if seasonID != "" {
		q.Set("season_id", seasonID)
	} else {
		return nil, activeCookie, contract.ErrBadRequest("无效的哔哩哔哩番剧标识")
	}

	seasonURL := p.apiBaseURL + "/pgc/view/web/season?" + q.Encode()
	var seasonResp pgcSeasonResponse
	usedCk, status, err := p.biliGetJSON(ctx, seasonURL, activeCookie, &seasonResp)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, usedCk, contract.WrapError(contract.CodeGatewayTimeout, "哔哩哔哩番剧详情请求超时", err)
		}
		return nil, usedCk, contract.WrapError(contract.CodeInternalError, "哔哩哔哩番剧详情获取失败", err)
	}
	activeCookie = usedCk
	if status == http.StatusPreconditionFailed || seasonResp.Code == -412 || seasonResp.Code == -352 {
		return nil, activeCookie, contract.ErrTooManyRequests("触发哔哩哔哩风控限制，请稍后重试、完成扫码登录或配置 BILIBILI_COOKIE")
	}
	if seasonResp.Code != 0 || seasonResp.Result == nil {
		return nil, activeCookie, mapBiliAPIError(seasonResp.Code, seasonResp.Message)
	}
	return seasonResp.Result, activeCookie, nil
}

func flattenBangumiEpisodes(sr *pgcSeasonResult) ([]pgcEpisode, []UnifiedEpisode) {
	if sr == nil {
		return nil, nil
	}
	var raw []pgcEpisode
	var unified []UnifiedEpisode
	seasonIDStr := ""
	if sr.SeasonID > 0 {
		seasonIDStr = strconv.FormatInt(sr.SeasonID, 10)
	}
	authorName := ""
	if sr.UpInfo != nil {
		authorName = strings.TrimSpace(sr.UpInfo.Uname)
	}

	appendEp := func(sectionTitle string, ep pgcEpisode) {
		raw = append(raw, ep)
		durSec := ep.Duration
		if durSec >= 10000 {
			// PGC season API returns milliseconds; normalize to seconds.
			durSec = durSec / 1000
		}
		epTitle := formatBangumiEpisodeTitle(ep)
		bvid := ep.Bvid
		if bvid == "" && ep.Aid > 0 {
			bvid = AIDToBVID(ep.Aid)
		}
		epURL := ""
		if ep.ID > 0 {
			epURL = fmt.Sprintf("https://www.bilibili.com/bangumi/play/ep%d", ep.ID)
		} else if bvid != "" {
			epURL = "https://www.bilibili.com/video/" + bvid
		}
		unified = append(unified, UnifiedEpisode{
			Index:          len(unified) + 1,
			ContentType:    ContentTypeBangumi,
			Section:        sectionTitle,
			Title:          epTitle,
			Part:           strings.TrimSpace(ep.LongTitle),
			BVID:           bvid,
			AID:            int64ToNonZeroString(ep.Aid),
			CID:            int64ToNonZeroString(ep.Cid),
			EPID:           int64ToNonZeroString(ep.ID),
			SSID:           seasonIDStr,
			Page:           len(unified) + 1,
			Duration:       durSec,
			DurationFormat: formatDurationHMS(durSec),
			Cover:          toHTTPS(firstNonEmpty(ep.Cover, sr.Cover)),
			URL:            epURL,
			Badge:          strings.TrimSpace(ep.Badge),
			Author:         authorName,
			PubTime:        ep.PubTime,
		})
	}

	for _, ep := range sr.Episodes {
		appendEp("正片", ep)
	}
	for _, sec := range sr.Section {
		secTitle := strings.TrimSpace(sec.Title)
		for _, ep := range sec.Episodes {
			appendEp(secTitle, ep)
		}
	}
	return raw, unified
}

func formatBangumiEpisodeTitle(ep pgcEpisode) string {
	t := strings.TrimSpace(ep.Title)
	lt := strings.TrimSpace(ep.LongTitle)
	if t != "" && lt != "" && t != lt {
		return t + " " + lt
	}
	return firstNonEmpty(lt, t, strings.TrimSpace(ep.ShareCopy))
}

func selectBangumiEpisode(raw []pgcEpisode, target *parsedBiliTarget) (pgcEpisode, int, error) {
	if len(raw) == 0 {
		return pgcEpisode{}, 0, contract.ErrNotFound("该番剧/影视暂无可播放分集")
	}
	if target.epID != "" {
		wantID, _ := strconv.ParseInt(target.epID, 10, 64)
		for i, ep := range raw {
			if ep.ID == wantID {
				return ep, i + 1, nil
			}
		}
		return pgcEpisode{}, 0, contract.ErrNotFound("未找到指定的番剧分集 ep" + target.epID)
	}
	page := target.page
	if page <= 0 {
		page = 1
	}
	if page > len(raw) {
		return pgcEpisode{}, 0, contract.ErrBadRequest(fmt.Sprintf("请求的番剧分集不存在（共 %d 集，请求第 %d 集）", len(raw), page))
	}
	return raw[page-1], page, nil
}

func (p *Parser) fetchBangumiPlayData(
	ctx context.Context,
	ep pgcEpisode,
	activeCookie string,
	initialQN int,
	targetQN int,
	explicitQN bool,
	preferFormat string,
) (*biliPlayData, error) {
	playCookie := appendPlayURLPreferenceCookies(activeCookie)

	buildQuery := func(qn int, dashMode bool) url.Values {
		q := url.Values{}
		if ep.Bvid != "" {
			q.Set("bvid", ep.Bvid)
		} else if ep.Aid > 0 {
			q.Set("avid", strconv.FormatInt(ep.Aid, 10))
		}
		if ep.Cid > 0 {
			q.Set("cid", strconv.FormatInt(ep.Cid, 10))
		}
		if ep.ID > 0 {
			q.Set("ep_id", strconv.FormatInt(ep.ID, 10))
		}
		q.Set("qn", strconv.Itoa(qn))
		q.Set("fnver", "0")
		q.Set("fourk", "1")
		if dashMode {
			q.Set("fnval", "143312")
		} else {
			q.Set("fnval", "1")
		}
		return q
	}

	fetchOnce := func(qn int, dashMode bool) (*biliPlayData, int, string, error) {
		endpoint := p.apiBaseURL + "/pgc/player/web/playurl?" + buildQuery(qn, dashMode).Encode()
		var resp pgcPlayResponse
		_, status, err := p.biliGetJSON(ctx, endpoint, playCookie, &resp)
		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				return nil, status, "", contract.WrapError(contract.CodeGatewayTimeout, "哔哩哔哩番剧播放地址请求超时", err)
			}
			return nil, status, "", contract.WrapError(contract.CodeInternalError, "哔哩哔哩番剧播放地址获取失败", err)
		}
		if status == http.StatusPreconditionFailed || resp.Code == -412 || resp.Code == -352 {
			return nil, status, "", contract.ErrTooManyRequests("触发哔哩哔哩风控限制，请稍后重试、完成扫码登录或配置 BILIBILI_COOKIE")
		}
		pd := resp.Result
		if pd == nil {
			pd = resp.Data
		}
		if resp.Code != 0 || pd == nil {
			return nil, resp.Code, resp.Message, nil
		}
		if pd.IsDRM {
			return nil, 0, "", contract.ErrBadRequest("该视频受 DRM 版权保护，暂不支持解析下载")
		}
		return pd, 0, "", nil
	}

	wantDASH := preferFormat != "mp4" && preferFormat != "durl" && preferFormat != "progressive"
	if wantDASH {
		pd, apiCode, apiMsg, err := fetchOnce(initialQN, true)
		if err != nil {
			return nil, err
		}
		if pd != nil && hasPlayableStream(pd) {
			if explicitQN && targetQN > 0 && targetQN != initialQN &&
				targetQN <= highestDashVideoID(pd) && !hasDashVideoQN(pd, targetQN) && isQNAdvertised(pd, targetQN) {
				if sup, _, _, supErr := fetchOnce(targetQN, true); supErr == nil && sup != nil {
					mergeSupplementPlayData(pd, sup)
				}
			}
			return pd, nil
		}
		if apiCode != 0 && preferFormat == "dash" {
			return nil, mapBiliAPIError(apiCode, apiMsg)
		}
	}

	pd, apiCode, apiMsg, err := fetchOnce(targetQN, false)
	if err != nil {
		return nil, err
	}
	if pd == nil {
		return nil, mapBiliAPIError(apiCode, apiMsg)
	}
	return pd, nil
}

// --- Cheese / Courses API Models & Handlers ---

type cheeseSeasonResponse struct {
	Code    int                 `json:"code"`
	Message string              `json:"message"`
	Data    *cheeseSeasonResult `json:"data"`
}

type cheeseSeasonResult struct {
	SeasonID int64  `json:"season_id"`
	Title    string `json:"title"`
	Subtitle string `json:"subtitle"`
	Cover    string `json:"cover"`
	UpInfo   *struct {
		Mid    int64  `json:"mid"`
		Uname  string `json:"uname"`
		Avatar string `json:"avatar"`
	} `json:"up_info"`
	Stat *struct {
		Play *int64 `json:"play"`
	} `json:"stat"`
	Episodes []cheeseEpisode `json:"episodes"`
}

type cheeseEpisode struct {
	ID          int64  `json:"id"` // ep_id
	Aid         int64  `json:"aid"`
	Cid         int64  `json:"cid"`
	Title       string `json:"title"`
	Cover       string `json:"cover"`
	Duration    int64  `json:"duration"`
	ReleaseDate int64  `json:"release_date"`
	Label       string `json:"label"`
	Status      int    `json:"status"`
}

func (p *Parser) fetchCheeseSeason(ctx context.Context, target *parsedBiliTarget, baseCookie string) (*cheeseSeasonResult, string, error) {
	q := url.Values{}
	if target.epID != "" {
		q.Set("ep_id", target.epID)
	} else if target.seasonID != "" {
		q.Set("season_id", target.seasonID)
	} else {
		return nil, baseCookie, contract.ErrBadRequest("无效的哔哩哔哩课程标识")
	}

	endpoint := p.apiBaseURL + "/pugv/view/web/season/v2?" + q.Encode()
	var resp cheeseSeasonResponse
	usedCk, status, err := p.biliGetJSON(ctx, endpoint, baseCookie, &resp)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, usedCk, contract.WrapError(contract.CodeGatewayTimeout, "哔哩哔哩课程详情请求超时", err)
		}
		return nil, usedCk, contract.WrapError(contract.CodeInternalError, "哔哩哔哩课程详情获取失败", err)
	}
	if status == http.StatusPreconditionFailed || resp.Code == -412 || resp.Code == -352 {
		return nil, usedCk, contract.ErrTooManyRequests("触发哔哩哔哩风控限制，请稍后重试、完成扫码登录或配置 BILIBILI_COOKIE")
	}
	if resp.Code != 0 || resp.Data == nil {
		return nil, usedCk, mapBiliAPIError(resp.Code, resp.Message)
	}
	return resp.Data, usedCk, nil
}

func flattenCheeseEpisodes(cs *cheeseSeasonResult) []UnifiedEpisode {
	if cs == nil {
		return nil
	}
	seasonIDStr := int64ToNonZeroString(cs.SeasonID)
	author := ""
	if cs.UpInfo != nil {
		author = strings.TrimSpace(cs.UpInfo.Uname)
	}
	out := make([]UnifiedEpisode, 0, len(cs.Episodes))
	for i, ep := range cs.Episodes {
		bvid := ""
		if ep.Aid > 0 {
			bvid = AIDToBVID(ep.Aid)
		}
		epURL := ""
		if ep.ID > 0 {
			epURL = fmt.Sprintf("https://www.bilibili.com/cheese/play/ep%d", ep.ID)
		}
		out = append(out, UnifiedEpisode{
			Index:          i + 1,
			ContentType:    ContentTypeCheese,
			Title:          strings.TrimSpace(ep.Title),
			BVID:           bvid,
			AID:            int64ToNonZeroString(ep.Aid),
			CID:            int64ToNonZeroString(ep.Cid),
			EPID:           int64ToNonZeroString(ep.ID),
			SSID:           seasonIDStr,
			Page:           i + 1,
			Duration:       ep.Duration,
			DurationFormat: formatDurationHMS(ep.Duration),
			Cover:          toHTTPS(firstNonEmpty(ep.Cover, cs.Cover)),
			URL:            epURL,
			Badge:          strings.TrimSpace(ep.Label),
			Author:         author,
			PubTime:        ep.ReleaseDate,
		})
	}
	return out
}

func selectCheeseEpisode(cs *cheeseSeasonResult, target *parsedBiliTarget) (cheeseEpisode, int, error) {
	if cs == nil || len(cs.Episodes) == 0 {
		return cheeseEpisode{}, 0, contract.ErrNotFound("该课程暂无可播放课时")
	}
	if target.epID != "" {
		wantID, _ := strconv.ParseInt(target.epID, 10, 64)
		for i, ep := range cs.Episodes {
			if ep.ID == wantID {
				return ep, i + 1, nil
			}
		}
		return cheeseEpisode{}, 0, contract.ErrNotFound("未找到指定的课程分集 ep" + target.epID)
	}
	page := target.page
	if page <= 0 {
		page = 1
	}
	if page > len(cs.Episodes) {
		return cheeseEpisode{}, 0, contract.ErrBadRequest(fmt.Sprintf("请求的课程分集不存在（共 %d 集，请求第 %d 集）", len(cs.Episodes), page))
	}
	return cs.Episodes[page-1], page, nil
}

func (p *Parser) fetchCheesePlayData(
	ctx context.Context,
	ep cheeseEpisode,
	activeCookie string,
	initialQN int,
	targetQN int,
	explicitQN bool,
	preferFormat string,
) (*biliPlayData, error) {
	playCookie := appendPlayURLPreferenceCookies(activeCookie)

	buildQuery := func(qn int, dashMode bool) url.Values {
		q := url.Values{}
		if ep.Aid > 0 {
			q.Set("avid", strconv.FormatInt(ep.Aid, 10))
		}
		if ep.Cid > 0 {
			q.Set("cid", strconv.FormatInt(ep.Cid, 10))
		}
		if ep.ID > 0 {
			q.Set("ep_id", strconv.FormatInt(ep.ID, 10))
		}
		q.Set("qn", strconv.Itoa(qn))
		q.Set("fnver", "0")
		q.Set("fourk", "1")
		if dashMode {
			q.Set("fnval", "4048")
		} else {
			q.Set("fnval", "1")
		}
		return q
	}

	fetchOnce := func(qn int, dashMode bool) (*biliPlayData, int, string, error) {
		endpoint := p.apiBaseURL + "/pugv/player/web/playurl?" + buildQuery(qn, dashMode).Encode()

		var resp biliPlayResponse
		_, status, err := p.biliGetJSON(ctx, endpoint, playCookie, &resp)
		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				return nil, status, "", contract.WrapError(contract.CodeGatewayTimeout, "哔哩哔哩课程播放地址请求超时", err)
			}
			return nil, status, "", contract.WrapError(contract.CodeInternalError, "哔哩哔哩课程播放地址获取失败", err)
		}
		if status == http.StatusPreconditionFailed || resp.Code == -412 || resp.Code == -352 {
			return nil, status, "", contract.ErrTooManyRequests("触发哔哩哔哩风控限制，请稍后重试、完成扫码登录或配置 BILIBILI_COOKIE")
		}
		if resp.Code != 0 || resp.Data == nil {
			return nil, resp.Code, resp.Message, nil
		}
		if resp.Data.IsDRM {
			return nil, 0, "", contract.ErrBadRequest("该视频受 DRM 版权保护，暂不支持解析下载")
		}
		return resp.Data, 0, "", nil
	}

	wantDASH := preferFormat != "mp4" && preferFormat != "durl" && preferFormat != "progressive"
	if wantDASH {
		pd, apiCode, apiMsg, err := fetchOnce(initialQN, true)
		if err != nil {
			return nil, err
		}
		if pd != nil && hasPlayableStream(pd) {
			if explicitQN && targetQN > 0 && targetQN != initialQN &&
				targetQN <= highestDashVideoID(pd) && !hasDashVideoQN(pd, targetQN) && isQNAdvertised(pd, targetQN) {
				if sup, _, _, supErr := fetchOnce(targetQN, true); supErr == nil && sup != nil {
					mergeSupplementPlayData(pd, sup)
				}
			}
			return pd, nil
		}
		if apiCode != 0 && preferFormat == "dash" {
			return nil, mapBiliAPIError(apiCode, apiMsg)
		}
	}

	pd, apiCode, apiMsg, err := fetchOnce(targetQN, false)
	if err != nil {
		return nil, err
	}
	if pd == nil {
		return nil, mapBiliAPIError(apiCode, apiMsg)
	}
	return pd, nil
}

// --- Favlist / Collection / Series / Space List Fetchers ---

func (p *Parser) fetchFavlistCollection(ctx context.Context, target *parsedBiliTarget, baseCookie string, page, pageSize int) (*EpisodeCollection, string, error) {
	if page <= 0 {
		page = 1
	}
	pageSize = clampPageSize(pageSize)
	activeCookie := baseCookie
	fid := target.mediaID

	if fid == "" && target.mid != "" {
		// Resolve default created favlist folder ID when `/favlist` omits `?fid=`.
		folderURL := p.apiBaseURL + "/x/v3/fav/folder/created/list-all?up_mid=" + url.QueryEscape(target.mid)
		var folderResp struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
			Data    *struct {
				List []struct {
					ID int64 `json:"id"`
				} `json:"list"`
			} `json:"data"`
		}
		usedCk, _, err := p.biliGetJSON(ctx, folderURL, activeCookie, &folderResp)
		activeCookie = usedCk
		if err == nil && folderResp.Code == 0 && folderResp.Data != nil && len(folderResp.Data.List) > 0 && folderResp.Data.List[0].ID > 0 {
			fid = strconv.FormatInt(folderResp.Data.List[0].ID, 10)
		}
	}
	if fid == "" {
		return nil, activeCookie, contract.ErrBadRequest("收藏夹链接缺少 fid/media_id 参数")
	}

	q := url.Values{}
	q.Set("media_id", fid)
	q.Set("pn", strconv.Itoa(page))
	q.Set("ps", strconv.Itoa(pageSize))
	q.Set("platform", "web")
	endpoint := p.apiBaseURL + "/x/v3/fav/resource/list?" + q.Encode()

	var resp struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
		Data    *struct {
			Info *struct {
				ID         int64  `json:"id"`
				Title      string `json:"title"`
				Cover      string `json:"cover"`
				MediaCount int    `json:"media_count"`
				Upper      struct {
					Mid  int64  `json:"mid"`
					Name string `json:"name"`
				} `json:"upper"`
			} `json:"info"`
			Medias []struct {
				ID       int64  `json:"id"`
				Bvid     string `json:"bvid"`
				Title    string `json:"title"`
				Cover    string `json:"cover"`
				Duration int64  `json:"duration"`
				PubTime  int64  `json:"pubtime"`
				Page     int    `json:"page"`
				Attr     int    `json:"attr"`
				Upper    struct {
					Mid  int64  `json:"mid"`
					Name string `json:"name"`
				} `json:"upper"`
				UGC struct {
					FirstCid int64 `json:"first_cid"`
				} `json:"ugc"`
			} `json:"medias"`
			HasMore bool `json:"has_more"`
		} `json:"data"`
	}

	usedCk, status, err := p.biliGetJSON(ctx, endpoint, activeCookie, &resp)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, usedCk, contract.WrapError(contract.CodeGatewayTimeout, "哔哩哔哩收藏夹请求超时", err)
		}
		return nil, usedCk, contract.WrapError(contract.CodeInternalError, "哔哩哔哩收藏夹获取失败", err)
	}
	if status == http.StatusPreconditionFailed || resp.Code == -412 || resp.Code == -352 {
		return nil, usedCk, contract.ErrTooManyRequests("触发哔哩哔哩风控限制，请稍后重试、完成扫码登录或配置 BILIBILI_COOKIE")
	}
	if resp.Code != 0 || resp.Data == nil {
		return nil, usedCk, mapBiliAPIError(resp.Code, resp.Message)
	}

	col := &EpisodeCollection{
		ContentType: ContentTypeFavlist,
		ID:          fid,
		Page:        page,
		PageSize:    pageSize,
		HasMore:     resp.Data.HasMore,
		Episodes:    make([]UnifiedEpisode, 0, len(resp.Data.Medias)),
	}
	if resp.Data.Info != nil {
		col.Title = strings.TrimSpace(resp.Data.Info.Title)
		col.Cover = toHTTPS(resp.Data.Info.Cover)
		col.Total = resp.Data.Info.MediaCount
		col.Author = strings.TrimSpace(resp.Data.Info.Upper.Name)
		col.AuthorID = int64ToNonZeroString(resp.Data.Info.Upper.Mid)
	}
	for _, m := range resp.Data.Medias {
		// Skip deleted/invalid favlist placeholders (`attr == 9` or empty bvid & id <= 0).
		bvid := matchBVID(m.Bvid)
		if bvid == "" && m.ID > 0 {
			bvid = AIDToBVID(m.ID)
		}
		if bvid == "" || m.Attr == 9 {
			continue
		}
		col.Episodes = append(col.Episodes, UnifiedEpisode{
			Index:          len(col.Episodes) + 1,
			ContentType:    ContentTypeUGC,
			Title:          strings.TrimSpace(m.Title),
			BVID:           bvid,
			AID:            int64ToNonZeroString(m.ID),
			CID:            int64ToNonZeroString(m.UGC.FirstCid),
			Page:           1,
			Duration:       m.Duration,
			DurationFormat: formatDurationHMS(m.Duration),
			Cover:          toHTTPS(m.Cover),
			URL:            "https://www.bilibili.com/video/" + bvid,
			Author:         strings.TrimSpace(m.Upper.Name),
			PubTime:        m.PubTime,
		})
	}
	if col.Total == 0 {
		col.Total = len(col.Episodes)
	}
	return col, usedCk, nil
}

func (p *Parser) fetchSeasonOrSeriesCollection(ctx context.Context, target *parsedBiliTarget, baseCookie string, page, pageSize int) (*EpisodeCollection, string, error) {
	if page <= 0 {
		page = 1
	}
	pageSize = clampPageSize(pageSize)
	activeCookie := baseCookie

	isSeries := target.kind == ContentTypeSeriesList || target.listHint == "series"
	var preloadedSeriesTitle string
	if target.listHint == "" && target.listID != "" {
		// Disambiguate season vs series by probing `/x/series/series?series_id=`.
		probeURL := p.apiBaseURL + "/x/series/series?series_id=" + url.QueryEscape(target.listID)
		var probeResp struct {
			Code int `json:"code"`
			Data *struct {
				Meta *struct {
					SeriesID int64  `json:"series_id"`
					Name     string `json:"name"`
				} `json:"meta"`
			} `json:"data"`
		}
		usedCk, status, err := p.biliGetJSON(ctx, probeURL, activeCookie, &probeResp)
		activeCookie = usedCk
		if err == nil && status >= 200 && status < 300 && probeResp.Code == 0 &&
			probeResp.Data != nil && probeResp.Data.Meta != nil && probeResp.Data.Meta.SeriesID > 0 {
			isSeries = true
			preloadedSeriesTitle = strings.TrimSpace(probeResp.Data.Meta.Name)
		}
	}

	if isSeries {
		return p.fetchSeriesArchives(ctx, target, activeCookie, page, pageSize, preloadedSeriesTitle)
	}
	return p.fetchSeasonArchives(ctx, target, activeCookie, page, pageSize)
}

func (p *Parser) fetchSeasonArchives(ctx context.Context, target *parsedBiliTarget, activeCookie string, page, pageSize int) (*EpisodeCollection, string, error) {
	q := url.Values{}
	q.Set("mid", target.mid)
	q.Set("season_id", target.listID)
	q.Set("sort_reverse", "false")
	q.Set("page_num", strconv.Itoa(page))
	q.Set("page_size", strconv.Itoa(pageSize))
	endpoint := p.apiBaseURL + "/x/polymer/web-space/seasons_archives_list?" + q.Encode()

	var resp struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
		Data    *struct {
			Meta *struct {
				SeasonID int64  `json:"season_id"`
				Mid      int64  `json:"mid"`
				Name     string `json:"name"`
				Cover    string `json:"cover"`
				Total    int    `json:"total"`
			} `json:"meta"`
			Page *struct {
				PageNum  int `json:"page_num"`
				PageSize int `json:"page_size"`
				Total    int `json:"total"`
			} `json:"page"`
			Archives []struct {
				Aid      int64  `json:"aid"`
				Bvid     string `json:"bvid"`
				Title    string `json:"title"`
				Pic      string `json:"pic"`
				Duration int64  `json:"duration"`
				PubDate  int64  `json:"pubdate"`
			} `json:"archives"`
		} `json:"data"`
	}

	usedCk, status, err := p.biliGetJSON(ctx, endpoint, activeCookie, &resp)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, usedCk, contract.WrapError(contract.CodeGatewayTimeout, "哔哩哔哩合集列表请求超时", err)
		}
		return nil, usedCk, contract.WrapError(contract.CodeInternalError, "哔哩哔哩合集列表获取失败", err)
	}
	if status == http.StatusPreconditionFailed || resp.Code == -412 || resp.Code == -352 {
		return nil, usedCk, contract.ErrTooManyRequests("触发哔哩哔哩风控限制，请稍后重试、完成扫码登录或配置 BILIBILI_COOKIE")
	}
	if resp.Code != 0 || resp.Data == nil {
		return nil, usedCk, mapBiliAPIError(resp.Code, resp.Message)
	}

	total := len(resp.Data.Archives)
	if resp.Data.Page != nil && resp.Data.Page.Total > 0 {
		total = resp.Data.Page.Total
	} else if resp.Data.Meta != nil && resp.Data.Meta.Total > 0 {
		total = resp.Data.Meta.Total
	}

	col := &EpisodeCollection{
		ContentType: ContentTypeSeasonList,
		ID:          target.listID,
		AuthorID:    target.mid,
		Page:        page,
		PageSize:    pageSize,
		Total:       total,
		HasMore:     page*pageSize < total,
		Episodes:    make([]UnifiedEpisode, 0, len(resp.Data.Archives)),
	}
	if resp.Data.Meta != nil {
		col.Title = strings.TrimSpace(resp.Data.Meta.Name)
		col.Cover = toHTTPS(resp.Data.Meta.Cover)
	}
	for _, a := range resp.Data.Archives {
		bvid := matchBVID(a.Bvid)
		if bvid == "" && a.Aid > 0 {
			bvid = AIDToBVID(a.Aid)
		}
		if bvid == "" {
			continue
		}
		col.Episodes = append(col.Episodes, UnifiedEpisode{
			Index:          len(col.Episodes) + 1,
			ContentType:    ContentTypeUGC,
			Title:          strings.TrimSpace(a.Title),
			BVID:           bvid,
			AID:            int64ToNonZeroString(a.Aid),
			Page:           1,
			Duration:       a.Duration,
			DurationFormat: formatDurationHMS(a.Duration),
			Cover:          toHTTPS(a.Pic),
			URL:            "https://www.bilibili.com/video/" + bvid,
			PubTime:        a.PubDate,
		})
	}
	return col, usedCk, nil
}

func (p *Parser) fetchSeriesArchives(ctx context.Context, target *parsedBiliTarget, activeCookie string, page, pageSize int, preloadedTitle string) (*EpisodeCollection, string, error) {
	seriesTitle := strings.TrimSpace(preloadedTitle)
	if seriesTitle == "" {
		metaURL := p.apiBaseURL + "/x/series/series?series_id=" + url.QueryEscape(target.listID)
		var metaResp struct {
			Code int `json:"code"`
			Data *struct {
				Meta *struct {
					Name string `json:"name"`
				} `json:"meta"`
			} `json:"data"`
		}
		if ck, status, err := p.biliGetJSON(ctx, metaURL, activeCookie, &metaResp); err == nil && status >= 200 && status < 300 && metaResp.Code == 0 && metaResp.Data != nil && metaResp.Data.Meta != nil {
			activeCookie = ck
			seriesTitle = strings.TrimSpace(metaResp.Data.Meta.Name)
		}
	}

	q := url.Values{}
	q.Set("mid", target.mid)
	q.Set("series_id", target.listID)
	q.Set("only_normal", "true")
	q.Set("sort", "desc")
	q.Set("pn", strconv.Itoa(page))
	q.Set("ps", strconv.Itoa(pageSize))
	endpoint := p.apiBaseURL + "/x/series/archives?" + q.Encode()

	var resp struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
		Data    *struct {
			Page *struct {
				Num   int `json:"num"`
				Size  int `json:"size"`
				Total int `json:"total"`
			} `json:"page"`
			Archives []struct {
				Aid      int64  `json:"aid"`
				Bvid     string `json:"bvid"`
				Title    string `json:"title"`
				Pic      string `json:"pic"`
				Duration int64  `json:"duration"`
				PubDate  int64  `json:"pubdate"`
			} `json:"archives"`
		} `json:"data"`
	}

	usedCk, status, err := p.biliGetJSON(ctx, endpoint, activeCookie, &resp)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, usedCk, contract.WrapError(contract.CodeGatewayTimeout, "哔哩哔哩视频列表请求超时", err)
		}
		return nil, usedCk, contract.WrapError(contract.CodeInternalError, "哔哩哔哩视频列表获取失败", err)
	}
	if status == http.StatusPreconditionFailed || resp.Code == -412 || resp.Code == -352 {
		return nil, usedCk, contract.ErrTooManyRequests("触发哔哩哔哩风控限制，请稍后重试、完成扫码登录或配置 BILIBILI_COOKIE")
	}
	if resp.Code != 0 || resp.Data == nil {
		return nil, usedCk, mapBiliAPIError(resp.Code, resp.Message)
	}

	total := len(resp.Data.Archives)
	if resp.Data.Page != nil && resp.Data.Page.Total > 0 {
		total = resp.Data.Page.Total
	}
	col := &EpisodeCollection{
		ContentType: ContentTypeSeriesList,
		ID:          target.listID,
		Title:       seriesTitle,
		AuthorID:    target.mid,
		Page:        page,
		PageSize:    pageSize,
		Total:       total,
		HasMore:     page*pageSize < total,
		Episodes:    make([]UnifiedEpisode, 0, len(resp.Data.Archives)),
	}
	for _, a := range resp.Data.Archives {
		bvid := matchBVID(a.Bvid)
		if bvid == "" && a.Aid > 0 {
			bvid = AIDToBVID(a.Aid)
		}
		if bvid == "" {
			continue
		}
		col.Episodes = append(col.Episodes, UnifiedEpisode{
			Index:          len(col.Episodes) + 1,
			ContentType:    ContentTypeUGC,
			Title:          strings.TrimSpace(a.Title),
			BVID:           bvid,
			AID:            int64ToNonZeroString(a.Aid),
			Page:           1,
			Duration:       a.Duration,
			DurationFormat: formatDurationHMS(a.Duration),
			Cover:          toHTTPS(a.Pic),
			URL:            "https://www.bilibili.com/video/" + bvid,
			PubTime:        a.PubDate,
		})
	}
	return col, usedCk, nil
}

func (p *Parser) fetchSpaceCollection(ctx context.Context, target *parsedBiliTarget, baseCookie string, page, pageSize int) (*EpisodeCollection, string, error) {
	if page <= 0 {
		page = 1
	}
	pageSize = clampPageSize(pageSize)
	activeCookie := baseCookie

	if tok := p.EnsureBiliTicket(ctx, activeCookie); tok != "" {
		activeCookie = appendBiliTicketCookie(activeCookie, tok)
	}

	var authorName, authorAvatar string
	cardURL := p.apiBaseURL + "/x/web-interface/card?mid=" + url.QueryEscape(target.mid)
	var cardResp struct {
		Code int `json:"code"`
		Data *struct {
			Card *struct {
				Name string `json:"name"`
				Face string `json:"face"`
			} `json:"card"`
		} `json:"data"`
	}
	if ck, status, err := p.biliGetJSON(ctx, cardURL, activeCookie, &cardResp); err == nil && status >= 200 && status < 300 && cardResp.Code == 0 && cardResp.Data != nil && cardResp.Data.Card != nil {
		activeCookie = ck
		authorName = strings.TrimSpace(cardResp.Data.Card.Name)
		authorAvatar = toHTTPS(cardResp.Data.Card.Face)
	}

	q := url.Values{}
	q.Set("mid", target.mid)
	q.Set("pn", strconv.Itoa(page))
	q.Set("ps", strconv.Itoa(pageSize))
	q.Set("order", "pubdate")

	queryStr := q.Encode()
	if signed, err := p.SignWBIQuery(ctx, q, activeCookie); err == nil && signed != "" {
		queryStr = signed
	}
	endpoint := p.apiBaseURL + "/x/space/wbi/arc/search?" + queryStr

	var resp struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
		Data    *struct {
			List *struct {
				Vlist []struct {
					Aid         int64  `json:"aid"`
					Bvid        string `json:"bvid"`
					Title       string `json:"title"`
					Description string `json:"description"`
					Pic         string `json:"pic"`
					Length      string `json:"length"`
					Created     int64  `json:"created"`
					Author      string `json:"author"`
					Mid         int64  `json:"mid"`
				} `json:"vlist"`
			} `json:"list"`
			Page *struct {
				Pn    int `json:"pn"`
				Ps    int `json:"ps"`
				Count int `json:"count"`
			} `json:"page"`
		} `json:"data"`
	}

	usedCk, status, err := p.biliGetJSON(ctx, endpoint, activeCookie, &resp)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, usedCk, contract.WrapError(contract.CodeGatewayTimeout, "哔哩哔哩UP主投稿列表请求超时", err)
		}
		return nil, usedCk, contract.WrapError(contract.CodeInternalError, "哔哩哔哩UP主投稿列表获取失败", err)
	}
	if status == http.StatusPreconditionFailed || resp.Code == -412 || resp.Code == -352 {
		return nil, usedCk, contract.ErrTooManyRequests("触发哔哩哔哩风控限制，请稍后重试、完成扫码登录或配置 BILIBILI_COOKIE")
	}
	if resp.Code != 0 || resp.Data == nil || resp.Data.List == nil {
		return nil, usedCk, mapBiliAPIError(resp.Code, resp.Message)
	}

	total := len(resp.Data.List.Vlist)
	if resp.Data.Page != nil && resp.Data.Page.Count > 0 {
		total = resp.Data.Page.Count
	}
	col := &EpisodeCollection{
		ContentType: ContentTypeSpace,
		ID:          target.mid,
		Title:       authorName,
		Cover:       authorAvatar,
		Author:      authorName,
		AuthorID:    target.mid,
		Page:        page,
		PageSize:    pageSize,
		Total:       total,
		HasMore:     page*pageSize < total,
		Episodes:    make([]UnifiedEpisode, 0, len(resp.Data.List.Vlist)),
	}
	for _, v := range resp.Data.List.Vlist {
		bvid := matchBVID(v.Bvid)
		if bvid == "" && v.Aid > 0 {
			bvid = AIDToBVID(v.Aid)
		}
		if bvid == "" {
			continue
		}
		dur := parseSpaceDuration(v.Length)
		epAuthor := firstNonEmpty(strings.TrimSpace(v.Author), authorName)
		if col.Author == "" && epAuthor != "" {
			col.Author = epAuthor
			col.Title = epAuthor
		}
		col.Episodes = append(col.Episodes, UnifiedEpisode{
			Index:          len(col.Episodes) + 1,
			ContentType:    ContentTypeUGC,
			Title:          strings.TrimSpace(v.Title),
			BVID:           bvid,
			AID:            int64ToNonZeroString(v.Aid),
			Page:           1,
			Duration:       dur,
			DurationFormat: formatDurationHMS(dur),
			Cover:          toHTTPS(v.Pic),
			URL:            "https://www.bilibili.com/video/" + bvid,
			Author:         epAuthor,
			PubTime:        v.Created,
		})
	}
	return col, usedCk, nil
}

func parseSpaceDuration(raw string) int64 {
	parts := strings.Split(strings.TrimSpace(raw), ":")
	if len(parts) == 2 {
		m, err1 := strconv.ParseInt(parts[0], 10, 64)
		s, err2 := strconv.ParseInt(parts[1], 10, 64)
		if err1 == nil && err2 == nil && m >= 0 && s >= 0 {
			return m*60 + s
		}
	}
	if len(parts) == 3 {
		h, err1 := strconv.ParseInt(parts[0], 10, 64)
		m, err2 := strconv.ParseInt(parts[1], 10, 64)
		s, err3 := strconv.ParseInt(parts[2], 10, 64)
		if err1 == nil && err2 == nil && err3 == nil && h >= 0 && m >= 0 && s >= 0 {
			return h*3600 + m*60 + s
		}
	}
	return 0
}

func int64ToNonZeroString(v int64) string {
	if v <= 0 {
		return ""
	}
	return strconv.FormatInt(v, 10)
}

func hasPlayableStream(pd *biliPlayData) bool {
	if pd == nil {
		return false
	}
	if pd.Dash != nil {
		for _, v := range pd.Dash.Video {
			if strings.TrimSpace(firstNonEmpty(v.BaseURL, v.BaseURL2)) != "" {
				return true
			}
		}
	}
	return len(pd.Durl) > 0 && strings.TrimSpace(pd.Durl[0].URL) != ""
}

func buildUGCEpisodes(vd *biliViewData) []UnifiedEpisode {
	if vd == nil {
		return nil
	}
	bvid := vd.Bvid
	if bvid == "" && vd.Aid > 0 {
		bvid = AIDToBVID(vd.Aid)
	}
	aidStr := int64ToNonZeroString(vd.Aid)
	author := strings.TrimSpace(vd.Owner.Name)
	cover := toHTTPS(vd.Pic)

	// Multi-P video episodes
	if len(vd.Pages) > 1 {
		out := make([]UnifiedEpisode, 0, len(vd.Pages))
		for idx, pg := range vd.Pages {
			pNum := pg.Page
			if pNum <= 0 {
				pNum = idx + 1
			}
			epURL := ""
			if bvid != "" {
				epURL = fmt.Sprintf("https://www.bilibili.com/video/%s?p=%d", bvid, pNum)
			}
			out = append(out, UnifiedEpisode{
				Index:          idx + 1,
				ContentType:    ContentTypeUGC,
				Title:          strings.TrimSpace(vd.Title),
				Part:           strings.TrimSpace(pg.Part),
				BVID:           bvid,
				AID:            aidStr,
				CID:            int64ToNonZeroString(pg.Cid),
				Page:           pNum,
				Duration:       pg.Duration,
				DurationFormat: formatDurationHMS(pg.Duration),
				Cover:          cover,
				URL:            epURL,
				Author:         author,
				PubTime:        vd.Pubdate,
			})
		}
		return out
	}

	// UGC Season collection episodes (when single-P video belongs to a ugc_season)
	if vd.UgcSeason != nil && vd.UgcSeason.ID > 0 {
		var out []UnifiedEpisode
		for _, sec := range vd.UgcSeason.Sections {
			secTitle := strings.TrimSpace(sec.Title)
			for _, ep := range sec.Episodes {
				epBV := ep.Bvid
				if epBV == "" && ep.Aid > 0 {
					epBV = AIDToBVID(ep.Aid)
				}
				epURL := ""
				if epBV != "" {
					epURL = "https://www.bilibili.com/video/" + epBV
				}
				out = append(out, UnifiedEpisode{
					Index:          len(out) + 1,
					ContentType:    ContentTypeUGC,
					Section:        secTitle,
					Title:          strings.TrimSpace(ep.Title),
					BVID:           epBV,
					AID:            int64ToNonZeroString(ep.Aid),
					CID:            int64ToNonZeroString(ep.Cid),
					Page:           1,
					Duration:       ep.Page.Duration,
					DurationFormat: formatDurationHMS(ep.Page.Duration),
					Cover:          toHTTPS(vd.UgcSeason.Cover),
					URL:            epURL,
					Author:         author,
				})
			}
		}
		if len(out) > 0 {
			return out
		}
	}

	// Single-episode UGC entry
	epURL := ""
	if bvid != "" {
		epURL = "https://www.bilibili.com/video/" + bvid
	}
	cid := vd.Cid
	dur := vd.Duration
	part := ""
	if len(vd.Pages) == 1 {
		if vd.Pages[0].Cid > 0 {
			cid = vd.Pages[0].Cid
		}
		if vd.Pages[0].Duration > 0 {
			dur = vd.Pages[0].Duration
		}
		part = strings.TrimSpace(vd.Pages[0].Part)
	}
	return []UnifiedEpisode{{
		Index:          1,
		ContentType:    ContentTypeUGC,
		Title:          strings.TrimSpace(vd.Title),
		Part:           part,
		BVID:           bvid,
		AID:            aidStr,
		CID:            int64ToNonZeroString(cid),
		Page:           1,
		Duration:       dur,
		DurationFormat: formatDurationHMS(dur),
		Cover:          cover,
		URL:            epURL,
		Author:         author,
		PubTime:        vd.Pubdate,
	}}
}
