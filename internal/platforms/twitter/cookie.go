// Package twitter implements the X (Twitter) single-tweet, comment thread, user profile,
// user media/retweet/highlights/likes timeline, and hashtag/advanced search parser.
package twitter

import (
	"net/url"
	"os"
	"regexp"
	"strings"

	"github.com/ZyphrZero/omniclip/internal/registry"
	"github.com/ZyphrZero/omniclip/internal/shareurl"
)

var validCookieNameRe = regexp.MustCompile(`^[A-Za-z0-9_.-]+$`)

// AuthCredentials holds sanitized X / Twitter authentication cookies and CSRF token.
type AuthCredentials struct {
	CookieHeader    string
	AuthToken       string
	CT0             string
	TwidUserID      string
	HasAuth         bool
	ExplicitInvalid bool
}

// ResolveAuth resolves X / Twitter credentials from the request (`X-Platform-Cookie` / `cookie`)
// or environment variables (`TWITTER_COOKIE` / `X_COOKIE`).
// Supports both standard HTTP Cookie strings (`auth_token=...; ct0=...;`) and Netscape `cookies.txt` content.
func ResolveAuth(req *registry.ParseRequest) AuthCredentials {
	var explicitRaw string
	if req != nil {
		if c := strings.TrimSpace(req.Cookie); c != "" {
			explicitRaw = c
		} else if c := strings.TrimSpace(req.Param("cookie", "")); c != "" {
			explicitRaw = c
		}
	}

	if explicitRaw != "" && !isPlaceholderCookie(explicitRaw) {
		hdr, authTok, ct0, ok := ParseTwitterCookie(explicitRaw)
		if ok {
			return AuthCredentials{
				CookieHeader: hdr,
				AuthToken:    authTok,
				CT0:          ct0,
				TwidUserID:   extractTwidUserIDFromCookieHeader(hdr),
				HasAuth:      true,
			}
		}
		return AuthCredentials{ExplicitInvalid: true}
	}

	for _, envKey := range []string{"TWITTER_COOKIE", "X_COOKIE"} {
		rawEnv := strings.TrimSpace(os.Getenv(envKey))
		if rawEnv == "" || isPlaceholderCookie(rawEnv) {
			continue
		}
		if hdr, authTok, ct0, ok := ParseTwitterCookie(rawEnv); ok {
			return AuthCredentials{
				CookieHeader: hdr,
				AuthToken:    authTok,
				CT0:          ct0,
				TwidUserID:   extractTwidUserIDFromCookieHeader(hdr),
				HasAuth:      true,
			}
		}
	}

	return AuthCredentials{}
}

// CookieForURL returns the sanitized Cookie header strictly when targetURL is authorized
// for the "twitter" platform by shareurl.AllowsCredentials.
func (a AuthCredentials) CookieForURL(targetURL string) string {
	if !a.HasAuth || a.CookieHeader == "" {
		return ""
	}
	if !shareurl.AllowsCredentials("twitter", targetURL) {
		return ""
	}
	return a.CookieHeader
}

func isPlaceholderCookie(val string) bool {
	trimmed := strings.TrimSpace(val)
	if trimmed == "" {
		return true
	}
	return strings.Contains(strings.ToLower(trimmed), "xxxxxxxxxxx")
}

// ParseTwitterCookie parses either a Netscape HTTP Cookie File (`cookies.txt`) payload
// or a standard HTTP `Cookie` header string, returning a normalized `Cookie` header,
// `auth_token`, `ct0`, and whether both required fields are present.
func ParseTwitterCookie(raw string) (cookieHeader, authToken, ct0 string, ok bool) {
	trimmed := strings.TrimSpace(strings.TrimPrefix(raw, "\ufeff"))
	if trimmed == "" || isPlaceholderCookie(trimmed) {
		return "", "", "", false
	}

	if looksLikeNetscapeCookieText(trimmed) {
		return parseNetscapeCookieText(trimmed)
	}
	return parseStandardCookieString(trimmed)
}

func looksLikeNetscapeCookieText(s string) bool {
	if strings.Contains(s, "# Netscape HTTP Cookie File") || strings.Contains(s, "# HTTP Cookie File") {
		return true
	}
	for _, rawLine := range strings.Split(s, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "#HttpOnly_") {
			line = strings.TrimPrefix(line, "#HttpOnly_")
		} else if strings.HasPrefix(line, "#") {
			continue
		}
		if strings.Count(line, "\t") >= 6 {
			return true
		}
	}
	return false
}

func parseNetscapeCookieText(content string) (cookieHeader, authToken, ct0 string, ok bool) {
	type pair struct {
		name  string
		value string
	}
	var (
		xOrder       []string
		xMap         = make(map[string]string)
		twitterOrder []string
		twitterMap   = make(map[string]string)
	)

	for _, rawLine := range strings.Split(content, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "#HttpOnly_") {
			line = strings.TrimPrefix(line, "#HttpOnly_")
		} else if strings.HasPrefix(line, "#") {
			continue
		}

		parts := strings.Split(line, "\t")
		if len(parts) < 7 {
			continue
		}
		domain := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(parts[0]), "."))
		name := sanitizeHeaderToken(strings.TrimSpace(parts[5]))
		val := sanitizeCookieVal(strings.TrimSpace(parts[6]))
		if name == "" || val == "" || !validCookieNameRe.MatchString(name) {
			continue
		}

		if domain == "x.com" || strings.HasSuffix(domain, ".x.com") {
			if _, exists := xMap[name]; !exists {
				xOrder = append(xOrder, name)
			}
			xMap[name] = val
		} else if domain == "twitter.com" || strings.HasSuffix(domain, ".twitter.com") {
			if _, exists := twitterMap[name]; !exists {
				twitterOrder = append(twitterOrder, name)
			}
			twitterMap[name] = val
		}
	}

	merged := make(map[string]string, len(xMap)+len(twitterMap))
	var order []string
	for _, k := range xOrder {
		merged[k] = xMap[k]
		order = append(order, k)
	}
	for _, k := range twitterOrder {
		if _, exists := merged[k]; !exists {
			merged[k] = twitterMap[k]
			order = append(order, k)
		}
	}

	authToken = merged["auth_token"]
	ct0 = merged["ct0"]
	if authToken == "" || ct0 == "" {
		return "", "", "", false
	}

	segments := make([]string, 0, len(order))
	// Keep auth_token and ct0 first for deterministic formatting, followed by auxiliary x.com cookies.
	segments = append(segments, "auth_token="+authToken, "ct0="+ct0)
	for _, k := range order {
		if k == "auth_token" || k == "ct0" {
			continue
		}
		segments = append(segments, k+"="+merged[k])
	}
	return strings.Join(segments, "; "), authToken, ct0, true
}

func parseStandardCookieString(raw string) (cookieHeader, authToken, ct0 string, ok bool) {
	s := strings.TrimSpace(raw)
	if len(s) >= 7 && strings.EqualFold(s[:7], "cookie:") {
		s = strings.TrimSpace(s[7:])
	}
	if len(s) >= 2 && ((s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'')) {
		s = strings.TrimSpace(s[1 : len(s)-1])
	}

	lines := strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n")
	cleanedLines := make([]string, 0, len(lines))
	for _, line := range lines {
		c := sanitizeCookieVal(strings.TrimSpace(line))
		if c != "" {
			cleanedLines = append(cleanedLines, c)
		}
	}
	joined := strings.Join(cleanedLines, "; ")

	var order []string
	values := make(map[string]string)
	for _, seg := range strings.Split(joined, ";") {
		seg = strings.TrimSpace(seg)
		if seg == "" {
			continue
		}
		eq := strings.IndexByte(seg, '=')
		if eq <= 0 {
			continue
		}
		name := sanitizeHeaderToken(strings.TrimSpace(seg[:eq]))
		val := sanitizeCookieVal(strings.TrimSpace(seg[eq+1:]))
		if name == "" || val == "" || !validCookieNameRe.MatchString(name) {
			continue
		}
		if _, exists := values[name]; !exists {
			order = append(order, name)
		}
		values[name] = val
	}

	authToken = values["auth_token"]
	ct0 = values["ct0"]
	if authToken == "" || ct0 == "" {
		return "", "", "", false
	}

	segments := make([]string, 0, len(order))
	segments = append(segments, "auth_token="+authToken, "ct0="+ct0)
	for _, k := range order {
		if k == "auth_token" || k == "ct0" {
			continue
		}
		segments = append(segments, k+"="+values[k])
	}
	return strings.Join(segments, "; "), authToken, ct0, true
}

func sanitizeHeaderToken(s string) string {
	return strings.Map(func(r rune) rune {
		if r <= 0x20 || r == 0x7f || r == ';' || r == '=' {
			return -1
		}
		return r
	}, s)
}

func sanitizeCookieVal(s string) string {
	return strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, s)
}

func extractTwidUserIDFromCookieHeader(cookieHeader string) string {
	for _, seg := range strings.Split(cookieHeader, ";") {
		seg = strings.TrimSpace(seg)
		if !strings.HasPrefix(strings.ToLower(seg), "twid=") {
			continue
		}
		rawVal := strings.Trim(strings.TrimSpace(seg[5:]), `"'`)
		if decoded, err := url.QueryUnescape(rawVal); err == nil && decoded != "" {
			rawVal = strings.Trim(decoded, `"'`)
		}
		rawVal = strings.TrimPrefix(rawVal, "u=")
		if isTweetDigits(rawVal) {
			return rawVal
		}
	}
	return ""
}
