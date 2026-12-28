package twitter

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/httpx"
	"github.com/ZyphrZero/omniclip/internal/platforms/douyin"
	"github.com/ZyphrZero/omniclip/internal/registry"
)

const (
	defaultSyndicationEndpoint = "https://cdn.syndication.twimg.com/tweet-result"
	defaultGuestActivateURL    = "https://api.x.com/1.1/guest/activate.json"
	defaultGuestGraphQLURL     = "https://api.x.com/graphql/4PdbzTmQ5PTjz9RiureISQ/TweetResultByRestId"
	guestTokenCacheTTL         = 25 * time.Minute
)

// SyndicationToken computes the public `token` parameter used by Twitter's official
// embed syndication API: `((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, ”)`.
func SyndicationToken(tweetID string) string {
	f, err := strconv.ParseFloat(strings.TrimSpace(tweetID), 64)
	if err != nil || f <= 0 {
		return "a"
	}
	val := (f / 1e15) * math.Pi
	const digits = "0123456789abcdefghijklmnopqrstuvwxyz"

	intPart := int64(val)
	fracPart := val - float64(intPart)

	var intBuf []byte
	for intPart > 0 {
		rem := intPart % 36
		intBuf = append([]byte{digits[rem]}, intBuf...)
		intPart /= 36
	}

	var b strings.Builder
	for _, ch := range intBuf {
		if ch != '0' {
			b.WriteByte(ch)
		}
	}
	for i := 0; i < 11 && fracPart > 0; i++ {
		fracPart *= 36.0
		d := int(fracPart)
		if d < 0 {
			d = 0
		} else if d >= 36 {
			d = 35
		}
		fracPart -= float64(d)
		if d != 0 {
			b.WriteByte(digits[d])
		}
	}

	if b.Len() == 0 {
		return "a"
	}
	return b.String()
}

type syndicationTweetPayload struct {
	TypeName          string             `json:"__typename"`
	IDStr             string             `json:"id_str"`
	Text              string             `json:"text"`
	CreatedAt         string             `json:"created_at"`
	FavoriteCount     int64              `json:"favorite_count"`
	ConversationCount int64              `json:"conversation_count"`
	PossiblySensitive bool               `json:"possibly_sensitive"`
	User              syndicationUser    `json:"user"`
	MediaDetails      []rawTwitterMedia  `json:"mediaDetails"`
	Photos            []syndicationPhoto `json:"photos"`
	Video             *syndicationVideo  `json:"video"`
	Tombstone         *struct {
		Text struct {
			Text string `json:"text"`
		} `json:"text"`
	} `json:"tombstone"`
	Entities struct {
		Hashtags []struct {
			Text string `json:"text"`
		} `json:"hashtags"`
	} `json:"entities"`
	QuotedTweet *syndicationTweetPayload `json:"quoted_tweet"`
}

type syndicationUser struct {
	IDStr                string `json:"id_str"`
	Name                 string `json:"name"`
	ScreenName           string `json:"screen_name"`
	ProfileImageURLHTTPS string `json:"profile_image_url_https"`
}

type syndicationPhoto struct {
	URL    string `json:"url"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
}

type syndicationVideo struct {
	DurationMs int64  `json:"durationMs"`
	Poster     string `json:"poster"`
	Variants   []struct {
		Type string `json:"type"`
		Src  string `json:"src"`
	} `json:"variants"`
}

func (p *Parser) fetchSyndicationTweet(ctx context.Context, tweetID string, req *registry.ParseRequest, wantComments bool) (*contract.MediaData, error) {
	u, err := url.Parse(p.syndicationEndpoint)
	if err != nil {
		return nil, contract.WrapError(contract.CodeInternalError, "构建推文解析地址失败", err)
	}
	q := u.Query()
	q.Set("id", tweetID)
	q.Set("token", SyndicationToken(tweetID))
	q.Set("lang", "zh-cn")
	u.RawQuery = q.Encode()

	// Strictly zero credentials sent to cdn.syndication.twimg.com.
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, contract.WrapError(contract.CodeInternalError, "创建推文请求失败", err)
	}
	httpReq.Header.Set("User-Agent", defaultTwitterUA)
	httpReq.Header.Set("Accept", "application/json, text/plain, */*")
	httpReq.Header.Set("Referer", "https://platform.twitter.com/")

	resp, err := p.client.DoNoRedirect(httpReq)
	if err != nil {
		if ctx.Err() != nil {
			return nil, contract.WrapError(contract.CodeGatewayTimeout, "请求 X (Twitter) 推文超时", err)
		}
		return nil, contract.WrapError(contract.CodeInternalError, "请求 X (Twitter) 推文失败", err)
	}
	body, err := httpx.ReadResponseBody(resp, 4<<20)
	if err != nil {
		return nil, contract.WrapError(contract.CodeInternalError, "读取 X (Twitter) 响应失败", err)
	}

	if resp.StatusCode == http.StatusTooManyRequests {
		return nil, contract.ErrTooManyRequests("X (Twitter) 公共接口触发限流 (HTTP 429)，请稍后重试或配置登录 Cookie")
	}
	if resp.StatusCode == http.StatusNotFound || len(strings.TrimSpace(string(body))) == 0 || strings.TrimSpace(string(body)) == "{}" {
		return nil, contract.ErrNotFound("未找到对应的 X (Twitter) 推文（可能已删除、私密受保护，或需配置 Cookie 登录后查看）")
	}
	if resp.StatusCode != http.StatusOK {
		return nil, contract.NewError(contract.CodeInternalError, fmt.Sprintf("X (Twitter) 公共接口返回异常状态码 (HTTP %d)", resp.StatusCode))
	}

	var payload syndicationTweetPayload
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, contract.WrapError(contract.CodeInternalError, "解析 X (Twitter) 推文响应失败", err)
	}

	if strings.EqualFold(payload.TypeName, "TweetTombstone") || payload.Tombstone != nil {
		tombMsg := ""
		if payload.Tombstone != nil {
			tombMsg = strings.TrimSpace(payload.Tombstone.Text.Text)
		}
		lowerTomb := strings.ToLower(tombMsg)
		if strings.Contains(lowerTomb, "age-restricted") ||
			strings.Contains(lowerTomb, "sensitive") ||
			strings.Contains(lowerTomb, "log in") ||
			strings.Contains(tombMsg, "年龄") ||
			strings.Contains(tombMsg, "敏感") ||
			strings.Contains(tombMsg, "登录") {
			return nil, contract.ErrUnauthorized("该推文包含年龄限制或敏感内容，请在「平台登录与 Cookie」中配置 X (Twitter) Cookie（auth_token 与 ct0）后重试")
		}
		return nil, contract.ErrNotFound("该推文不可见或已被删除")
	}

	target := &payload
	isQuotedFallback := false
	if len(target.MediaDetails) == 0 && len(target.Photos) == 0 && target.Video == nil && target.QuotedTweet != nil {
		if len(target.QuotedTweet.MediaDetails) > 0 || len(target.QuotedTweet.Photos) > 0 || target.QuotedTweet.Video != nil {
			target = payload.QuotedTweet
			isQuotedFallback = true
		}
	}

	rawMedias := target.MediaDetails
	if len(rawMedias) == 0 {
		if target.Video != nil && len(target.Video.Variants) > 0 {
			rm := rawTwitterMedia{
				Type:          "video",
				MediaURLHTTPS: target.Video.Poster,
			}
			rm.VideoInfo.DurationMillis = target.Video.DurationMs
			for _, v := range target.Video.Variants {
				if strings.Contains(strings.ToLower(v.Type), "mp4") || strings.Contains(strings.ToLower(v.Src), ".mp4") {
					rm.VideoInfo.Variants = append(rm.VideoInfo.Variants, rawVideoVariant{
						ContentType: v.Type,
						URL:         v.Src,
						Bitrate:     estimateBitrateFromURL(v.Src),
					})
				}
			}
			rawMedias = append(rawMedias, rm)
		}
		for _, ph := range target.Photos {
			if strings.TrimSpace(ph.URL) == "" {
				continue
			}
			rm := rawTwitterMedia{
				Type:          "photo",
				MediaURLHTTPS: ph.URL,
			}
			rm.OriginalInfo.Width = ph.Width
			rm.OriginalInfo.Height = ph.Height
			rawMedias = append(rawMedias, rm)
		}
	}

	imgFormat := resolveImageFormatParam(req)
	reqQuality := ""
	if req != nil {
		reqQuality = req.Quality
	}

	cleanText := stripTrailingTco(payload.Text)
	createSec := contract.ParsePublishTime(payload.CreatedAt)

	screenName := strings.TrimSpace(payload.User.ScreenName)
	authorName := strings.TrimSpace(payload.User.Name)
	avatarURL := upgradeTwitterAvatarURL(payload.User.ProfileImageURLHTTPS)
	canonicalShareURL := buildCanonicalTweetURL(screenName, tweetID)

	media := buildMediaDataFromRawEntities(
		rawMedias,
		tweetMeta{
			tweetID:      tweetID,
			shareURL:     canonicalShareURL,
			text:         cleanText,
			authorName:   authorName,
			screenName:   screenName,
			authorRestID: strings.TrimSpace(payload.User.IDStr),
			avatarURL:    avatarURL,
			createSec:    createSec,
			favCount:     &payload.FavoriteCount,
			replyCount:   &payload.ConversationCount,
			hashtags:     extractSyndicationHashtags(&payload),
		},
		reqQuality,
		imgFormat,
	)

	media.Extra["source"] = "syndication"
	if isQuotedFallback {
		media.Extra["is_quoted_media"] = true
	}
	if wantComments {
		media.Extra["comment_status"] = douyin.CommentStatus{
			Requested:   true,
			Loaded:      false,
			HasMore:     false,
			Source:      "syndication",
			ErrorReason: "提取 X (Twitter) 评论区需要登录 Cookie，请在「平台登录与 Cookie」中配置 auth_token 与 ct0 后重试",
		}
	}

	return media, nil
}

func extractSyndicationHashtags(p *syndicationTweetPayload) []string {
	if p == nil || len(p.Entities.Hashtags) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(p.Entities.Hashtags))
	var out []string
	for _, h := range p.Entities.Hashtags {
		t := strings.TrimSpace(h.Text)
		if t == "" {
			continue
		}
		lower := strings.ToLower(t)
		if _, dup := seen[lower]; !dup {
			seen[lower] = struct{}{}
			out = append(out, t)
		}
	}
	return out
}

// ==================== Official Cookieless Guest-Token GraphQL Fallback ====================

var guestTweetFeaturesJSON = `{"creator_subscriptions_tweet_preview_api_enabled":true,"premium_content_api_read_enabled":false,"communities_web_enable_tweet_community_results_fetch":true,"c9s_tweet_anatomy_moderator_badge_enabled":true,"responsive_web_grok_analyze_button_fetch_trends_enabled":false,"responsive_web_grok_analyze_post_followups_enabled":false,"responsive_web_jetfuel_frame":false,"responsive_web_grok_share_attachment_enabled":true,"articles_preview_enabled":true,"responsive_web_edit_tweet_api_enabled":true,"graphql_is_translatable_rweb_tweet_is_translatable_enabled":true,"view_counts_everywhere_api_enabled":true,"longform_notetweets_consumption_enabled":true,"responsive_web_twitter_article_tweet_consumption_enabled":true,"tweet_awards_web_tipping_enabled":false,"responsive_web_grok_show_grok_translated_post":false,"responsive_web_grok_analysis_button_from_backend":false,"creator_subscriptions_quote_tweet_preview_enabled":false,"freedom_of_speech_not_reach_fetch_enabled":true,"standardized_nudges_misinfo":true,"tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled":true,"longform_notetweets_rich_text_read_enabled":true,"longform_notetweets_inline_media_enabled":true,"responsive_web_grok_image_annotation_enabled":true,"responsive_web_enhance_cards_enabled":false}`

var guestTweetFieldTogglesJSON = `{"withArticleRichContentState":true,"withArticlePlainText":false}`

func (p *Parser) getOrActivateGuestToken(ctx context.Context, forceRefresh bool) (string, error) {
	if !forceRefresh {
		p.guestMu.Lock()
		tok := p.guestToken
		valid := tok != "" && time.Now().Before(p.guestTokenExp)
		p.guestMu.Unlock()
		if valid {
			return tok, nil
		}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, defaultGuestActivateURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", publicWebBearerToken)
	req.Header.Set("User-Agent", defaultTwitterUA)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Referer", "https://x.com/")

	resp, err := p.client.DoNoRedirect(req)
	if err != nil {
		return "", err
	}
	body, err := httpx.ReadResponseBody(resp, 64<<10)
	if err != nil {
		return "", err
	}
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("guest activate HTTP %d", resp.StatusCode)
	}

	var parsed struct {
		GuestToken string `json:"guest_token"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil || strings.TrimSpace(parsed.GuestToken) == "" {
		return "", fmt.Errorf("invalid guest_token payload")
	}

	tok := strings.TrimSpace(parsed.GuestToken)
	p.guestMu.Lock()
	p.guestToken = tok
	p.guestTokenExp = time.Now().Add(guestTokenCacheTTL)
	p.guestMu.Unlock()
	return tok, nil
}

// fetchCookielessSingleTweet resolves a public single tweet without login cookies.
// It tries the lightweight Syndication endpoint first, and automatically upgrades to X's official
// Guest Token `TweetResultByRestId` GraphQL API whenever Syndication returns 403/5xx or fails.
func (p *Parser) fetchCookielessSingleTweet(ctx context.Context, tweetID string, req *registry.ParseRequest, wantComments bool) (*contract.MediaData, error) {
	syndMedia, syndErr := p.fetchSyndicationTweet(ctx, tweetID, req, wantComments)
	if syndErr == nil {
		return syndMedia, nil
	}
	// Preserve structured 401/404/429 business errors returned directly by Syndication (e.g. Tombstone / 404).
	var appErr *contract.AppError
	if asAppError(syndErr, &appErr) &&
		(appErr.Code == contract.CodeUnauthorized ||
			appErr.Code == contract.CodeNotFound ||
			appErr.Code == contract.CodeTooManyRequests) {
		return nil, syndErr
	}

	// Syndication returned 403 Forbidden or 5xx: seamlessly upgrade to official Guest Token GraphQL.
	guestMedia, guestErr := p.fetchGuestGraphQLTweet(ctx, tweetID, req, wantComments)
	if guestErr == nil {
		return guestMedia, nil
	}
	return nil, guestErr
}

func asAppError(err error, target **contract.AppError) bool {
	if err == nil {
		return false
	}
	ae, ok := err.(*contract.AppError)
	if ok {
		*target = ae
		return true
	}
	return false
}

func (p *Parser) fetchGuestGraphQLTweet(ctx context.Context, tweetID string, req *registry.ParseRequest, wantComments bool) (*contract.MediaData, error) {
	varsJSON, err := json.Marshal(map[string]any{
		"tweetId":                tweetID,
		"withCommunity":          false,
		"includePromotedContent": false,
		"withVoice":              false,
	})
	if err != nil {
		return nil, contract.WrapError(contract.CodeInternalError, "构建推文查询参数失败", err)
	}

	u, err := url.Parse(defaultGuestGraphQLURL)
	if err != nil {
		return nil, contract.WrapError(contract.CodeInternalError, "构建推文接口地址失败", err)
	}
	q := url.Values{}
	q.Set("variables", string(varsJSON))
	q.Set("features", guestTweetFeaturesJSON)
	q.Set("fieldToggles", guestTweetFieldTogglesJSON)
	u.RawQuery = q.Encode()

	for attempt := 0; attempt < 2; attempt++ {
		guestTok, tokErr := p.getOrActivateGuestToken(ctx, attempt > 0)
		if tokErr != nil {
			if ctx.Err() != nil {
				return nil, contract.WrapError(contract.CodeGatewayTimeout, "获取 X (Twitter) 访客令牌超时", tokErr)
			}
			return nil, contract.WrapError(contract.CodeInternalError, "连接 X (Twitter) 访客接口失败", tokErr)
		}

		httpReq, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
		if reqErr != nil {
			return nil, contract.WrapError(contract.CodeInternalError, "创建推文请求失败", reqErr)
		}
		httpReq.Header.Set("Authorization", publicWebBearerToken)
		httpReq.Header.Set("X-Guest-Token", guestTok)
		httpReq.Header.Set("User-Agent", defaultTwitterUA)
		httpReq.Header.Set("Accept", "*/*")
		httpReq.Header.Set("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
		httpReq.Header.Set("Referer", "https://x.com/")

		resp, doErr := p.client.DoNoRedirect(httpReq)
		if doErr != nil {
			if ctx.Err() != nil {
				return nil, contract.WrapError(contract.CodeGatewayTimeout, "请求 X (Twitter) 推文超时", doErr)
			}
			return nil, contract.WrapError(contract.CodeInternalError, "请求 X (Twitter) 推文失败", doErr)
		}
		body, readErr := httpx.ReadResponseBody(resp, 4<<20)
		if readErr != nil {
			return nil, contract.WrapError(contract.CodeInternalError, "读取 X (Twitter) 响应失败", readErr)
		}

		if (resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden) && attempt == 0 {
			continue
		}
		if resp.StatusCode == http.StatusTooManyRequests {
			return nil, contract.ErrTooManyRequests("X (Twitter) 访客接口触发限流 (HTTP 429)，请配置登录 Cookie 或稍后重试")
		}
		if resp.StatusCode != http.StatusOK {
			return nil, contract.NewError(contract.CodeInternalError, fmt.Sprintf("X (Twitter) 访客接口返回异常状态码 (HTTP %d)", resp.StatusCode))
		}

		dec := json.NewDecoder(strings.NewReader(string(body)))
		dec.UseNumber()
		var data map[string]any
		if err := dec.Decode(&data); err != nil {
			return nil, contract.WrapError(contract.CodeInternalError, "解析 X (Twitter) 推文 JSON 失败", err)
		}

		tweetRes := mapObj(data, "data", "tweetResult", "result")
		if len(tweetRes) == 0 {
			return nil, contract.ErrNotFound("未找到对应的 X (Twitter) 推文（可能已删除、私密受保护，或需配置 Cookie 登录后查看）")
		}

		typeName := mapStr(tweetRes, "__typename")
		if strings.EqualFold(typeName, "TweetTombstone") {
			tombObj := mapObj(tweetRes, "tombstone")
			tombType := mapStr(tombObj, "__typename")
			tombMsg := mapStr(mapObj(tombObj, "text"), "text")
			lowerTomb := strings.ToLower(tombMsg)
			if strings.EqualFold(tombType, "BlurredMediaTombstone") ||
				strings.Contains(lowerTomb, "age-restricted") ||
				strings.Contains(lowerTomb, "adult") ||
				strings.Contains(lowerTomb, "sensitive") ||
				strings.Contains(lowerTomb, "log in") ||
				strings.Contains(lowerTomb, "view") ||
				strings.Contains(tombMsg, "年龄") ||
				strings.Contains(tombMsg, "敏感") ||
				strings.Contains(tombMsg, "登录") {
				return nil, contract.ErrUnauthorized("该推文包含年龄限制或敏感媒体内容，请在「平台登录与 Cookie」中配置 X (Twitter) Cookie（auth_token 与 ct0）后重试")
			}
			if tombMsg != "" {
				return nil, contract.ErrNotFound("该推文不可见: " + tombMsg)
			}
			return nil, contract.ErrNotFound("该推文不可见或已被删除")
		}
		if strings.EqualFold(typeName, "TweetUnavailable") {
			reason := mapStr(tweetRes, "reason")
			if strings.EqualFold(reason, "NsfwLoggedOut") || strings.EqualFold(reason, "Protected") {
				return nil, contract.ErrUnauthorized("该推文受年龄或访问权限保护，请在「平台登录与 Cookie」中配置 X (Twitter) Cookie（auth_token 与 ct0）后重试")
			}
			return nil, contract.ErrNotFound("该推文不可见或已被删除")
		}

		imgFormat := resolveImageFormatParam(req)
		reqQuality := ""
		if req != nil {
			reqQuality = req.Quality
		}
		media := buildMediaDataFromGraphQLTweet(tweetRes, "", "", true, true, reqQuality, imgFormat)
		if media == nil {
			return nil, contract.ErrNotFound("无法从推文中提取有效内容")
		}
		media.Extra["source"] = "guest_graphql"
		if wantComments {
			media.Extra["comment_status"] = douyin.CommentStatus{
				Requested:   true,
				Loaded:      false,
				HasMore:     false,
				Source:      "guest_graphql",
				ErrorReason: "提取 X (Twitter) 评论区需要登录 Cookie，请在「平台登录与 Cookie」中配置 auth_token 与 ct0 后重试",
			}
		}
		return media, nil
	}

	return nil, contract.ErrUnauthorized("访问该推文需要配置 X (Twitter) 登录 Cookie（auth_token 与 ct0）")
}
