package bilibili

import (
	"context"
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"net/url"
	"path"
	"sort"
	"strconv"
	"strings"
	"time"
)

const wbiKeyCacheTTL = 30 * time.Minute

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

// signWBIQuery appends `wts` and MD5 `w_rid` signature to params using Bilibili's WBI algorithm
// and returns the canonical sorted query string (spaces encoded as `%20`).
func signWBIQuery(params url.Values, mixinKey string, now time.Time) string {
	if mixinKey == "" {
		return params.Encode()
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
	keys = append(keys, "wts")
	vals["wts"] = strconv.FormatInt(now.Unix(), 10)
	sort.Strings(keys)

	var qb strings.Builder
	for i, k := range keys {
		if i > 0 {
			qb.WriteByte('&')
		}
		qb.WriteString(wbiEncodeComponent(k))
		qb.WriteByte('=')
		qb.WriteString(wbiEncodeComponent(vals[k]))
	}
	baseQuery := qb.String()
	sum := md5.Sum([]byte(baseQuery + mixinKey))
	return baseQuery + "&w_rid=" + hex.EncodeToString(sum[:])
}

func wbiEncodeComponent(s string) string {
	// url.QueryEscape encodes spaces as '+' whereas Bilibili WBI hashes '%20'.
	return strings.ReplaceAll(url.QueryEscape(s), "+", "%20")
}

func (p *Parser) getWBIMixinKey(ctx context.Context, cookie string) string {
	if p == nil {
		return ""
	}
	now := time.Now()
	p.wbiMu.Lock()
	if p.wbiMixinKey != "" && now.Before(p.wbiExpiresAt) {
		key := p.wbiMixinKey
		p.wbiMu.Unlock()
		return key
	}
	p.wbiMu.Unlock()

	navCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	navEndpoint := p.apiBaseURL + "/x/web-interface/nav"
	body, status, err := p.doBiliGet(navCtx, navEndpoint, ensureBuvidCookie(cookie))
	if err != nil || status < 200 || status >= 300 {
		return ""
	}
	var nav struct {
		Data *struct {
			WbiImg struct {
				ImgURL string `json:"img_url"`
				SubURL string `json:"sub_url"`
			} `json:"wbi_img"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &nav); err != nil || nav.Data == nil {
		return ""
	}
	imgKey := extractWBIKeyFromURL(nav.Data.WbiImg.ImgURL)
	subKey := extractWBIKeyFromURL(nav.Data.WbiImg.SubURL)
	mixinKey := deriveWBIMixinKey(imgKey, subKey)
	if mixinKey == "" {
		return ""
	}

	p.wbiMu.Lock()
	p.wbiMixinKey = mixinKey
	p.wbiExpiresAt = time.Now().Add(wbiKeyCacheTTL)
	p.wbiMu.Unlock()
	return mixinKey
}
