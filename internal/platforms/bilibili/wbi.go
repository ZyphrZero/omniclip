package bilibili

import (
	"context"
	"crypto/md5"
	"encoding/hex"
	"errors"
	"net/url"
	"path"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	wbiKeyCacheTTL   = 30 * time.Minute
	wbiFetchThrottle = 30 * time.Second
)

// wbiMixinKeyEncTab is Bilibili's fixed 64-byte permutation table for deriving the 32-char WBI mixin key.
var wbiMixinKeyEncTab = [64]int{
	46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
	27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
	37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
	22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
}

func deriveWBIMixinKey(imgKey, subKey string) string {
	orig := strings.TrimSpace(imgKey) + strings.TrimSpace(subKey)
	if len(orig) < 64 {
		return ""
	}
	var b strings.Builder
	b.Grow(32)
	for _, idx := range wbiMixinKeyEncTab[:32] {
		if idx >= 0 && idx < len(orig) {
			b.WriteByte(orig[idx])
		}
	}
	if b.Len() != 32 {
		return ""
	}
	return b.String()
}

func extractWBIKeyFromURL(rawURL string) string {
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return ""
	}
	u, err := url.Parse(rawURL)
	p := rawURL
	if err == nil && u != nil && u.Path != "" {
		p = u.Path
	}
	base := path.Base(p)
	if dot := strings.LastIndexByte(base, '.'); dot > 0 {
		base = base[:dot]
	}
	return strings.TrimSpace(base)
}

func filterWBIValue(val string) string {
	return strings.Map(func(r rune) rune {
		switch r {
		case '!', '\'', '(', ')', '*':
			return -1
		default:
			return r
		}
	}, val)
}

func signWBIValues(params url.Values, mixinKey string, now time.Time) (url.Values, string) {
	if mixinKey == "" {
		out := make(url.Values, len(params))
		for k, list := range params {
			if len(list) > 0 {
				out.Set(k, list[0])
			}
		}
		return out, out.Encode()
	}
	keys := make([]string, 0, len(params)+1)
	vals := make(map[string]string, len(params)+1)
	for k, list := range params {
		if k == "w_rid" || k == "wts" || len(list) == 0 {
			continue
		}
		keys = append(keys, k)
		vals[k] = filterWBIValue(list[0])
	}
	wts := strconv.FormatInt(now.Unix(), 10)
	keys = append(keys, "wts")
	vals["wts"] = wts
	sort.Strings(keys)

	var qb strings.Builder
	out := make(url.Values, len(keys)+1)
	for i, k := range keys {
		if i > 0 {
			qb.WriteByte('&')
		}
		qb.WriteString(wbiEncodeComponent(k))
		qb.WriteByte('=')
		qb.WriteString(wbiEncodeComponent(vals[k]))
		out.Set(k, vals[k])
	}
	baseQuery := qb.String()
	sum := md5.Sum([]byte(baseQuery + mixinKey))
	wrid := hex.EncodeToString(sum[:])
	out.Set("w_rid", wrid)
	return out, baseQuery + "&w_rid=" + wrid
}

// signWBIQuery appends `wts` and MD5 `w_rid` signature to params using Bilibili's WBI algorithm
// and returns the canonical sorted query string (spaces encoded as `%20`).
func signWBIQuery(params url.Values, mixinKey string, now time.Time) string {
	_, encoded := signWBIValues(params, mixinKey, now)
	return encoded
}

func wbiEncodeComponent(s string) string {
	// url.QueryEscape encodes spaces as '+' whereas Bilibili WBI hashes '%20'.
	return strings.ReplaceAll(url.QueryEscape(s), "+", "%20")
}

// SignWBI signs params with WBI `wts` and `w_rid` and returns a new signed url.Values map.
// Its signature directly satisfies internal/platforms/bilibili/assets.WBISignFunc.
func (p *Parser) SignWBI(ctx context.Context, params url.Values, cookie string) (url.Values, error) {
	if p == nil {
		return nil, errors.New("bilibili: nil parser")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	effCookie := p.ResolveCookieForURL(p.apiBaseURL+"/x/web-interface/nav", cookie)
	mixinKey := p.getWBIMixinKey(ctx, effCookie)
	if mixinKey == "" {
		return nil, errors.New("bilibili: unable to obtain WBI mixin key")
	}
	signed, _ := signWBIValues(params, mixinKey, time.Now())
	return signed, nil
}

// SignWBIQuery signs params with WBI `wts` and `w_rid` and returns the exact canonical `%20`-encoded query string.
func (p *Parser) SignWBIQuery(ctx context.Context, params url.Values, cookie string) (string, error) {
	if p == nil {
		return "", errors.New("bilibili: nil parser")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	effCookie := p.ResolveCookieForURL(p.apiBaseURL+"/x/web-interface/nav", cookie)
	mixinKey := p.getWBIMixinKey(ctx, effCookie)
	if mixinKey == "" {
		return "", errors.New("bilibili: unable to obtain WBI mixin key")
	}
	_, encoded := signWBIValues(params, mixinKey, time.Now())
	return encoded, nil
}

func (p *Parser) invalidateWBIMixinKey(failedKey string) {
	if p == nil {
		return
	}
	p.wbiMu.Lock()
	if failedKey == "" || p.wbiMixinKey == failedKey {
		p.wbiMixinKey = ""
		p.wbiExpiresAt = time.Time{}
		p.wbiLastAttempt = time.Time{}
		p.wbiFailCount = 0
		if failedKey == "" {
			p.wbiGen++
			p.wbiInFlight = nil
		}
	}
	p.wbiMu.Unlock()
}

func (p *Parser) getWBIMixinKey(ctx context.Context, cookie string) string {
	if p == nil {
		return ""
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return ""
	}

	safeCookie := p.ResolveCookieForURL(p.apiBaseURL+"/x/web-interface/nav", cookie)

	for {
		p.wbiMu.Lock()
		now := time.Now()
		if p.wbiMixinKey != "" && now.Before(p.wbiExpiresAt) {
			key := p.wbiMixinKey
			p.wbiMu.Unlock()
			return key
		}
		if p.wbiInFlight != nil {
			ch := p.wbiInFlight
			p.wbiMu.Unlock()
			select {
			case <-ch:
				continue
			case <-ctx.Done():
				return ""
			}
		}
		if p.wbiFailCount >= 2 && !p.wbiLastAttempt.IsZero() && now.Sub(p.wbiLastAttempt) < wbiFetchThrottle {
			p.wbiMu.Unlock()
			return ""
		}

		ch := make(chan struct{})
		p.wbiInFlight = ch
		p.wbiGen++
		gen := p.wbiGen
		p.wbiMu.Unlock()

		bgCtx := context.WithoutCancel(ctx)
		go func() {
			mixinKey := p.fetchWBIMixinKeyRemote(bgCtx, safeCookie)

			p.wbiMu.Lock()
			if p.wbiGen == gen {
				if mixinKey != "" {
					p.wbiMixinKey = mixinKey
					p.wbiExpiresAt = time.Now().Add(wbiKeyCacheTTL)
					p.wbiFailCount = 0
					p.wbiLastAttempt = time.Time{}
				} else {
					p.wbiFailCount++
					p.wbiLastAttempt = time.Now()
				}
				if p.wbiInFlight == ch {
					p.wbiInFlight = nil
				}
			}
			close(ch)
			p.wbiMu.Unlock()
		}()

		select {
		case <-ch:
			p.wbiMu.Lock()
			key := ""
			if p.wbiMixinKey != "" && time.Now().Before(p.wbiExpiresAt) {
				key = p.wbiMixinKey
			}
			p.wbiMu.Unlock()
			return key
		case <-ctx.Done():
			return ""
		}
	}
}

func (p *Parser) fetchWBIMixinKeyRemote(ctx context.Context, safeCookie string) string {
	navEndpoint := p.apiBaseURL + "/x/web-interface/nav"
	if key := p.fetchWBIMixinKeyOnce(ctx, navEndpoint, safeCookie); key != "" {
		return key
	}
	if safeCookie != "" {
		// Retry once anonymously so an invalid or expired caller cookie never poisons WBI discovery.
		return p.fetchWBIMixinKeyOnce(ctx, navEndpoint, "")
	}
	return ""
}

func (p *Parser) fetchWBIMixinKeyOnce(ctx context.Context, navEndpoint, cookie string) string {
	navCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	var nav struct {
		Data *struct {
			WbiImg struct {
				ImgURL string `json:"img_url"`
				SubURL string `json:"sub_url"`
			} `json:"wbi_img"`
		} `json:"data"`
	}
	_, status, err := p.biliGetJSON(navCtx, navEndpoint, cookie, &nav)
	if err != nil || status < 200 || status >= 300 || nav.Data == nil {
		return ""
	}
	imgKey := extractWBIKeyFromURL(nav.Data.WbiImg.ImgURL)
	subKey := extractWBIKeyFromURL(nav.Data.WbiImg.SubURL)
	return deriveWBIMixinKey(imgKey, subKey)
}
