package twitter

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/httpx"
	"github.com/ZyphrZero/omniclip/internal/registry"
	"github.com/ZyphrZero/omniclip/internal/shareurl"
)

const (
	minTwitterTimestampMS = int64(655028357000)  // 1990-10-04
	maxTwitterTimestampMS = int64(2548484357000) // 2050-10-04
	defaultTimelineCount  = 20
	maxTimelineCount      = 100
	maxTimelinePagesPerOp = 4
	selfProfileCacheTTL   = 30 * time.Minute
)

// UserProfile represents normalized X (Twitter) account metadata (ported from twitter_download/core/models.py).
type UserProfile struct {
	ScreenName    string `json:"screen_name"`
	RestID        string `json:"rest_id"`
	Name          string `json:"name"`
	StatusesCount int64  `json:"statuses_count"`
	MediaCount    int64  `json:"media_count"`
	AvatarURL     string `json:"avatar_url"`
	BannerURL     string `json:"banner_url,omitempty"`
	Description   string `json:"description"`
}

// Pagination holds batch cursor and profile metadata returned alongside timeline/search MediaData lists.
// Shares the top-level `{code, msg, data, pagination}` envelope with `douyinhome.Pagination`.
type Pagination struct {
	Total      int          `json:"total"`
	HasMore    bool         `json:"has_more"`
	MaxCursor  int64        `json:"max_cursor"`
	Cursor     string       `json:"cursor,omitempty"`
	Mode       string       `json:"mode,omitempty"`
	ScreenName string       `json:"screen_name,omitempty"`
	UserID     string       `json:"user_id,omitempty"`
	Query      string       `json:"query,omitempty"`
	Profile    *UserProfile `json:"profile,omitempty"`
}

func (p *Parser) getUserProfile(ctx context.Context, screenName string, auth AuthCredentials) (*UserProfile, error) {
	cleanSN := strings.TrimPrefix(strings.TrimSpace(screenName), "@")
	if cleanSN == "" {
		return nil, contract.ErrBadRequest("请提供有效的 X (Twitter) 用户名")
	}

	data, err := p.graphqlGet(
		ctx,
		"user_profile",
		map[string]any{
			"screen_name":           cleanSN,
			"withGrokTranslatedBio": false,
		},
		"https://x.com/"+cleanSN,
		auth,
	)
	if err != nil {
		return nil, err
	}

	userRes := mapObj(data, "data", "user", "result")
	restID := mapStr(userRes, "rest_id")
	if len(userRes) == 0 || restID == "" {
		if strings.EqualFold(mapStr(userRes, "__typename"), "UserUnavailable") {
			reason := mapStr(userRes, "message")
			if reason == "" {
				reason = "账号已被冻结、停用或受限"
			}
			return nil, contract.ErrNotFound(fmt.Sprintf("X 用户 @%s 不可用：%s", cleanSN, reason))
		}
		return nil, contract.ErrNotFound(fmt.Sprintf("未找到 X 用户 @%s（可能账号不存在、被冻结或已改名）", cleanSN))
	}

	name, realSN := extractUserNames(userRes)
	if realSN == "" {
		realSN = cleanSN
	}

	legacy := mapObj(userRes, "legacy")
	tweetCounts := mapObj(userRes, "tweet_counts")
	statusesCnt, ok := mapInt64(legacy, "statuses_count")
	if !ok {
		statusesCnt, _ = mapInt64(tweetCounts, "statuses_count")
	}
	mediaCnt, ok := mapInt64(legacy, "media_count")
	if !ok {
		mediaCnt, _ = mapInt64(tweetCounts, "media_count")
	}

	avatarURL := extractUserAvatar(userRes)
	bannerURL := mapStr(mapObj(userRes, "banner"), "image_url")
	if bannerURL == "" {
		bannerURL = mapStr(legacy, "profile_banner_url")
	}
	desc := mapStr(legacy, "description")
	if desc == "" {
		desc = mapStr(mapObj(userRes, "profile_bio"), "description")
	}

	return &UserProfile{
		ScreenName:    realSN,
		RestID:        restID,
		Name:          name,
		StatusesCount: statusesCnt,
		MediaCount:    mediaCnt,
		AvatarURL:     avatarURL,
		BannerURL:     bannerURL,
		Description:   desc,
	}, nil
}

func (p *Parser) resolveSelfProfile(ctx context.Context, auth AuthCredentials) (*UserProfile, error) {
	if !auth.HasAuth || auth.AuthToken == "" || auth.CT0 == "" {
		return nil, contract.ErrUnauthorized("自动识别当前 X (Twitter) 账号需要登录 Cookie（含 auth_token 与 ct0）")
	}

	sum := sha256.Sum256([]byte(auth.AuthToken))
	cacheKey := hex.EncodeToString(sum[:])

	p.selfMu.Lock()
	if entry, ok := p.selfCache[cacheKey]; ok && entry.profile != nil && time.Now().Before(entry.expiresAt) {
		cp := *entry.profile
		p.selfMu.Unlock()
		return &cp, nil
	}
	p.selfMu.Unlock()

	screenName, fallbackID, fallbackName, fallbackAvatar := p.fetchSelfAccountIdentity(ctx, auth)
	if fallbackID == "" {
		fallbackID = auth.TwidUserID
	}

	var prof *UserProfile
	if screenName != "" {
		if fetched, err := p.getUserProfile(ctx, screenName, auth); err == nil && fetched != nil {
			prof = fetched
		}
	}
	if prof == nil && fallbackID != "" {
		prof = &UserProfile{
			ScreenName: screenName,
			RestID:     fallbackID,
			Name:       fallbackName,
			AvatarURL:  upgradeTwitterAvatarURL(fallbackAvatar),
		}
	}
	if prof == nil {
		return nil, contract.ErrUnauthorized("无法从当前 X (Twitter) Cookie 识别登录账号（可能 Cookie 已失效，请更新 auth_token 与 ct0 或重新导入 cookies.txt）")
	}

	p.selfMu.Lock()
	if p.selfCache == nil {
		p.selfCache = make(map[string]cachedSelfProfile)
	}
	cp := *prof
	p.selfCache[cacheKey] = cachedSelfProfile{
		profile:   &cp,
		expiresAt: time.Now().Add(selfProfileCacheTTL),
	}
	p.selfMu.Unlock()

	return prof, nil
}

func (p *Parser) fetchSelfAccountIdentity(ctx context.Context, auth AuthCredentials) (screenName, restID, name, avatarURL string) {
	endpoints := []struct {
		url     string
		isMulti bool
	}{
		{url: "https://api.x.com/1.1/account/settings.json", isMulti: false},
		{url: "https://x.com/i/api/1.1/account/settings.json", isMulti: false},
		{url: "https://api.x.com/1.1/account/multi/list.json", isMulti: true},
		{url: "https://x.com/i/api/1.1/account/multi/list.json", isMulti: true},
	}

	for _, ep := range endpoints {
		if !shareurl.AllowsCredentials("twitter", ep.url) {
			continue
		}
		ck := auth.CookieForURL(ep.url)
		if ck == "" {
			continue
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, ep.url, nil)
		if err != nil {
			continue
		}
		req.Header.Set("User-Agent", defaultTwitterUA)
		req.Header.Set("Accept", "application/json, text/plain, */*")
		req.Header.Set("Authorization", publicWebBearerToken)
		req.Header.Set("Cookie", ck)
		req.Header.Set("X-Csrf-Token", auth.CT0)
		req.Header.Set("X-Twitter-Active-User", "yes")
		req.Header.Set("X-Twitter-Auth-Type", "OAuth2Session")
		req.Header.Set("Referer", "https://x.com/")
		if txID, txErr := p.txProvider.GenerateID(ctx, auth, http.MethodGet, ep.url); txErr == nil && txID != "" {
			req.Header.Set("X-Client-Transaction-Id", txID)
		}

		resp, doErr := p.client.DoNoRedirect(req)
		if doErr != nil {
			continue
		}
		body, readErr := httpx.ReadResponseBody(resp, 256<<10)
		if readErr != nil || resp.StatusCode != http.StatusOK {
			continue
		}

		var payload map[string]any
		dec := json.NewDecoder(strings.NewReader(string(body)))
		dec.UseNumber()
		if dec.Decode(&payload) != nil {
			continue
		}

		if !ep.isMulti {
			if sn := normalizeScreenName(mapStr(payload, "screen_name")); sn != "" {
				return sn, "", "", ""
			}
			continue
		}

		users := toMapSlice(mapSlice(payload, "users"))
		for _, u := range users {
			sn := normalizeScreenName(mapStr(u, "screen_name"))
			uid := mapStr(u, "user_id")
			if uid == "" {
				if idNum, ok := mapInt64(u, "user_id"); ok && idNum > 0 {
					uid = strconv.FormatInt(idNum, 10)
				}
			}
			nm := mapStr(u, "name")
			av := mapStr(u, "avatar_image_url")
			if sn != "" || uid != "" {
				return sn, uid, nm, av
			}
		}
	}
	return "", "", "", ""
}

func (p *Parser) parseUserProfileMedia(ctx context.Context, screenName string, auth AuthCredentials) (*registry.ParseResult, error) {
	if !auth.HasAuth {
		return nil, contract.ErrUnauthorized("获取 X (Twitter) 用户主页资料需要登录 Cookie（含 auth_token 与 ct0）")
	}
	var (
		prof *UserProfile
		err  error
	)
	if screenName == "" || isSelfScreenNameToken(screenName) {
		prof, err = p.resolveSelfProfile(ctx, auth)
	} else {
		prof, err = p.getUserProfile(ctx, screenName, auth)
	}
	if err != nil {
		return nil, err
	}

	media := contract.NewMediaData()
	media.Type = contract.MediaTypeImage
	title := prof.Name
	if title != "" {
		title = fmt.Sprintf("%s (@%s)", prof.Name, prof.ScreenName)
	} else {
		title = "@" + prof.ScreenName
	}
	media.Title = title
	media.Desc = prof.Description
	media.Author = contract.Author{
		Name:   prof.Name,
		ID:     prof.ScreenName,
		Avatar: prof.AvatarURL,
	}

	if prof.AvatarURL != "" {
		media.Images = append(media.Images, prof.AvatarURL)
		media.Cover = prof.AvatarURL
	}
	if prof.BannerURL != "" {
		media.Images = append(media.Images, prof.BannerURL)
	}

	media.Extra["content_type"] = "profile"
	media.Extra["screen_name"] = prof.ScreenName
	media.Extra["author_rest_id"] = prof.RestID
	media.Extra["share_url"] = "https://x.com/" + prof.ScreenName
	media.Extra["webpage_url"] = "https://x.com/" + prof.ScreenName
	media.Extra["profile"] = prof
	media.Normalize()

	return registry.NewMediaResult(media), nil
}

func (p *Parser) parseUserTimeline(
	ctx context.Context,
	screenName string,
	mode string,
	req *registry.ParseRequest,
	auth AuthCredentials,
) (*registry.ParseResult, error) {
	if !auth.HasAuth {
		return nil, contract.ErrUnauthorized("X (Twitter) 用户主页作品采集需要登录 Cookie，请配置 TWITTER_COOKIE / X_COOKIE 或在前端填入 auth_token 与 ct0")
	}

	useMode := normalizeTimelineMode(mode)
	startMS, endMS, err := parseTwitterTimeRange(req.Param("time_range", ""), useMode == "likes")
	if err != nil {
		return nil, err
	}

	wantCount := resolveTimelineCount(req)
	cursor := resolveTwitterCursor(req)
	imgFormat := resolveImageFormatParam(req)

	var prof *UserProfile
	cachedUserID := strings.TrimSpace(req.Param("user_id", ""))
	cleanSN := strings.TrimPrefix(strings.TrimSpace(screenName), "@")
	if isSelfScreenNameToken(cleanSN) {
		cleanSN = ""
	}
	if cursor != "" && cachedUserID != "" && isAllDigits(cachedUserID) {
		prof = &UserProfile{
			ScreenName: cleanSN,
			RestID:     cachedUserID,
			Name:       req.Param("author_name", ""),
		}
	} else if cleanSN == "" {
		prof, err = p.resolveSelfProfile(ctx, auth)
		if err != nil {
			return nil, err
		}
	} else {
		prof, err = p.getUserProfile(ctx, cleanSN, auth)
		if err != nil {
			return nil, err
		}
	}

	var (
		collected  []*contract.MediaData
		seenTweets = make(map[string]struct{})
		nextCursor string
		hasMore    bool
	)

	curCursor := cursor
	for page := 0; page < maxTimelinePagesPerOp && len(collected) < wantCount; page++ {
		firstPage := curCursor == ""
		rawEntries, pageNextCursor, isDone, pageErr := p.fetchUserTimelinePage(ctx, prof, useMode, curCursor, firstPage, auth)
		if pageErr != nil {
			if len(collected) > 0 {
				break
			}
			return nil, pageErr
		}

		nextCursor = pageNextCursor
		outOfRange := false

		for _, entry := range rawEntries {
			eid := entryID(entry)
			if strings.Contains(eid, "promoted-tweet") {
				continue
			}

			var tweetObj map[string]any
			switch {
			case strings.Contains(eid, "tweet"):
				container := mapObj(entry, "content")
				if len(container) == 0 || useMode == "media" {
					if itemObj := mapObj(entry, "item"); len(itemObj) > 0 {
						container = itemObj
					}
				}
				tweetObj = mapObj(container, "itemContent", "tweet_results", "result")
			case strings.Contains(eid, "profile-conversation"):
				items := toMapSlice(mapSlice(entry, "content", "items"))
				if len(items) > 0 {
					tweetObj = mapObj(items[0], "item", "itemContent", "tweet_results", "result")
				}
			}

			if len(tweetObj) == 0 {
				continue
			}

			tsMS := extractTweetTimestampMS(tweetObj)
			if useMode != "likes" && tsMS > 0 {
				if tsMS < startMS {
					outOfRange = true
					break
				}
				if tsMS > endMS {
					continue
				}
			}

			md := buildMediaDataFromGraphQLTweet(
				tweetObj,
				prof.ScreenName,
				prof.Name,
				useMode == "retweet" || useMode == "likes",
				false,
				req.Quality,
				imgFormat,
			)
			if md == nil {
				continue
			}

			tid, _ := md.Extra["tweet_id"].(string)
			if tid != "" {
				if _, dup := seenTweets[tid]; dup {
					continue
				}
				seenTweets[tid] = struct{}{}
			}
			if md.Author.Avatar == "" && prof.AvatarURL != "" && strings.EqualFold(md.Author.ID, prof.ScreenName) {
				md.Author.Avatar = prof.AvatarURL
			}
			md.Extra["index"] = len(collected)
			collected = append(collected, md)
			if len(collected) >= wantCount {
				break
			}
		}

		if outOfRange || isDone || nextCursor == "" {
			hasMore = false
			nextCursor = ""
			break
		}
		hasMore = true
		curCursor = nextCursor
		if len(collected) >= wantCount {
			break
		}
	}

	if collected == nil {
		collected = []*contract.MediaData{}
	}

	res := registry.NewCustomResult(collected, "解析成功")
	res.ExtraFields = map[string]any{
		"pagination": Pagination{
			Total:      len(collected),
			HasMore:    hasMore && nextCursor != "",
			MaxCursor:  0,
			Cursor:     nextCursor,
			Mode:       useMode,
			ScreenName: prof.ScreenName,
			UserID:     prof.RestID,
			Profile:    prof,
		},
	}
	return res, nil
}

func buildRelayLikesVariables(userID, cursor string) map[string]any {
	var curVal any
	if cursor != "" {
		curVal = cursor
	}
	return map[string]any{
		"count":  20,
		"cursor": curVal,
		"userId": userID,
		"__relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider":                                  true,
		"__relay_internal__pv__xclientsfeaturestweetcomponentssupplementaryframeenabledrelayprovider":             false,
		"__relay_internal__pv__replydownvoteenabledrelayprovider":                                                 false,
		"__relay_internal__pv__xclientsfeaturestweetcomponentspostctapostctafetchenabledrelayprovider":            false,
		"__relay_internal__pv__xclientsfeaturestweetcomponentsgrokanalyzepostrelayprovider":                       false,
		"__relay_internal__pv__xclientsfeaturestranslationgroktranslatedpostenabledrelayprovider":                 true,
		"__relay_internal__pv__xclientsfeaturestranslationnoteautotranslationenabledrelayprovider":                false,
		"__relay_internal__pv__brandpartnerlabelenabledrelayprovider":                                             false,
		"__relay_internal__pv__brandpartnerreviewenabledrelayprovider":                                            false,
		"__relay_internal__pv__xclientsfeaturestweetcomponentsmediavideochaptersfetchenabledrelayprovider":        false,
		"__relay_internal__pv__brandpartnertaggingenabledrelayprovider":                                           false,
		"__relay_internal__pv__composerv2enabledrelayprovider":                                                    false,
		"__relay_internal__pv__xclientsfeaturestweetliveeventpostcontextliveeventpostcontextenabledrelayprovider": false,
		"__relay_internal__pv__xclientsfeaturestweetsportspostcontextenabledrelayprovider":                        false,
		"__relay_internal__pv__timelineuserbioautotranslationrelayprovider":                                       false,
	}
}

func (p *Parser) fetchUserTimelinePage(
	ctx context.Context,
	user *UserProfile,
	mode string,
	cursor string,
	firstPage bool,
	auth AuthCredentials,
) (entries []map[string]any, nextCursor string, isDone bool, err error) {
	var (
		epKey        string
		vars         map[string]any
		data         map[string]any
		instructions []any
	)

	if mode == "likes" {
		// 2026 x-web migrated `/$username/likes` -> `/i/history/likes` (`zlvSW7pprB4SChkzna6-qA/likesQuery`).
		// Try the Relay `likesQuery` endpoint first; fall back to legacy `Likes` if unavailable.
		relayData, relayErr := p.graphqlGet(
			ctx,
			"user_likes_relay",
			buildRelayLikesVariables(user.RestID, cursor),
			"https://x.com/i/history/likes",
			auth,
		)
		if relayErr == nil {
			instructions = extractUserTimelineInstructions(relayData)
		}
		if len(instructions) == 0 {
			legacyVars := map[string]any{
				"userId":                 user.RestID,
				"count":                  100,
				"includePromotedContent": false,
				"withClientEventToken":   false,
				"withBirdwatchNotes":     false,
				"withVoice":              true,
				"withV2Timeline":         true,
			}
			if cursor != "" {
				legacyVars["cursor"] = cursor
			}
			refPath := user.ScreenName
			if refPath == "" {
				refPath = "i/history/likes"
			}
			legacyData, legacyErr := p.graphqlGet(ctx, "user_likes", legacyVars, "https://x.com/"+refPath, auth)
			if legacyErr != nil {
				if relayErr != nil {
					return nil, "", true, relayErr
				}
				return nil, "", true, legacyErr
			}
			instructions = extractUserTimelineInstructions(legacyData)
		}
	} else {
		switch mode {
		case "highlights":
			epKey = "user_highlights"
			vars = map[string]any{
				"userId":                 user.RestID,
				"count":                  20,
				"includePromotedContent": true,
				"withVoice":              true,
			}
		case "retweet":
			epKey = "user_tweets"
			vars = map[string]any{
				"userId":                                 user.RestID,
				"count":                                  20,
				"includePromotedContent":                 false,
				"withQuickPromoteEligibilityTweetFields": true,
				"withVoice":                              true,
				"withV2Timeline":                         true,
			}
		default:
			epKey = "user_media"
			vars = map[string]any{
				"userId":                 user.RestID,
				"count":                  100,
				"includePromotedContent": false,
				"withClientEventToken":   false,
				"withBirdwatchNotes":     false,
				"withVoice":              true,
				"withV2Timeline":         true,
			}
		}
		if cursor != "" {
			vars["cursor"] = cursor
		}

		refPath := user.ScreenName
		if refPath == "" {
			refPath = "home"
		}
		data, err = p.graphqlGet(ctx, epKey, vars, "https://x.com/"+refPath, auth)
		if err != nil {
			return nil, "", true, err
		}
		instructions = extractUserTimelineInstructions(data)
	}

	if len(instructions) == 0 {
		return nil, "", true, nil
	}

	nextCursor = extractBottomCursor(instructions)
	terminated := isTerminatedBottom(instructions)

	if mode == "media" {
		var items []map[string]any
		if firstPage {
			for _, entry := range extractEntries(instructions) {
				if cand := toMapSlice(mapSlice(entry, "content", "items")); len(cand) > 0 {
					items = cand
					break
				}
			}
		} else {
			items = extractModuleItems(instructions)
			if len(items) == 0 {
				for _, entry := range extractEntries(instructions) {
					if cand := toMapSlice(mapSlice(entry, "content", "items")); len(cand) > 0 {
						items = cand
						break
					}
				}
			}
		}
		isDone = len(items) == 0 || terminated || nextCursor == "" || nextCursor == cursor
		return items, nextCursor, isDone, nil
	}

	entries = extractEntries(instructions)
	if len(entries) == 0 || (len(entries) == 1 && strings.Contains(entryID(entries[0]), "cursor-top")) {
		return nil, "", true, nil
	}
	isDone = terminated || nextCursor == "" || nextCursor == cursor
	return entries, nextCursor, isDone, nil
}

// ==================== Hashtag & Advanced Search Media Extraction ====================

func (p *Parser) parseSearchTimeline(
	ctx context.Context,
	query string,
	searchMode string,
	req *registry.ParseRequest,
	auth AuthCredentials,
) (*registry.ParseResult, error) {
	if !auth.HasAuth {
		return nil, contract.ErrUnauthorized("X (Twitter) 标签与高级搜索需要登录 Cookie，请配置 TWITTER_COOKIE / X_COOKIE 或在前端填入 auth_token 与 ct0")
	}

	extraFilter := strings.TrimSpace(req.Param("filter", ""))
	fullQuery := strings.TrimSpace(query)
	if extraFilter != "" {
		fullQuery = strings.TrimSpace(fullQuery + " " + extraFilter)
	}
	if fullQuery == "" {
		return nil, contract.ErrBadRequest("搜索关键词或标签不能为空")
	}

	product := "Media"
	normMode := "search"
	if strings.EqualFold(searchMode, "media_latest") || strings.EqualFold(req.Param("search_mode", ""), "media_latest") {
		product = "Latest"
		normMode = "media_latest"
	}

	wantCount := resolveTimelineCount(req)
	cursor := resolveTwitterCursor(req)
	imgFormat := resolveImageFormatParam(req)

	var (
		collected  []*contract.MediaData
		seenTweets = make(map[string]struct{})
		nextCursor string
		hasMore    bool
	)

	curCursor := cursor
	for page := 0; page < maxTimelinePagesPerOp && len(collected) < wantCount; page++ {
		firstPage := curCursor == ""
		entries, pageNextCursor, isDone, pageErr := p.fetchSearchPage(ctx, fullQuery, product, curCursor, firstPage, auth)
		if pageErr != nil {
			if len(collected) > 0 {
				break
			}
			return nil, pageErr
		}

		nextCursor = pageNextCursor
		for _, entry := range entries {
			container := mapObj(entry, "content")
			if product == "Media" {
				if itemObj := mapObj(entry, "item"); len(itemObj) > 0 {
					container = itemObj
				}
			}
			tweetObj := mapObj(container, "itemContent", "tweet_results", "result")
			if len(tweetObj) == 0 {
				continue
			}

			md := buildMediaDataFromGraphQLTweet(
				tweetObj,
				"",
				"",
				false,
				false,
				req.Quality,
				imgFormat,
			)
			if md == nil {
				continue
			}
			tid, _ := md.Extra["tweet_id"].(string)
			if tid != "" {
				if _, dup := seenTweets[tid]; dup {
					continue
				}
				seenTweets[tid] = struct{}{}
			}
			md.Extra["index"] = len(collected)
			collected = append(collected, md)
			if len(collected) >= wantCount {
				break
			}
		}

		if isDone || nextCursor == "" {
			hasMore = false
			nextCursor = ""
			break
		}
		hasMore = true
		curCursor = nextCursor
		if len(collected) >= wantCount {
			break
		}
	}

	if collected == nil {
		collected = []*contract.MediaData{}
	}

	res := registry.NewCustomResult(collected, "解析成功")
	res.ExtraFields = map[string]any{
		"pagination": Pagination{
			Total:     len(collected),
			HasMore:   hasMore && nextCursor != "",
			MaxCursor: 0,
			Cursor:    nextCursor,
			Mode:      normMode,
			Query:     fullQuery,
		},
	}
	return res, nil
}

func (p *Parser) fetchSearchPage(
	ctx context.Context,
	query string,
	product string,
	cursor string,
	firstPage bool,
	auth AuthCredentials,
) (entries []map[string]any, nextCursor string, isDone bool, err error) {
	pageCount := 50
	if product != "Media" {
		pageCount = 20
	}
	vars := map[string]any{
		"rawQuery":    query,
		"count":       pageCount,
		"cursor":      cursor,
		"querySource": "typed_query",
		"product":     product,
	}

	data, err := p.graphqlGet(ctx, "search", vars, "https://x.com/search?src=typed_query&f=media", auth)
	if err != nil {
		return nil, "", true, err
	}

	instructions := mapSlice(data, "data", "search_by_raw_query", "search_timeline", "timeline", "instructions")
	if len(instructions) == 0 {
		return nil, "", true, nil
	}

	nextCursor = extractBottomCursor(instructions)
	terminated := isTerminatedBottom(instructions)

	if product == "Media" {
		var items []map[string]any
		if firstPage {
			for _, entry := range extractEntries(instructions) {
				if cand := toMapSlice(mapSlice(entry, "content", "items")); len(cand) > 0 {
					items = cand
					break
				}
			}
		} else {
			items = extractModuleItems(instructions)
			if len(items) == 0 {
				for _, entry := range extractEntries(instructions) {
					if cand := toMapSlice(mapSlice(entry, "content", "items")); len(cand) > 0 {
						items = cand
						break
					}
				}
			}
		}
		isDone = len(items) == 0 || terminated || nextCursor == "" || nextCursor == cursor
		return items, nextCursor, isDone, nil
	}

	for _, e := range extractEntries(instructions) {
		eid := mapStr(e, "entryId")
		if strings.Contains(eid, "tweet-") && !strings.Contains(eid, "promoted") {
			entries = append(entries, e)
		}
	}
	isDone = len(entries) == 0 || terminated || nextCursor == "" || nextCursor == cursor
	return entries, nextCursor, isDone, nil
}

// ==================== Parameter Helpers ====================

func normalizeTimelineMode(mode string) string {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "retweet", "retweets", "with_replies", "tweets":
		return "retweet"
	case "highlights", "highlight":
		return "highlights"
	case "likes", "like":
		return "likes"
	default:
		return "media"
	}
}

func resolveTimelineCount(req *registry.ParseRequest) int {
	cnt := 0
	if req != nil {
		cnt = req.Count
		if cnt <= 0 {
			for _, key := range []string{"count", "limit"} {
				if raw := req.Param(key, ""); raw != "" {
					if parsed, err := strconv.Atoi(raw); err == nil {
						cnt = parsed
						break
					}
				}
			}
		}
	}
	if cnt <= 0 {
		cnt = defaultTimelineCount
	}
	if cnt > maxTimelineCount {
		cnt = maxTimelineCount
	}
	return cnt
}

func resolveTwitterCursor(req *registry.ParseRequest) string {
	if req == nil {
		return ""
	}
	if c := strings.TrimSpace(req.Param("cursor", "")); c != "" && c != "0" {
		return c
	}
	if mc := strings.TrimSpace(req.Param("max_cursor", "")); mc != "" && mc != "0" {
		return mc
	}
	return ""
}

func parseTwitterTimeRange(rawRange string, ignore bool) (int64, int64, error) {
	if ignore || strings.TrimSpace(rawRange) == "" {
		return minTwitterTimestampMS, maxTwitterTimestampMS, nil
	}
	parts := strings.Split(rawRange, ":")
	if len(parts) != 2 {
		return 0, 0, contract.ErrBadRequest("时间范围 time_range 格式应为 YYYY-MM-DD:YYYY-MM-DD")
	}

	startMS := minTwitterTimestampMS
	endMS := maxTwitterTimestampMS

	if s := strings.TrimSpace(parts[0]); s != "" {
		t, err := time.ParseInLocation("2006-01-02", s, contract.ShanghaiZone)
		if err != nil {
			return 0, 0, contract.ErrBadRequest("起始日期格式应为 YYYY-MM-DD")
		}
		startMS = t.UnixMilli()
	}
	if e := strings.TrimSpace(parts[1]); e != "" {
		t, err := time.ParseInLocation("2006-01-02", e, contract.ShanghaiZone)
		if err != nil {
			return 0, 0, contract.ErrBadRequest("结束日期格式应为 YYYY-MM-DD")
		}
		endMS = t.UnixMilli() + 86399999
	}
	if startMS > endMS {
		return 0, 0, contract.ErrBadRequest("时间范围起始日期不能晚于结束日期")
	}
	return startMS, endMS, nil
}
