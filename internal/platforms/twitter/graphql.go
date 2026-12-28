package twitter

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/httpx"
	"github.com/ZyphrZero/omniclip/internal/platforms/douyin"
	"github.com/ZyphrZero/omniclip/internal/registry"
	"github.com/ZyphrZero/omniclip/internal/shareurl"
)

const (
	defaultTwitterUA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36"

	// Public Web OAuth2 anonymous client bearer token used by x.com responsive-web bundles
	// (identical across all x.com web clients, paired with user auth_token + ct0 CSRF token).
	publicWebBearerToken = "Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA"

	defaultGraphQLBaseURL      = "https://x.com/i/api/graphql"
	defaultRelayGraphQLBaseURL = "https://api.x.com/graphql"
	maxTID404Retries           = 2
	maxCommentPagesLimit       = 10
)

var (
	reAvatarNormalSuffix = regexp.MustCompile(`_normal(\.[A-Za-z0-9]+)$`)
	reTrailingTco        = regexp.MustCompile(`(?:\s*https?://t\.co/[A-Za-z0-9]+)+\s*$`)
	reVideoDimInURL      = regexp.MustCompile(`/(\d{2,5})x(\d{2,5})/`)
)

type graphqlEndpointSpec struct {
	queryID         string
	opName          string
	baseURLOverride string
	features        map[string]bool
	fieldToggles    map[string]bool
	omitFeatures    bool
	requireTID      bool
}

var timelineFeaturesBase = map[string]bool{
	"responsive_web_graphql_exclude_directive_enabled":                        true,
	"verified_phone_label_enabled":                                            false,
	"creator_subscriptions_tweet_preview_api_enabled":                         true,
	"responsive_web_graphql_timeline_navigation_enabled":                      true,
	"responsive_web_graphql_skip_user_profile_image_extensions_enabled":       false,
	"tweetypie_unmention_optimization_enabled":                                true,
	"responsive_web_edit_tweet_api_enabled":                                   true,
	"graphql_is_translatable_rweb_tweet_is_translatable_enabled":              true,
	"view_counts_everywhere_api_enabled":                                      true,
	"longform_notetweets_consumption_enabled":                                 true,
	"responsive_web_twitter_article_tweet_consumption_enabled":                false,
	"tweet_awards_web_tipping_enabled":                                        false,
	"freedom_of_speech_not_reach_fetch_enabled":                               true,
	"standardized_nudges_misinfo":                                             true,
	"tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled": true,
	"longform_notetweets_rich_text_read_enabled":                              true,
	"longform_notetweets_inline_media_enabled":                                true,
	"responsive_web_media_download_video_enabled":                             false,
	"responsive_web_enhance_cards_enabled":                                    false,
}

var searchDetailFeatures = map[string]bool{
	"rweb_video_screen_enabled":                                               false,
	"profile_label_improvements_pcf_label_in_post_enabled":                    true,
	"rweb_tipjar_consumption_enabled":                                         true,
	"verified_phone_label_enabled":                                            false,
	"creator_subscriptions_tweet_preview_api_enabled":                         true,
	"responsive_web_graphql_timeline_navigation_enabled":                      true,
	"responsive_web_graphql_skip_user_profile_image_extensions_enabled":       false,
	"premium_content_api_read_enabled":                                        false,
	"communities_web_enable_tweet_community_results_fetch":                    true,
	"c9s_tweet_anatomy_moderator_badge_enabled":                               true,
	"responsive_web_grok_analyze_button_fetch_trends_enabled":                 false,
	"responsive_web_grok_analyze_post_followups_enabled":                      true,
	"responsive_web_jetfuel_frame":                                            false,
	"responsive_web_grok_share_attachment_enabled":                            true,
	"articles_preview_enabled":                                                true,
	"responsive_web_edit_tweet_api_enabled":                                   true,
	"graphql_is_translatable_rweb_tweet_is_translatable_enabled":              true,
	"view_counts_everywhere_api_enabled":                                      true,
	"longform_notetweets_consumption_enabled":                                 true,
	"responsive_web_twitter_article_tweet_consumption_enabled":                true,
	"tweet_awards_web_tipping_enabled":                                        false,
	"responsive_web_grok_show_grok_translated_post":                           false,
	"responsive_web_grok_analysis_button_from_backend":                        false,
	"creator_subscriptions_quote_tweet_preview_enabled":                       false,
	"freedom_of_speech_not_reach_fetch_enabled":                               true,
	"standardized_nudges_misinfo":                                             true,
	"tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled": true,
	"longform_notetweets_rich_text_read_enabled":                              true,
	"longform_notetweets_inline_media_enabled":                                true,
	"responsive_web_grok_image_annotation_enabled":                            true,
	"responsive_web_enhance_cards_enabled":                                    false,
}

func mergeBoolMaps(base, extra map[string]bool) map[string]bool {
	out := make(map[string]bool, len(base)+len(extra))
	for k, v := range base {
		out[k] = v
	}
	for k, v := range extra {
		out[k] = v
	}
	return out
}

var graphqlEndpoints = map[string]graphqlEndpointSpec{
	"user_profile": {
		queryID: "gEyDv8Fmv2BVTYIAf32nbA",
		opName:  "UserByScreenName",
		features: map[string]bool{
			"hidden_profile_subscriptions_enabled":                              true,
			"payments_enabled":                                                  false,
			"rweb_xchat_enabled":                                                false,
			"profile_label_improvements_pcf_label_in_post_enabled":              true,
			"rweb_tipjar_consumption_enabled":                                   true,
			"verified_phone_label_enabled":                                      false,
			"subscriptions_verification_info_is_identity_verified_enabled":      true,
			"subscriptions_verification_info_verified_since_enabled":            true,
			"highlights_tweets_tab_ui_enabled":                                  true,
			"responsive_web_twitter_article_notes_tab_enabled":                  true,
			"subscriptions_feature_can_gift_premium":                            true,
			"creator_subscriptions_tweet_preview_api_enabled":                   true,
			"responsive_web_graphql_skip_user_profile_image_extensions_enabled": false,
			"responsive_web_graphql_timeline_navigation_enabled":                true,
		},
		fieldToggles: map[string]bool{"withAuxiliaryUserLabels": true},
	},
	"user_media": {
		queryID:  "Le6KlbilFmSu-5VltFND-Q",
		opName:   "UserMedia",
		features: timelineFeaturesBase,
	},
	"user_tweets": {
		queryID:      "2GIWTr7XwadIixZDtyXd4A",
		opName:       "UserTweets",
		features:     mergeBoolMaps(timelineFeaturesBase, map[string]bool{"rweb_lists_timeline_redesign_enabled": true}),
		fieldToggles: map[string]bool{"withAuxiliaryUserLabels": false, "withArticleRichContentState": false},
	},
	"user_highlights": {
		queryID: "w9-i9VNm_92GYFaiyGT1NA",
		opName:  "UserHighlightsTweets",
		features: mergeBoolMaps(timelineFeaturesBase, map[string]bool{
			"c9s_tweet_anatomy_moderator_badge_enabled": true,
			"rweb_video_timestamps_enabled":             true,
		}),
	},
	"user_likes_relay": {
		queryID:         "zlvSW7pprB4SChkzna6-qA",
		opName:          "likesQuery",
		baseURLOverride: defaultRelayGraphQLBaseURL,
		omitFeatures:    true,
		requireTID:      true,
	},
	"user_likes": {
		queryID: "-fbTO1rKPa3nO6-XIRgEFQ",
		opName:  "Likes",
		features: mergeBoolMaps(timelineFeaturesBase, map[string]bool{
			"c9s_tweet_anatomy_moderator_badge_enabled": true,
			"rweb_video_timestamps_enabled":             true,
		}),
	},
	"search": {
		queryID:    "AIdc203rPpK_k_2KWSdm7g",
		opName:     "SearchTimeline",
		features:   searchDetailFeatures,
		requireTID: true,
	},
	"tweet_detail": {
		queryID:  "_8aYOgEDz35BrBcBal1-_w",
		opName:   "TweetDetail",
		features: searchDetailFeatures,
		fieldToggles: map[string]bool{
			"withArticleRichContentState": true,
			"withArticlePlainText":        false,
			"withGrokAnalyze":             false,
			"withDisallowedReplyControls": false,
		},
		requireTID: true,
	},
}

func (p *Parser) graphqlGet(
	ctx context.Context,
	endpointKey string,
	variables map[string]any,
	referer string,
	auth AuthCredentials,
) (map[string]any, error) {
	spec, exists := graphqlEndpoints[endpointKey]
	if !exists {
		return nil, contract.ErrInternal("未知的 X GraphQL 接口标识")
	}

	baseURL := strings.TrimRight(p.graphqlBaseURL, "/")
	if spec.baseURLOverride != "" && strings.EqualFold(baseURL, defaultGraphQLBaseURL) {
		baseURL = strings.TrimRight(spec.baseURLOverride, "/")
	}
	endpointURL := fmt.Sprintf("%s/%s/%s", baseURL, spec.queryID, spec.opName)
	if !shareurl.AllowsCredentials("twitter", endpointURL) {
		return nil, contract.ErrUnauthorized("目标接口域名不允许发送 X (Twitter) 登录凭据")
	}

	cookieHdr := auth.CookieForURL(endpointURL)
	if cookieHdr == "" || auth.CT0 == "" {
		return nil, contract.ErrUnauthorized("该操作需要 X (Twitter) 登录 Cookie（含 auth_token 与 ct0）")
	}

	varsJSON, err := json.Marshal(variables)
	if err != nil {
		return nil, contract.WrapError(contract.CodeInternalError, "序列化 GraphQL 参数失败", err)
	}

	u, err := url.Parse(endpointURL)
	if err != nil {
		return nil, contract.WrapError(contract.CodeInternalError, "无效的 GraphQL 地址", err)
	}
	q := url.Values{}
	q.Set("variables", string(varsJSON))
	if !spec.omitFeatures {
		featJSON, featErr := json.Marshal(spec.features)
		if featErr != nil {
			return nil, contract.WrapError(contract.CodeInternalError, "序列化 GraphQL features 失败", featErr)
		}
		q.Set("features", string(featJSON))
	}
	if len(spec.fieldToggles) > 0 {
		ftJSON, ftErr := json.Marshal(spec.fieldToggles)
		if ftErr == nil {
			q.Set("fieldToggles", string(ftJSON))
		}
	}
	u.RawQuery = q.Encode()

	var txID string
	if spec.requireTID {
		txID, err = p.txProvider.GenerateID(ctx, auth, http.MethodGet, endpointURL)
		if err != nil {
			return nil, contract.WrapError(contract.CodeInternalError, "初始化 X-Client-Transaction-ID 校验签名失败，请检查网络或 Cookie 状态", err)
		}
	}

	for tidRetries := 0; ; {
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
		if reqErr != nil {
			return nil, contract.WrapError(contract.CodeInternalError, "构造 X GraphQL 请求失败", reqErr)
		}
		req.Header.Set("User-Agent", defaultTwitterUA)
		req.Header.Set("Accept", "*/*")
		req.Header.Set("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
		req.Header.Set("Authorization", publicWebBearerToken)
		req.Header.Set("Cookie", cookieHdr)
		req.Header.Set("X-Csrf-Token", auth.CT0)
		req.Header.Set("X-Twitter-Active-User", "yes")
		req.Header.Set("X-Twitter-Auth-Type", "OAuth2Session")
		req.Header.Set("X-Twitter-Client-Language", "zh-cn")
		if referer != "" {
			req.Header.Set("Referer", referer)
		}
		if txID != "" {
			req.Header.Set("X-Client-Transaction-Id", txID)
		}

		resp, doErr := p.client.DoNoRedirect(req)
		if doErr != nil {
			if ctx.Err() != nil {
				return nil, contract.WrapError(contract.CodeGatewayTimeout, "请求 X (Twitter) 接口超时", doErr)
			}
			return nil, contract.WrapError(contract.CodeInternalError, "请求 X (Twitter) 接口失败", doErr)
		}
		body, readErr := httpx.ReadResponseBody(resp, 8<<20)
		if readErr != nil {
			return nil, contract.WrapError(contract.CodeInternalError, "读取 X (Twitter) 接口响应失败", readErr)
		}

		// Mirror twitter_download: on 404 when require_tid is active, refresh X-Client-Transaction-ID up to 2 times.
		if resp.StatusCode == http.StatusNotFound && spec.requireTID && tidRetries < maxTID404Retries {
			tidRetries++
			if _, refErr := p.txProvider.Refresh(ctx, auth); refErr == nil {
				if nextID, genErr := p.txProvider.GenerateID(ctx, auth, http.MethodGet, endpointURL); genErr == nil {
					txID = nextID
					continue
				}
			}
		}

		bodyStr := string(body)
		if resp.StatusCode == http.StatusTooManyRequests || strings.Contains(bodyStr, "Rate limit exceeded") {
			resetHint := ""
			if resetRaw := strings.TrimSpace(resp.Header.Get("X-Rate-Limit-Reset")); resetRaw != "" {
				if ts, parseErr := strconv.ParseInt(resetRaw, 10, 64); parseErr == nil && ts > 0 {
					resetHint = "，预计重置时间 " + time.Unix(ts, 0).In(contract.ShanghaiZone).Format("15:04:05")
				}
			}
			return nil, contract.ErrTooManyRequests("X (Twitter) API 调用次数已超限 (HTTP 429" + resetHint + ")，请稍后重试")
		}

		if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
			return nil, contract.ErrUnauthorized(fmt.Sprintf("X (Twitter) Cookie 无效、已过期或无权访问 (HTTP %d)，请更新 auth_token 与 ct0", resp.StatusCode))
		}
		if resp.StatusCode == http.StatusNotFound {
			return nil, contract.ErrNotFound("未找到请求的 X (Twitter) 内容")
		}
		if resp.StatusCode != http.StatusOK {
			return nil, contract.NewError(contract.CodeInternalError, fmt.Sprintf("X (Twitter) 接口 [%s] 请求失败 (HTTP %d)", spec.opName, resp.StatusCode))
		}

		dec := json.NewDecoder(strings.NewReader(bodyStr))
		dec.UseNumber()
		var data map[string]any
		if err := dec.Decode(&data); err != nil {
			return nil, contract.WrapError(contract.CodeInternalError, "X (Twitter) 接口返回非 JSON 内容", err)
		}

		if errs, hasErrs := data["errors"].([]any); hasErrs && len(errs) > 0 && isGraphQLDataEmpty(data["data"]) {
			firstMsg := extractFirstGraphQLErrorMessage(errs)
			if strings.Contains(strings.ToLower(firstMsg), "authenticate") || strings.Contains(strings.ToLower(firstMsg), "token") {
				return nil, contract.ErrUnauthorized("X (Twitter) 登录凭证已失效: " + firstMsg)
			}
			if strings.Contains(strings.ToLower(firstMsg), "rate limit") {
				return nil, contract.ErrTooManyRequests("X (Twitter) API 触发限流: " + firstMsg)
			}
			return nil, contract.NewError(contract.CodeInternalError, "X GraphQL 错误: "+firstMsg)
		}

		return data, nil
	}
}

func isGraphQLDataEmpty(raw any) bool {
	if raw == nil {
		return true
	}
	if m, ok := raw.(map[string]any); ok {
		return len(m) == 0
	}
	return false
}

func extractFirstGraphQLErrorMessage(errs []any) string {
	for _, item := range errs {
		if m, ok := item.(map[string]any); ok {
			if msg, _ := m["message"].(string); strings.TrimSpace(msg) != "" {
				return strings.TrimSpace(msg)
			}
		}
	}
	return "请求被拒绝"
}

// ==================== GraphQL JSON Tree Helpers (Compatible with Old & New Twitter Schemas) ====================

func unwrapTweetMap(obj map[string]any) map[string]any {
	if len(obj) == 0 {
		return nil
	}
	if inner, ok := obj["tweet"].(map[string]any); ok && len(inner) > 0 {
		return inner
	}
	return obj
}

func mapObj(m map[string]any, keys ...string) map[string]any {
	cur := m
	for _, k := range keys {
		if len(cur) == 0 {
			return nil
		}
		next, ok := cur[k].(map[string]any)
		if !ok {
			return nil
		}
		cur = next
	}
	return cur
}

func mapSlice(m map[string]any, keys ...string) []any {
	if len(keys) == 0 || len(m) == 0 {
		return nil
	}
	parent := m
	if len(keys) > 1 {
		parent = mapObj(m, keys[:len(keys)-1]...)
	}
	if len(parent) == 0 {
		return nil
	}
	sl, _ := parent[keys[len(keys)-1]].([]any)
	return sl
}

func mapStr(m map[string]any, key string) string {
	if len(m) == 0 {
		return ""
	}
	switch v := m[key].(type) {
	case string:
		return strings.TrimSpace(v)
	case json.Number:
		return strings.TrimSpace(v.String())
	default:
		return ""
	}
}

func mapInt64(m map[string]any, key string) (int64, bool) {
	if len(m) == 0 {
		return 0, false
	}
	switch v := m[key].(type) {
	case json.Number:
		if n, err := v.Int64(); err == nil {
			return n, true
		}
		if f, err := v.Float64(); err == nil {
			return int64(f), true
		}
	case float64:
		return int64(v), true
	case int64:
		return v, true
	case int:
		return int64(v), true
	case string:
		if n, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64); err == nil {
			return n, true
		}
	}
	return 0, false
}

func extractUserNames(userRes map[string]any) (name, screenName string) {
	if len(userRes) == 0 {
		return "", ""
	}
	core := mapObj(userRes, "core")
	legacy := mapObj(userRes, "legacy")
	name = mapStr(core, "name")
	if name == "" {
		name = mapStr(legacy, "name")
	}
	screenName = mapStr(core, "screen_name")
	if screenName == "" {
		screenName = mapStr(legacy, "screen_name")
	}
	return name, screenName
}

func extractUserAvatar(userRes map[string]any) string {
	raw := mapStr(mapObj(userRes, "avatar"), "image_url")
	if raw == "" {
		raw = mapStr(mapObj(userRes, "legacy"), "profile_image_url_https")
	}
	return upgradeTwitterAvatarURL(raw)
}

func upgradeTwitterAvatarURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	return reAvatarNormalSuffix.ReplaceAllString(trimmed, "_400x400$1")
}

func instType(inst map[string]any) string {
	return firstNonEmptyStr(mapStr(inst, "type"), mapStr(inst, "__typename"))
}

func entryID(entry map[string]any) string {
	return firstNonEmptyStr(mapStr(entry, "entryId"), mapStr(entry, "entry_id"))
}

func cursorType(m map[string]any) string {
	return firstNonEmptyStr(mapStr(m, "cursorType"), mapStr(m, "cursor_type"))
}

func extractUserTimelineInstructions(data map[string]any) []any {
	if len(data) == 0 {
		return nil
	}
	if relayLikes := mapSlice(data, "data", "user_result_by_rest_id", "result", "favorites_by_time_timeline_v2", "timeline", "instructions"); len(relayLikes) > 0 {
		return relayLikes
	}
	if relayUser := mapObj(data, "data", "user_result_by_rest_id", "result"); len(relayUser) > 0 {
		if insts := extractTimelineInstructions(relayUser); len(insts) > 0 {
			return insts
		}
	}
	return extractTimelineInstructions(mapObj(data, "data", "user", "result"))
}

func extractTimelineInstructions(userRes map[string]any) []any {
	if len(userRes) == 0 {
		return nil
	}
	tlWrapper := mapObj(userRes, "favorites_by_time_timeline_v2")
	if len(tlWrapper) == 0 {
		tlWrapper = mapObj(userRes, "timeline_v2")
	}
	if len(tlWrapper) == 0 {
		tlWrapper = mapObj(userRes, "timeline")
	}
	tl := mapObj(tlWrapper, "timeline")
	if len(tl) == 0 {
		tl = tlWrapper
	}
	return mapSlice(tl, "instructions")
}

func extractEntries(instructions []any) []map[string]any {
	for i := len(instructions) - 1; i >= 0; i-- {
		inst, ok := instructions[i].(map[string]any)
		if !ok {
			continue
		}
		if instType(inst) == "TimelineAddEntries" {
			if entries := toMapSlice(mapSlice(inst, "entries")); len(entries) > 0 {
				return entries
			}
		}
	}
	for i := len(instructions) - 1; i >= 0; i-- {
		inst, ok := instructions[i].(map[string]any)
		if !ok {
			continue
		}
		if entries := toMapSlice(mapSlice(inst, "entries")); len(entries) > 0 {
			return entries
		}
	}
	return nil
}

func extractModuleItems(instructions []any) []map[string]any {
	for _, raw := range instructions {
		inst, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		if items := toMapSlice(mapSlice(inst, "moduleItems")); len(items) > 0 {
			return items
		}
		if items := toMapSlice(mapSlice(inst, "module_items")); len(items) > 0 {
			return items
		}
	}
	return nil
}

func toMapSlice(raw []any) []map[string]any {
	if len(raw) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(raw))
	for _, item := range raw {
		if m, ok := item.(map[string]any); ok && len(m) > 0 {
			out = append(out, m)
		}
	}
	return out
}

func isTerminatedBottom(instructions []any) bool {
	for _, raw := range instructions {
		inst, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		if instType(inst) == "TimelineTerminateTimeline" && strings.EqualFold(mapStr(inst, "direction"), "Bottom") {
			return true
		}
	}
	return false
}

func extractBottomCursor(instructions []any) string {
	for i := len(instructions) - 1; i >= 0; i-- {
		inst, ok := instructions[i].(map[string]any)
		if !ok || instType(inst) != "TimelineReplaceEntry" {
			continue
		}
		entry := mapObj(inst, "entry")
		content := mapObj(entry, "content")
		itemContent := mapObj(content, "itemContent")
		ctype := strings.ToLower(firstNonEmptyStr(cursorType(content), cursorType(itemContent)))
		eid := strings.ToLower(firstNonEmptyStr(entryID(entry), mapStr(inst, "entry_id_to_replace")))
		val := firstNonEmptyStr(mapStr(content, "value"), mapStr(itemContent, "value"))
		if (ctype == "bottom" || strings.Contains(eid, "cursor-bottom")) && val != "" {
			return val
		}
	}

	entries := extractEntries(instructions)
	for i := len(entries) - 1; i >= 0; i-- {
		entry := entries[i]
		eid := strings.ToLower(entryID(entry))
		content := mapObj(entry, "content")
		itemContent := mapObj(content, "itemContent")
		ctype := strings.ToLower(firstNonEmptyStr(cursorType(content), cursorType(itemContent)))
		if ctype == "bottom" || strings.Contains(eid, "cursor-bottom") || strings.Contains(eid, "bottom") || strings.Contains(eid, "showmorethreads") {
			val := firstNonEmptyStr(mapStr(content, "value"), mapStr(itemContent, "value"))
			if val != "" {
				return val
			}
		}
	}
	return ""
}

func extractTweetTimestampMS(tweetObj map[string]any) int64 {
	tweetObj = unwrapTweetMap(tweetObj)
	legacy := mapObj(tweetObj, "legacy")
	if createdAt := mapStr(legacy, "created_at"); createdAt != "" {
		if t, err := time.Parse(time.RubyDate, createdAt); err == nil && t.UnixMilli() > 0 {
			return t.UnixMilli()
		}
		if sec := contract.ParsePublishTime(createdAt); sec > 0 {
			return sec * 1000
		}
	}
	if ms, ok := mapInt64(mapObj(tweetObj, "details"), "created_at_ms"); ok && ms > 0 {
		return ms
	}
	if ms, ok := mapInt64(mapObj(tweetObj, "core"), "created_at_ms"); ok && ms > 0 {
		return ms
	}

	ec := mapObj(tweetObj, "edit_control")
	if ms, ok := mapInt64(ec, "editable_until_msecs"); ok && ms > 3600000 {
		return ms - 3600000
	}
	initEC := mapObj(ec, "edit_control_initial")
	if ms, ok := mapInt64(initEC, "editable_until_msecs"); ok && ms > 3600000 {
		return ms - 3600000
	}
	return 0
}

func extractFullText(tweetObj map[string]any, stripTco bool) string {
	noteText := mapStr(mapObj(tweetObj, "note_tweet", "note_tweet_results", "result"), "text")
	if noteText == "" {
		noteText = mapStr(mapObj(tweetObj, "legacy"), "full_text")
	}
	if noteText == "" {
		noteText = mapStr(mapObj(tweetObj, "details"), "full_text")
	}
	if stripTco {
		noteText = stripTrailingTco(noteText)
	}
	return strings.TrimSpace(noteText)
}

func stripTrailingTco(text string) string {
	return strings.TrimSpace(reTrailingTco.ReplaceAllString(text, ""))
}

// ==================== Media Extraction & 3.0 MediaData Construction ====================

type rawVideoVariant struct {
	Bitrate     int64  `json:"bitrate"`
	ContentType string `json:"content_type"`
	URL         string `json:"url"`
}

type rawTwitterMedia struct {
	IDStr         string `json:"id_str"`
	Type          string `json:"type"` // "photo" | "video" | "animated_gif"
	MediaURLHTTPS string `json:"media_url_https"`
	ExpandedURL   string `json:"expanded_url"`
	OriginalInfo  struct {
		Width  int `json:"width"`
		Height int `json:"height"`
	} `json:"original_info"`
	VideoInfo struct {
		DurationMillis int64             `json:"duration_millis"`
		AspectRatio    []int             `json:"aspect_ratio"`
		Variants       []rawVideoVariant `json:"variants"`
	} `json:"video_info"`
}

type tweetMeta struct {
	tweetID      string
	shareURL     string
	text         string
	authorName   string
	screenName   string
	authorRestID string
	avatarURL    string
	createSec    int64
	viewCount    *int64
	favCount     *int64
	replyCount   *int64
	bookmarkCnt  *int64
	shareCount   *int64
	hashtags     []string
	isRetweet    bool
}

func decodeRawMediaSlice(tweetLegacy map[string]any) []rawTwitterMedia {
	return decodeTweetMediaSlice(nil, tweetLegacy)
}

func decodeTweetMediaSlice(tweetObj, tweetLegacy map[string]any) []rawTwitterMedia {
	candidates := [][]any{
		mapSlice(tweetLegacy, "extended_entities", "media"),
		mapSlice(tweetObj, "media_entities2"),
		mapSlice(tweetLegacy, "entities", "media"),
	}
	for _, rawList := range candidates {
		if len(rawList) == 0 {
			continue
		}
		rawBytes, err := json.Marshal(rawList)
		if err != nil {
			continue
		}
		var parsed []rawTwitterMedia
		if err := json.Unmarshal(rawBytes, &parsed); err != nil || len(parsed) == 0 {
			continue
		}
		valid := make([]rawTwitterMedia, 0, len(parsed))
		for _, rm := range parsed {
			if strings.TrimSpace(rm.MediaURLHTTPS) != "" || len(rm.VideoInfo.Variants) > 0 {
				valid = append(valid, rm)
			}
		}
		if len(valid) > 0 {
			return valid
		}
	}
	return nil
}

func resolveImageFormatParam(req *registry.ParseRequest) string {
	if req == nil {
		return "orig"
	}
	for _, key := range []string{"image_format", "format"} {
		switch strings.ToLower(strings.TrimSpace(req.Param(key, ""))) {
		case "orig", "original":
			return "orig"
		case "png":
			return "png"
		case "jpg", "jpeg":
			return "jpg"
		}
	}
	return "orig"
}

// buildImageDownloadURL mirrors twitter_download/core/config.py build_image_download_url.
func buildImageDownloadURL(mediaURL, imageFormat string) (downloadURL, ext string) {
	base := strings.TrimSpace(mediaURL)
	if base == "" {
		return "", "jpg"
	}
	// Strip existing query if any before applying canonical twimg query.
	if qIdx := strings.IndexByte(base, '?'); qIdx > 0 {
		base = base[:qIdx]
	}
	origExt := inferTwimgExtension(base)

	switch strings.ToLower(strings.TrimSpace(imageFormat)) {
	case "png":
		return base + "?format=png&name=4096x4096", "png"
	case "jpg", "jpeg":
		return base + "?format=jpg&name=4096x4096", "jpg"
	default:
		return base + "?name=orig", origExt
	}
}

func inferTwimgExtension(mediaURL string) string {
	u, err := url.Parse(mediaURL)
	pathStr := mediaURL
	if err == nil && u != nil {
		pathStr = u.Path
	}
	if dot := strings.LastIndexByte(pathStr, '.'); dot >= 0 && dot+1 < len(pathStr) {
		ext := strings.ToLower(pathStr[dot+1:])
		switch ext {
		case "jpg", "jpeg", "png", "webp", "gif":
			return ext
		}
	}
	return "jpg"
}

type parsedVideoVariant struct {
	url         string
	bitrate     int64
	width       int
	height      int
	codec       string
	quality     string
	qualityType int
}

func parseMP4Variants(rm rawTwitterMedia) []parsedVideoVariant {
	var list []parsedVideoVariant
	seen := make(map[string]struct{})

	for _, v := range rm.VideoInfo.Variants {
		u := strings.TrimSpace(v.URL)
		if u == "" {
			continue
		}
		ct := strings.ToLower(strings.TrimSpace(v.ContentType))
		isMP4 := strings.Contains(ct, "mp4") || strings.Contains(strings.ToLower(u), ".mp4")
		if !isMP4 {
			continue
		}
		if _, dup := seen[u]; dup {
			continue
		}
		seen[u] = struct{}{}

		w, h := extractDimsFromVideoURL(u)
		if w == 0 && h == 0 && rm.OriginalInfo.Width > 0 && rm.OriginalInfo.Height > 0 {
			w = rm.OriginalInfo.Width
			h = rm.OriginalInfo.Height
		}
		br := v.Bitrate
		if br <= 0 {
			br = estimateBitrateFromDims(w, h)
		}
		codec := inferCodecFromVideoURL(u)
		qLabel := qualityLabelFromDims(w, h)
		qType := contract.InferQualityType(qLabel, w, h)

		list = append(list, parsedVideoVariant{
			url:         u,
			bitrate:     br,
			width:       w,
			height:      h,
			codec:       codec,
			quality:     qLabel,
			qualityType: qType,
		})
	}

	// Sort descending by bitrate, breaking ties by pixel area.
	sort.SliceStable(list, func(i, j int) bool {
		if list[i].bitrate != list[j].bitrate {
			return list[i].bitrate > list[j].bitrate
		}
		return list[i].width*list[i].height > list[j].width*list[j].height
	})

	return list
}

func selectPreferredVariant(variants []parsedVideoVariant, requestedQuality string) parsedVideoVariant {
	if len(variants) == 0 {
		return parsedVideoVariant{}
	}
	q := strings.ToLower(strings.TrimSpace(requestedQuality))
	if q == "" || q == "auto" || q == "original" || q == "best" {
		return variants[0]
	}

	targetShortSide := 0
	switch {
	case strings.Contains(q, "4k") || strings.Contains(q, "2160"):
		targetShortSide = 2160
	case strings.Contains(q, "2k") || strings.Contains(q, "1440"):
		targetShortSide = 1440
	case strings.Contains(q, "1080"):
		targetShortSide = 1080
	case strings.Contains(q, "720"):
		targetShortSide = 720
	case strings.Contains(q, "480") || strings.Contains(q, "540"):
		targetShortSide = 480
	case strings.Contains(q, "360"):
		targetShortSide = 360
	}
	if targetShortSide <= 0 {
		return variants[0]
	}

	// Pick highest bitrate variant whose short side <= targetShortSide (or closest available).
	for _, v := range variants {
		short := minPositive(v.width, v.height)
		if short > 0 && short <= targetShortSide+60 {
			return v
		}
	}
	return variants[len(variants)-1]
}

func extractDimsFromVideoURL(rawURL string) (int, int) {
	if m := reVideoDimInURL.FindStringSubmatch(rawURL); len(m) == 3 {
		w, _ := strconv.Atoi(m[1])
		h, _ := strconv.Atoi(m[2])
		return w, h
	}
	return 0, 0
}

func estimateBitrateFromURL(rawURL string) int64 {
	w, h := extractDimsFromVideoURL(rawURL)
	return estimateBitrateFromDims(w, h)
}

func estimateBitrateFromDims(w, h int) int64 {
	short := minPositive(w, h)
	switch {
	case short >= 1080:
		return 8_000_000
	case short >= 720:
		return 2_176_000
	case short >= 480:
		return 950_000
	case short > 0:
		return 432_000
	default:
		return 0
	}
}

func inferCodecFromVideoURL(rawURL string) string {
	lower := strings.ToLower(rawURL)
	switch {
	case strings.Contains(lower, "/hev1/") || strings.Contains(lower, "/hvc1/"):
		return "h265"
	case strings.Contains(lower, "/av01/"):
		return "av1"
	default:
		return "h264"
	}
}

func qualityLabelFromDims(w, h int) string {
	short := minPositive(w, h)
	switch {
	case short >= 2160:
		return "4K"
	case short >= 1440:
		return "2K"
	case short >= 1080:
		return "1080p"
	case short >= 720:
		return "720p"
	case short >= 480:
		return "480p"
	case short > 0:
		return "360p"
	default:
		return "original"
	}
}

func minPositive(a, b int) int {
	if a <= 0 {
		return b
	}
	if b <= 0 || a < b {
		return a
	}
	return b
}

func truncateTitleFromText(text, screenName, tweetID string) string {
	clean := strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", " "), "\n", " "))
	if clean != "" {
		if utf8.RuneCountInString(clean) <= 64 {
			return clean
		}
		var b strings.Builder
		count := 0
		for _, r := range clean {
			if count >= 64 {
				break
			}
			b.WriteRune(r)
			count++
		}
		return strings.TrimSpace(b.String()) + "…"
	}
	if screenName != "" {
		return fmt.Sprintf("@%s 的推文 %s", screenName, tweetID)
	}
	return "X 推文 " + tweetID
}

func buildCanonicalTweetURL(screenName, tweetID string) string {
	if screenName != "" {
		return fmt.Sprintf("https://x.com/%s/status/%s", screenName, tweetID)
	}
	return fmt.Sprintf("https://x.com/i/web/status/%s", tweetID)
}

func buildMediaDataFromRawEntities(
	rawMedias []rawTwitterMedia,
	meta tweetMeta,
	requestedQuality string,
	imageFormat string,
) *contract.MediaData {
	media := contract.NewMediaData()
	media.Title = truncateTitleFromText(meta.text, meta.screenName, meta.tweetID)
	media.Desc = meta.text
	media.Author = contract.Author{
		Name:   meta.authorName,
		ID:     meta.screenName,
		Avatar: meta.avatarURL,
	}
	media.CreateTime = meta.createSec

	var (
		hasPrimaryVideo bool
		isGIF           bool
		imageURLs       []string
		unifiedItems    []douyin.UnifiedMediaItem
	)

	for idx, rm := range rawMedias {
		isVid := rm.Type == "video" || rm.Type == "animated_gif" || len(rm.VideoInfo.Variants) > 0
		itemID := strings.TrimSpace(rm.IDStr)
		if itemID == "" {
			itemID = fmt.Sprintf("%s_%d", meta.tweetID, idx+1)
		}

		if isVid {
			variants := parseMP4Variants(rm)
			if len(variants) == 0 {
				continue
			}
			chosen := selectPreferredVariant(variants, requestedQuality)
			cover := strings.TrimSpace(rm.MediaURLHTTPS)

			streamCands := make([]douyin.StreamCandidate, 0, len(variants))
			backups := make([]contract.VideoBackupItem, 0, len(variants))
			for _, v := range variants {
				label := v.quality
				if v.width > 0 && v.height > 0 {
					label = fmt.Sprintf("%s (%dx%d)", v.quality, v.width, v.height)
				}
				backups = append(backups, contract.VideoBackupItem{
					Label:       label,
					Quality:     v.quality,
					URL:         v.url,
					BitRate:     v.bitrate,
					Width:       v.width,
					Height:      v.height,
					Format:      "mp4",
					Codec:       v.codec,
					QualityType: v.qualityType,
				})
				streamCands = append(streamCands, douyin.StreamCandidate{
					URL:         v.url,
					BackupURLs:  []string{},
					Codec:       v.codec,
					Format:      "mp4",
					Quality:     v.quality,
					QualityType: v.qualityType,
					Width:       v.width,
					Height:      v.height,
					BitRate:     v.bitrate,
					DurationMS:  rm.VideoInfo.DurationMillis,
					Original:    v.url == variants[0].url,
				})
			}

			if !hasPrimaryVideo {
				hasPrimaryVideo = true
				isGIF = rm.Type == "animated_gif"
				media.Type = contract.MediaTypeVideo
				media.URL = chosen.url
				media.Quality = chosen.quality
				media.Cover = cover
				media.Duration = contract.DurationMillis(rm.VideoInfo.DurationMillis)
				media.VideoBackup = backups
			}

			unifiedItems = append(unifiedItems, douyin.UnifiedMediaItem{
				ID:              itemID,
				Index:           len(unifiedItems),
				Kind:            "video",
				Width:           chosen.width,
				Height:          chosen.height,
				PreviewURL:      cover,
				OriginalURL:     chosen.url,
				VideoCandidates: streamCands,
			})
		} else {
			rawImg := strings.TrimSpace(rm.MediaURLHTTPS)
			if rawImg == "" {
				continue
			}
			dlURL, ext := buildImageDownloadURL(rawImg, imageFormat)
			origURL, origExt := buildImageDownloadURL(rawImg, "orig")
			fallback4K := strings.TrimSuffix(origURL, "?name=orig") + "?name=4096x4096"

			imageURLs = append(imageURLs, dlURL)
			unifiedItems = append(unifiedItems, douyin.UnifiedMediaItem{
				ID:          itemID,
				Index:       len(unifiedItems),
				Kind:        "image",
				Width:       rm.OriginalInfo.Width,
				Height:      rm.OriginalInfo.Height,
				PreviewURL:  rawImg,
				OriginalURL: dlURL,
				ImageCandidates: []douyin.ImageCandidate{
					{URL: dlURL, CDN: "pbs.twimg.com", Format: ext, Original: imageFormat == "orig"},
					{URL: origURL, CDN: "pbs.twimg.com", Format: origExt, Original: true},
					{URL: fallback4K, CDN: "pbs.twimg.com", Format: origExt, Original: false},
					{URL: rawImg, CDN: "pbs.twimg.com", Format: origExt, Original: false},
				},
			})
		}
	}

	if hasPrimaryVideo {
		media.Type = contract.MediaTypeVideo
		// Per 3.0 Section 1: video MediaData keeps base `images: []`; mixed-media photos stay accessible in `extra.media_items` & `extra.mixed_images`.
		if len(imageURLs) > 0 {
			media.Extra["mixed_images"] = imageURLs
		}
	} else {
		media.Type = contract.MediaTypeImage
		media.Images = imageURLs
		if len(imageURLs) > 0 {
			media.Cover = imageURLs[0]
		} else {
			media.Cover = meta.avatarURL
			media.Extra["is_text_only"] = true
		}
	}

	if meta.tweetID != "" {
		media.Extra["tweet_id"] = meta.tweetID
	}
	if meta.shareURL != "" {
		media.Extra["share_url"] = meta.shareURL
		media.Extra["webpage_url"] = meta.shareURL
	}
	if meta.authorRestID != "" {
		media.Extra["author_rest_id"] = meta.authorRestID
	}
	if meta.screenName != "" {
		media.Extra["screen_name"] = meta.screenName
		media.Extra["user_home_url"] = "https://x.com/" + meta.screenName
	}
	if meta.isRetweet {
		media.Extra["is_retweet"] = true
	}
	if isGIF {
		media.Extra["is_gif"] = true
	}

	stats := contract.Statistics{
		PlayCount:    meta.viewCount,
		DiggCount:    meta.favCount,
		CommentCount: meta.replyCount,
		CollectCount: meta.bookmarkCnt,
		ShareCount:   meta.shareCount,
	}
	if stats.PlayCount != nil || stats.DiggCount != nil || stats.CommentCount != nil || stats.CollectCount != nil || stats.ShareCount != nil {
		media.Extra["statistics"] = stats
	}
	if len(meta.hashtags) > 0 {
		media.Extra["copywriting"] = map[string]any{
			"tags": meta.hashtags,
		}
	}
	if len(unifiedItems) > 0 {
		media.Extra["media_items"] = unifiedItems
	}

	media.Normalize()
	return media
}

func buildMediaDataFromGraphQLTweet(
	tweetObj map[string]any,
	ownerScreenName string,
	ownerName string,
	includeRetweet bool,
	allowTextOnly bool,
	requestedQuality string,
	imageFormat string,
) *contract.MediaData {
	tweetObj = unwrapTweetMap(tweetObj)
	if len(tweetObj) == 0 {
		return nil
	}
	if strings.EqualFold(mapStr(tweetObj, "__typename"), "TweetTombstone") {
		return nil
	}

	legacy := mapObj(tweetObj, "legacy")
	details := mapObj(tweetObj, "details")
	if len(legacy) == 0 && len(details) == 0 && len(mapSlice(tweetObj, "media_entities2")) == 0 {
		return nil
	}

	tsMS := extractTweetTimestampMS(tweetObj)
	createSec := contract.NormalizeUnixSeconds(tsMS)

	targetObj := tweetObj
	targetLegacy := legacy
	targetDetails := details
	isRetweet := false

	rtRes := mapObj(legacy, "retweeted_status_result", "result")
	if len(rtRes) == 0 {
		rtRes = mapObj(legacy, "retweeted_status_results", "result")
	}
	if len(rtRes) == 0 {
		rtRes = mapObj(tweetObj, "retweeted_status_results", "result")
	}
	if len(rtRes) > 0 {
		isRetweet = true
		if !includeRetweet {
			return nil
		}
		rtUnwrapped := unwrapTweetMap(rtRes)
		rtLeg := mapObj(rtUnwrapped, "legacy")
		rtDet := mapObj(rtUnwrapped, "details")
		if len(rtLeg) > 0 || len(rtDet) > 0 || len(mapSlice(rtUnwrapped, "media_entities2")) > 0 {
			targetObj = rtUnwrapped
			targetLegacy = rtLeg
			targetDetails = rtDet
		}
	}

	userRes := mapObj(targetObj, "core", "user_results", "result")
	authorName, authorSN := extractUserNames(userRes)
	if authorName == "" {
		authorName = ownerName
	}
	if authorSN == "" {
		authorSN = ownerScreenName
	}
	avatarURL := extractUserAvatar(userRes)
	authorRestID := mapStr(userRes, "rest_id")

	rawMedias := decodeTweetMediaSlice(targetObj, targetLegacy)
	// For single-tweet parsing, if focal tweet quotes another tweet with media and has none of its own, fall back to quoted media.
	if len(rawMedias) == 0 && allowTextOnly {
		qtRaw := mapObj(targetObj, "quoted_status_result", "result")
		if len(qtRaw) == 0 {
			qtRaw = mapObj(targetObj, "quoted_tweet_results", "result")
		}
		if qtRes := unwrapTweetMap(qtRaw); len(qtRes) > 0 {
			rawMedias = decodeTweetMediaSlice(qtRes, mapObj(qtRes, "legacy"))
		}
	}
	if len(rawMedias) == 0 && !allowTextOnly {
		return nil
	}

	tweetID := mapStr(targetObj, "rest_id")
	if tweetID == "" {
		tweetID = mapStr(targetLegacy, "id_str")
	}
	fullText := extractFullText(targetObj, true)

	targetCounts := mapObj(targetObj, "counts")
	var (
		viewPtr     *int64
		favPtr      *int64
		replyPtr    *int64
		bookmarkPtr *int64
		sharePtr    *int64
	)
	if vc, ok := mapInt64(mapObj(targetObj, "views"), "count"); ok {
		viewPtr = contract.Int64(vc)
	}
	if fc, ok := mapInt64(targetLegacy, "favorite_count"); ok {
		favPtr = contract.Int64(fc)
	} else if fc, ok := mapInt64(targetCounts, "favorite_count"); ok {
		favPtr = contract.Int64(fc)
	}
	if rc, ok := mapInt64(targetLegacy, "reply_count"); ok {
		replyPtr = contract.Int64(rc)
	} else if rc, ok := mapInt64(targetCounts, "reply_count"); ok {
		replyPtr = contract.Int64(rc)
	}
	if bc, ok := mapInt64(targetLegacy, "bookmark_count"); ok {
		bookmarkPtr = contract.Int64(bc)
	} else if bc, ok := mapInt64(targetCounts, "bookmark_count"); ok {
		bookmarkPtr = contract.Int64(bc)
	}
	rtCnt, hasRT := mapInt64(targetLegacy, "retweet_count")
	if !hasRT {
		rtCnt, hasRT = mapInt64(targetCounts, "retweet_count")
	}
	qtCnt, hasQT := mapInt64(targetLegacy, "quote_count")
	if !hasQT {
		qtCnt, hasQT = mapInt64(targetCounts, "quote_count")
	}
	if hasRT || hasQT {
		sharePtr = contract.Int64(rtCnt + qtCnt)
	}

	var hashtags []string
	seenTags := make(map[string]struct{})
	for _, tagList := range [][]any{
		mapSlice(targetLegacy, "entities", "hashtags"),
		mapSlice(targetDetails, "hashtag_entities"),
	} {
		for _, rawTag := range tagList {
			if tm, ok := rawTag.(map[string]any); ok {
				t := mapStr(tm, "text")
				if t != "" {
					lt := strings.ToLower(t)
					if _, dup := seenTags[lt]; !dup {
						seenTags[lt] = struct{}{}
						hashtags = append(hashtags, t)
					}
				}
			}
		}
	}

	return buildMediaDataFromRawEntities(
		rawMedias,
		tweetMeta{
			tweetID:      tweetID,
			shareURL:     buildCanonicalTweetURL(authorSN, tweetID),
			text:         fullText,
			authorName:   authorName,
			screenName:   authorSN,
			authorRestID: authorRestID,
			avatarURL:    avatarURL,
			createSec:    createSec,
			viewCount:    viewPtr,
			favCount:     favPtr,
			replyCount:   replyPtr,
			bookmarkCnt:  bookmarkPtr,
			shareCount:   sharePtr,
			hashtags:     hashtags,
			isRetweet:    isRetweet,
		},
		requestedQuality,
		imageFormat,
	)
}

// ==================== TweetDetail & Comment Thread Extraction ====================

func (p *Parser) fetchTweetDetailPage(
	ctx context.Context,
	tweetID string,
	cursor string,
	auth AuthCredentials,
) (focalTweet map[string]any, replyEntries []map[string]any, nextCursor string, isDone bool, err error) {
	vars := map[string]any{
		"focalTweetId":                           tweetID,
		"cursor":                                 cursor,
		"referrer":                               "tweet",
		"with_rux_injections":                    false,
		"rankingMode":                            "Relevance",
		"includePromotedContent":                 false,
		"withCommunity":                          true,
		"withQuickPromoteEligibilityTweetFields": true,
		"withBirdwatchNotes":                     true,
		"withVoice":                              true,
	}
	data, err := p.graphqlGet(ctx, "tweet_detail", vars, "https://x.com/i/web/status/"+tweetID, auth)
	if err != nil {
		return nil, nil, "", true, err
	}

	instructions := mapSlice(data, "data", "threaded_conversation_with_injections_v2", "instructions")
	entries := extractEntries(instructions)
	if len(entries) == 0 {
		return nil, nil, "", true, nil
	}

	wantEntryID := "tweet-" + tweetID
	for _, entry := range entries {
		eid := entryID(entry)
		switch {
		case eid == wantEntryID:
			focalTweet = unwrapTweetMap(mapObj(entry, "content", "itemContent", "tweet_results", "result"))
		case strings.Contains(eid, "conversationthread"):
			replyEntries = append(replyEntries, entry)
		case focalTweet == nil && strings.HasPrefix(eid, "tweet-"):
			cand := unwrapTweetMap(mapObj(entry, "content", "itemContent", "tweet_results", "result"))
			if mapStr(cand, "rest_id") == tweetID {
				focalTweet = cand
			}
		}
	}

	terminated := isTerminatedBottom(instructions)
	nextCursor = extractBottomCursor(instructions)
	isDone = terminated || nextCursor == "" || nextCursor == cursor
	return focalTweet, replyEntries, nextCursor, isDone, nil
}

func extractRepliesFromThreadEntries(
	entries []map[string]any,
	imageFormat string,
	existingMedia []douyin.UnifiedMediaItem,
	seenComments map[string]struct{},
) (comments []douyin.CommentItem, updatedMedia []douyin.UnifiedMediaItem, picCount, vidCount int) {
	updatedMedia = existingMedia

	for _, entry := range entries {
		if !strings.Contains(entryID(entry), "conversationthread") {
			continue
		}
		rawItems := toMapSlice(mapSlice(entry, "content", "items"))
		if len(rawItems) == 0 {
			continue
		}

		var rootComment *douyin.CommentItem
		for itemIdx, threadItem := range rawItems {
			itemEID := entryID(threadItem)
			if !strings.Contains(itemEID, "tweet-") && !strings.Contains(itemEID, "conversationthread") {
				continue
			}
			if strings.Contains(itemEID, "cursor") || strings.Contains(itemEID, "showmore") {
				continue
			}

			replyObj := unwrapTweetMap(mapObj(threadItem, "item", "itemContent", "tweet_results", "result"))
			legacy := mapObj(replyObj, "legacy")
			details := mapObj(replyObj, "details")
			if len(replyObj) == 0 || (len(legacy) == 0 && len(details) == 0) {
				continue
			}

			replyID := mapStr(replyObj, "rest_id")
			if replyID == "" {
				replyID = mapStr(legacy, "id_str")
			}
			if replyID == "" {
				continue
			}
			if _, dup := seenComments[replyID]; dup {
				continue
			}
			seenComments[replyID] = struct{}{}

			userRes := mapObj(replyObj, "core", "user_results", "result")
			replierName, replierSN := extractUserNames(userRes)
			if replierName == "" && replierSN == "" {
				continue
			}
			displayUser := replierName
			if replierSN != "" && displayUser != "" {
				displayUser = fmt.Sprintf("%s (@%s)", replierName, replierSN)
			} else if displayUser == "" {
				displayUser = "@" + replierSN
			}

			tsMS := extractTweetTimestampMS(replyObj)
			createSec := contract.NormalizeUnixSeconds(tsMS)
			likeCnt, ok := mapInt64(legacy, "favorite_count")
			if !ok {
				likeCnt, _ = mapInt64(mapObj(replyObj, "counts"), "favorite_count")
			}
			replyText := extractFullText(replyObj, true)

			var mediaIDs []string
			for mIdx, rm := range decodeTweetMediaSlice(replyObj, legacy) {
				mid := fmt.Sprintf("cmt_%s_%d", replyID, mIdx+1)
				meta := &douyin.CommentMediaMeta{
					CommentID: replyID,
					UserID:    replierSN,
					UserName:  displayUser,
					Content:   replyText,
				}
				isVid := rm.Type == "video" || rm.Type == "animated_gif" || len(rm.VideoInfo.Variants) > 0
				if isVid {
					variants := parseMP4Variants(rm)
					if len(variants) == 0 {
						continue
					}
					best := variants[0]
					vidCount++
					mediaIDs = append(mediaIDs, mid)
					updatedMedia = append(updatedMedia, douyin.UnifiedMediaItem{
						ID:          mid,
						Index:       len(updatedMedia),
						Kind:        "comment_video",
						Width:       best.width,
						Height:      best.height,
						PreviewURL:  strings.TrimSpace(rm.MediaURLHTTPS),
						OriginalURL: best.url,
						VideoCandidates: []douyin.StreamCandidate{
							{
								URL:        best.url,
								BackupURLs: []string{},
								Codec:      best.codec,
								Format:     "mp4",
								Quality:    best.quality,
								Width:      best.width,
								Height:     best.height,
								BitRate:    best.bitrate,
								DurationMS: rm.VideoInfo.DurationMillis,
								Original:   true,
							},
						},
						CommentMeta: meta,
					})
				} else if rawImg := strings.TrimSpace(rm.MediaURLHTTPS); rawImg != "" {
					dlURL, ext := buildImageDownloadURL(rawImg, imageFormat)
					picCount++
					mediaIDs = append(mediaIDs, mid)
					updatedMedia = append(updatedMedia, douyin.UnifiedMediaItem{
						ID:          mid,
						Index:       len(updatedMedia),
						Kind:        "comment_image",
						Width:       rm.OriginalInfo.Width,
						Height:      rm.OriginalInfo.Height,
						PreviewURL:  rawImg,
						OriginalURL: dlURL,
						ImageCandidates: []douyin.ImageCandidate{
							{URL: dlURL, CDN: "pbs.twimg.com", Format: ext, Original: imageFormat == "orig"},
							{URL: rawImg, CDN: "pbs.twimg.com", Format: ext, Original: false},
						},
						CommentMeta: meta,
					})
				}
			}

			cmt := douyin.CommentItem{
				CommentID:   replyID,
				UserID:      replierSN,
				UserName:    displayUser,
				Avatar:      extractUserAvatar(userRes),
				Content:     replyText,
				LikeCount:   likeCnt,
				CreateTime:  createSec,
				PublishTime: contract.FormatPublishTime(createSec),
				MediaIDs:    mediaIDs,
			}

			if itemIdx == 0 || rootComment == nil {
				cp := cmt
				rootComment = &cp
			} else {
				cmt.ReplyToID = rootComment.CommentID
				rootComment.SubComments = append(rootComment.SubComments, cmt)
			}
		}

		if rootComment != nil {
			comments = append(comments, *rootComment)
		}
	}

	return comments, updatedMedia, picCount, vidCount
}
