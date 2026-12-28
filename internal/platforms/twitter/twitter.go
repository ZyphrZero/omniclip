package twitter

import (
	"context"
	"errors"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/httpx"
	"github.com/ZyphrZero/omniclip/internal/platforms/douyin"
	"github.com/ZyphrZero/omniclip/internal/registry"
	"github.com/ZyphrZero/omniclip/internal/shareurl"
)

var (
	reTweetStatusPath = regexp.MustCompile(`(?i)^/(?:i/(?:web/)?status(?:es)?|[A-Za-z0-9_]{1,20}/status(?:es)?)/(\d{4,25})(?:/.*)?$`)
	reHashtagPath     = regexp.MustCompile(`(?i)^/hashtag/([^/?#]+)/?$`)
	reUserProfilePath = regexp.MustCompile(`^/([A-Za-z0-9_]{1,15})(?:/(media|with_replies|highlights|likes|photo|header_photo))?/?$`)
	reScreenName      = regexp.MustCompile(`^[A-Za-z0-9_]{1,15}$`)
)

var reservedTwitterRoutes = map[string]struct{}{
	"home": {}, "explore": {}, "notifications": {}, "messages": {}, "settings": {},
	"i": {}, "search": {}, "hashtag": {}, "compose": {}, "login": {}, "logout": {},
	"signup": {}, "tos": {}, "privacy": {}, "intent": {}, "share": {}, "account": {},
	"jobs": {}, "grok": {}, "communities": {}, "lists": {}, "bookmarks": {}, "about": {},
}

// Options configures an X (Twitter) Parser.
type Options struct {
	Client              *httpx.Client
	GraphQLBaseURL      string
	HomePageURL         string
	OndemandOrigin      string
	SyndicationEndpoint string
}

type cachedSelfProfile struct {
	profile   *UserProfile
	expiresAt time.Time
}

// Parser implements registry.Parser for X (Twitter).
type Parser struct {
	client              *httpx.Client
	graphqlBaseURL      string
	syndicationEndpoint string
	txProvider          *TransactionProvider

	guestMu       sync.Mutex
	guestToken    string
	guestTokenExp time.Time

	selfMu    sync.Mutex
	selfCache map[string]cachedSelfProfile
}

// New constructs a Twitter/X Parser with default endpoints and client (or httpx.NewDefaultClient when nil).
func New(client *httpx.Client) *Parser {
	return NewWithOptions(Options{Client: client})
}

// NewWithOptions constructs a Twitter/X Parser with custom endpoints for offline testing.
func NewWithOptions(opts Options) *Parser {
	c := opts.Client
	if c == nil {
		c = httpx.NewDefaultClient()
	}
	gqlBase := strings.TrimSpace(opts.GraphQLBaseURL)
	if gqlBase == "" {
		gqlBase = defaultGraphQLBaseURL
	}
	syndEP := strings.TrimSpace(opts.SyndicationEndpoint)
	if syndEP == "" {
		syndEP = defaultSyndicationEndpoint
	}
	return &Parser{
		client:              c,
		graphqlBaseURL:      gqlBase,
		syndicationEndpoint: syndEP,
		txProvider:          NewTransactionProvider(c, opts.HomePageURL, opts.OndemandOrigin),
	}
}

// Info returns platform registration metadata for X (Twitter).
func (p *Parser) Info() registry.PlatformInfo {
	return registry.PlatformInfo{
		Name:           "twitter",
		Label:          "X (Twitter)",
		Domains:        shareurl.PlatformHosts("twitter"),
		RequiresCookie: false,
		SupportedTypes: []string{
			contract.MediaTypeVideo,
			contract.MediaTypeImage,
			"batch",
		},
	}
}

type targetKind int

const (
	targetTweet targetKind = iota
	targetTimeline
	targetProfile
	targetSearch
)

type parsedTarget struct {
	kind       targetKind
	tweetID    string
	screenName string
	mode       string
	query      string
}

// Parse dispatches an X / Twitter share URL, t.co short link, tweet ID, @username, or search query.
func (p *Parser) Parse(ctx context.Context, req *registry.ParseRequest) (*registry.ParseResult, error) {
	if req == nil {
		return nil, contract.ErrBadRequest("请求参数不能为空")
	}

	auth := ResolveAuth(req)
	if auth.ExplicitInvalid {
		return nil, contract.ErrUnauthorized("X (Twitter) Cookie 格式不正确：缺少必填字段 auth_token 或 ct0（支持粘贴 auth_token=...; ct0=...; 或导入 Netscape cookies.txt）")
	}

	target, err := p.classifyTarget(ctx, req)
	if err != nil {
		return nil, err
	}

	switch target.kind {
	case targetTweet:
		media, err := p.parseSingleTweet(ctx, target.tweetID, req, auth)
		if err != nil {
			return nil, err
		}
		return registry.NewMediaResult(media), nil

	case targetProfile:
		return p.parseUserProfileMedia(ctx, target.screenName, auth)

	case targetTimeline:
		return p.parseUserTimeline(ctx, target.screenName, target.mode, req, auth)

	case targetSearch:
		return p.parseSearchTimeline(ctx, target.query, target.mode, req, auth)

	default:
		return nil, contract.ErrBadRequest("无法识别的 X (Twitter) 链接或参数")
	}
}

func (p *Parser) parseSingleTweet(
	ctx context.Context,
	tweetID string,
	req *registry.ParseRequest,
	auth AuthCredentials,
) (*contract.MediaData, error) {
	wantComments := parseBoolParam(req.Param("include_comments", ""))
	imgFormat := resolveImageFormatParam(req)

	if !auth.HasAuth {
		return p.fetchCookielessSingleTweet(ctx, tweetID, req, wantComments)
	}

	focalTweet, replyEntries, nextCursor, isDone, err := p.fetchTweetDetailPage(ctx, tweetID, "", auth)
	if err != nil {
		return nil, err
	}
	if len(focalTweet) == 0 {
		return nil, contract.ErrNotFound("未获取到推文 " + tweetID + "（可能已删除、私密受保护或无权查看）")
	}
	if strings.EqualFold(mapStr(focalTweet, "__typename"), "TweetTombstone") {
		tombText := mapStr(mapObj(focalTweet, "tombstone", "text"), "text")
		if tombText != "" {
			return nil, contract.ErrNotFound("推文不可见: " + tombText)
		}
		return nil, contract.ErrNotFound("该推文不可见或已被删除")
	}

	media := buildMediaDataFromGraphQLTweet(
		focalTweet,
		"",
		"",
		true,
		true,
		req.Quality,
		imgFormat,
	)
	if media == nil {
		return nil, contract.ErrNotFound("无法从推文中提取有效内容")
	}
	media.Extra["source"] = "graphql_tweet_detail"

	if wantComments {
		maxPages := resolveCommentMaxPages(req)
		seenComments := make(map[string]struct{})
		var existingMedia []douyin.UnifiedMediaItem
		if cur, ok := media.Extra["media_items"].([]douyin.UnifiedMediaItem); ok {
			existingMedia = cur
		}

		allComments, updatedMedia, totalPics, totalVids := extractRepliesFromThreadEntries(
			replyEntries,
			imgFormat,
			existingMedia,
			seenComments,
		)

		curCursor := nextCursor
		curDone := isDone
		for page := 1; page < maxPages && !curDone && curCursor != ""; page++ {
			_, moreEntries, moreCursor, moreDone, moreErr := p.fetchTweetDetailPage(ctx, tweetID, curCursor, auth)
			if moreErr != nil {
				break
			}
			cList, nextMedia, pCnt, vCnt := extractRepliesFromThreadEntries(
				moreEntries,
				imgFormat,
				updatedMedia,
				seenComments,
			)
			allComments = append(allComments, cList...)
			updatedMedia = nextMedia
			totalPics += pCnt
			totalVids += vCnt
			curCursor = moreCursor
			curDone = moreDone
		}

		if len(updatedMedia) > 0 {
			media.Extra["media_items"] = updatedMedia
		}
		if allComments == nil {
			allComments = []douyin.CommentItem{}
		}
		media.Extra["comments"] = allComments
		media.Extra["comment_status"] = douyin.CommentStatus{
			Requested:    true,
			Loaded:       true,
			HasMore:      !curDone && curCursor != "",
			PictureCount: totalPics,
			VideoCount:   totalVids,
			CommentCount: len(allComments),
			Source:       "graphql_tweet_detail",
		}
	}

	return media, nil
}

func (p *Parser) classifyTarget(ctx context.Context, req *registry.ParseRequest) (parsedTarget, error) {
	rawURL, invalidScheme := extractTwitterInputURL(req)
	if invalidScheme {
		return parsedTarget{}, contract.ErrBadRequest("X (Twitter) 链接格式不正确")
	}

	reqMode := strings.ToLower(strings.TrimSpace(req.Mode))
	if reqMode == "" {
		reqMode = strings.ToLower(strings.TrimSpace(req.Param("search_mode", "")))
	}

	// If any URL is provided, validate host strictly via shareurl before inspecting bare IDs/params.
	if rawURL != "" {
		res, err := shareurl.Resolve(ctx, p.client, rawURL, "twitter", shareurl.ResolveOptions{
			UserAgent: defaultTwitterUA,
			MaxHops:   4,
		})
		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				return parsedTarget{}, contract.WrapError(contract.CodeGatewayTimeout, "X (Twitter) t.co 短链解析超时", err)
			}
			if isBadShareURLError(err) {
				return parsedTarget{}, contract.ErrBadRequest("不支持的 X (Twitter) 链接或域名")
			}
			return parsedTarget{}, contract.WrapError(contract.CodeInternalError, "X (Twitter) 短链解析失败", err)
		}

		if res.Parsed != nil && res.Parsed.Parsed != nil {
			if tgt, ok := parseTargetFromResolvedURL(res.Parsed.Parsed, reqMode); ok {
				return tgt, nil
			}
		}
		return parsedTarget{}, contract.ErrBadRequest("无法从 X (Twitter) 链接中提取有效的推文 ID、用户名或搜索条件")
	}

	// Bare parameters on `/api/v1/parse/twitter` (no HTTP URL supplied).
	for _, qKey := range []string{"query", "tag", "q"} {
		if qVal := strings.TrimSpace(req.Param(qKey, "")); qVal != "" {
			return parsedTarget{kind: targetSearch, query: qVal, mode: reqMode}, nil
		}
	}

	if reqMode == "search" || reqMode == "media_latest" {
		rawQuery := firstNonEmptyStr(strings.TrimSpace(req.ID), strings.TrimSpace(req.RawText), strings.TrimSpace(req.URL))
		if rawQuery == "" {
			return parsedTarget{}, contract.ErrBadRequest("搜索关键词或标签不能为空")
		}
		return parsedTarget{kind: targetSearch, query: rawQuery, mode: reqMode}, nil
	}

	for _, snKey := range []string{"screen_name", "username", "user"} {
		rawSN := strings.TrimSpace(req.Param(snKey, ""))
		if isSelfScreenNameToken(rawSN) {
			if reqMode == "profile" {
				return parsedTarget{kind: targetProfile, screenName: "self"}, nil
			}
			return parsedTarget{kind: targetTimeline, screenName: "self", mode: reqMode}, nil
		}
		if sn := normalizeScreenName(rawSN); sn != "" {
			if reqMode == "profile" {
				return parsedTarget{kind: targetProfile, screenName: sn}, nil
			}
			return parsedTarget{kind: targetTimeline, screenName: sn, mode: reqMode}, nil
		}
	}

	candidate := firstNonEmptyStr(
		req.Param("tweet_id", ""),
		strings.TrimSpace(req.ID),
		strings.TrimSpace(req.URL),
		strings.TrimSpace(req.RawText),
	)
	if candidate == "" {
		if reqMode == "profile" {
			return parsedTarget{kind: targetProfile, screenName: "self"}, nil
		}
		if reqMode == "likes" || reqMode == "media" || reqMode == "retweet" || reqMode == "highlights" || strings.TrimSpace(req.Param("user_id", "")) != "" {
			return parsedTarget{kind: targetTimeline, screenName: "self", mode: reqMode}, nil
		}
		return parsedTarget{}, contract.ErrBadRequest("请提供有效的 X (Twitter) 推文链接、用户主页链接、推文 ID 或 @用户名")
	}

	if isSelfScreenNameToken(candidate) {
		if reqMode == "profile" {
			return parsedTarget{kind: targetProfile, screenName: "self"}, nil
		}
		return parsedTarget{kind: targetTimeline, screenName: "self", mode: reqMode}, nil
	}

	if strings.HasPrefix(candidate, "#") && len(strings.TrimSpace(candidate)) > 1 {
		return parsedTarget{kind: targetSearch, query: candidate, mode: reqMode}, nil
	}

	if strings.HasPrefix(candidate, "@") {
		if sn := normalizeScreenName(candidate); sn != "" {
			if reqMode == "profile" {
				return parsedTarget{kind: targetProfile, screenName: sn}, nil
			}
			return parsedTarget{kind: targetTimeline, screenName: sn, mode: reqMode}, nil
		}
		return parsedTarget{}, contract.ErrBadRequest("X (Twitter) 用户名格式不正确")
	}

	if reqMode == "profile" || reqMode == "media" || reqMode == "retweet" || reqMode == "highlights" || reqMode == "likes" {
		if sn := normalizeScreenName(candidate); sn != "" {
			if reqMode == "profile" {
				return parsedTarget{kind: targetProfile, screenName: sn}, nil
			}
			return parsedTarget{kind: targetTimeline, screenName: sn, mode: reqMode}, nil
		}
	}

	if isTweetDigits(candidate) {
		return parsedTarget{kind: targetTweet, tweetID: candidate}, nil
	}

	if sn := normalizeScreenName(candidate); sn != "" && !isAllDigits(sn) {
		return parsedTarget{kind: targetTimeline, screenName: sn, mode: reqMode}, nil
	}

	return parsedTarget{}, contract.ErrBadRequest("无法识别的 X (Twitter) 推文 ID 或用户名")
}

func parseTargetFromResolvedURL(u *url.URL, reqMode string) (parsedTarget, bool) {
	if u == nil {
		return parsedTarget{}, false
	}
	pathStr := u.Path

	// 1. Single Tweet status URL
	if m := reTweetStatusPath.FindStringSubmatch(pathStr); len(m) == 2 && isTweetDigits(m[1]) {
		return parsedTarget{kind: targetTweet, tweetID: m[1]}, true
	}

	// 2. Search URL (/search?q=...) 或当前登录账号喜欢列表 (/i/history/likes, /i/likes, /likes, /favorites)
	trimmedPath := strings.TrimSuffix(strings.ToLower(pathStr), "/")
	if trimmedPath == "/i/history/likes" || trimmedPath == "/i/likes" || trimmedPath == "/likes" || trimmedPath == "/favorites" {
		return parsedTarget{kind: targetTimeline, screenName: "self", mode: "likes"}, true
	}
	if trimmedPath == "/search" {
		q := strings.TrimSpace(u.Query().Get("q"))
		if q == "" {
			return parsedTarget{}, false
		}
		mode := reqMode
		if mode == "" && strings.EqualFold(u.Query().Get("f"), "live") {
			mode = "media_latest"
		}
		return parsedTarget{kind: targetSearch, query: q, mode: mode}, true
	}

	// 3. Hashtag URL (/hashtag/<tag>)
	if m := reHashtagPath.FindStringSubmatch(pathStr); len(m) == 2 {
		tag, err := url.PathUnescape(m[1])
		if err != nil || strings.TrimSpace(tag) == "" {
			tag = m[1]
		}
		tag = strings.TrimSpace(tag)
		if tag != "" {
			if !strings.HasPrefix(tag, "#") {
				tag = "#" + tag
			}
			mode := reqMode
			if mode == "" && strings.EqualFold(u.Query().Get("f"), "live") {
				mode = "media_latest"
			}
			return parsedTarget{kind: targetSearch, query: tag, mode: mode}, true
		}
	}

	// 4. User Profile / Timeline tabs (/<screen_name>[/media|with_replies|highlights|likes|photo|header_photo])
	if m := reUserProfilePath.FindStringSubmatch(pathStr); len(m) >= 2 {
		sn := m[1]
		if _, reserved := reservedTwitterRoutes[strings.ToLower(sn)]; reserved {
			return parsedTarget{}, false
		}
		subTab := ""
		if len(m) >= 3 {
			subTab = strings.ToLower(m[2])
		}
		if reqMode == "profile" || subTab == "photo" || subTab == "header_photo" {
			return parsedTarget{kind: targetProfile, screenName: sn}, true
		}
		mode := reqMode
		if mode == "" {
			switch subTab {
			case "highlights":
				mode = "highlights"
			case "likes":
				mode = "likes"
			case "with_replies":
				mode = "retweet"
			default:
				mode = "media"
			}
		}
		return parsedTarget{kind: targetTimeline, screenName: sn, mode: mode}, true
	}

	return parsedTarget{}, false
}

func extractTwitterInputURL(req *registry.ParseRequest) (rawURL string, invalidScheme bool) {
	if req == nil {
		return "", false
	}
	if raw := strings.TrimSpace(req.URL); raw != "" {
		lower := strings.ToLower(raw)
		if (strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://")) && !strings.ContainsAny(raw, " \t\r\n") {
			return raw, false
		}
		if u, ok := httpx.ExtractURL(raw); ok {
			return u, false
		}
		if bare, ok := shareurl.ExtractBareURL(raw, "twitter"); ok && bare != nil {
			return bare.URL, false
		}
		if strings.Contains(raw, "://") {
			return "", true
		}
	}
	if u, ok := httpx.ExtractURL(req.RawText); ok {
		return u, false
	}
	if bare, ok := shareurl.ExtractBareURL(req.RawText, "twitter"); ok && bare != nil {
		return bare.URL, false
	}
	return "", false
}

func normalizeScreenName(raw string) string {
	s := strings.TrimPrefix(strings.TrimSpace(raw), "@")
	if !reScreenName.MatchString(s) {
		return ""
	}
	if _, reserved := reservedTwitterRoutes[strings.ToLower(s)]; reserved {
		return ""
	}
	return s
}

func isSelfScreenNameToken(raw string) bool {
	s := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(raw), "@"))
	return s == "self" || s == "me"
}

func isTweetDigits(s string) bool {
	if len(s) < 4 || len(s) > 25 {
		return false
	}
	return isAllDigits(s)
}

func isAllDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func parseBoolParam(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func resolveCommentMaxPages(req *registry.ParseRequest) int {
	if req == nil {
		return 1
	}
	if parseBoolParam(req.Param("comment_all", "")) {
		return maxCommentPagesLimit
	}
	for _, key := range []string{"comment_max_pages", "max_comment_pages"} {
		if raw := req.Param(key, ""); raw != "" {
			if n, err := strconv.Atoi(raw); err == nil && n > 0 {
				if n > maxCommentPagesLimit {
					return maxCommentPagesLimit
				}
				return n
			}
		}
	}
	return 1
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

func isBadShareURLError(err error) bool {
	return errors.Is(err, shareurl.ErrInvalidURL) ||
		errors.Is(err, shareurl.ErrUnsupportedHost) ||
		errors.Is(err, shareurl.ErrPlatformMismatch) ||
		errors.Is(err, shareurl.ErrInvalidShortPath) ||
		errors.Is(err, shareurl.ErrRedirectLoop) ||
		errors.Is(err, shareurl.ErrTooManyHops) ||
		errors.Is(err, shareurl.ErrMultipleLocations) ||
		errors.Is(err, shareurl.ErrNotRedirect)
}
