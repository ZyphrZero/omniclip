package bilibili

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/ZyphrZero/omniclip/internal/httpx"
	"github.com/ZyphrZero/omniclip/internal/shareurl"
)

const (
	biliTicketHMACKey      = "XgwSnGZ1p"
	biliTicketDefaultTTL   = 3 * 24 * time.Hour
	biliTicketExpiryBuffer = 5 * time.Minute
	biliTicketFailCooldown = 30 * time.Second
	biliTicketTimeout      = 4 * time.Second
)

var (
	reHasBiliTicket     = regexp.MustCompile(`(?i)(?:^|;)\s*bili_ticket=`)
	reHasCurrentFnval   = regexp.MustCompile(`(?i)(?:^|;)\s*CURRENT_FNVAL=`)
	reHasCurrentQuality = regexp.MustCompile(`(?i)(?:^|;)\s*CURRENT_QUALITY=`)
)

func computeBiliTicketHexSign(ts int64) string {
	mac := hmac.New(sha256.New, []byte(biliTicketHMACKey))
	_, _ = fmt.Fprintf(mac, "ts%d", ts)
	return hex.EncodeToString(mac.Sum(nil))
}

func (p *Parser) cachedBiliTicket() string {
	if p == nil {
		return ""
	}
	p.ticketMu.Lock()
	defer p.ticketMu.Unlock()
	if p.biliTicket != "" && time.Now().Before(p.ticketExpiresAt) {
		return p.biliTicket
	}
	return ""
}

// EnsureBiliTicket returns a valid cached `bili_ticket` anti-risk cookie or best-effort fetches
// a fresh one via `POST /bapis/bilibili.api.ticket.v1.Ticket/GenWebTicket` (3-day in-memory cache).
// Failures are strictly non-fatal and return "" without logging any secrets.
func (p *Parser) EnsureBiliTicket(ctx context.Context, cookie string) string {
	if p == nil || p.client == nil {
		return ""
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return ""
	}

	ticketBaseURL := p.apiBaseURL + "/bapis/bilibili.api.ticket.v1.Ticket/GenWebTicket"
	safeCookie := p.ResolveCookieForURL(ticketBaseURL, cookie)

	for {
		p.ticketMu.Lock()
		now := time.Now()
		if p.biliTicket != "" && now.Before(p.ticketExpiresAt) {
			tok := p.biliTicket
			p.ticketMu.Unlock()
			return tok
		}
		if p.ticketInFlight != nil {
			ch := p.ticketInFlight
			p.ticketMu.Unlock()
			select {
			case <-ch:
				continue
			case <-ctx.Done():
				return ""
			}
		}
		if p.ticketFailCount >= 2 && !p.ticketLastAttempt.IsZero() && now.Sub(p.ticketLastAttempt) < biliTicketFailCooldown {
			p.ticketMu.Unlock()
			return ""
		}
		ch := make(chan struct{})
		p.ticketInFlight = ch
		p.ticketMu.Unlock()

		bgCtx := context.WithoutCancel(ctx)
		go func() {
			ticket, ttl := p.fetchBiliTicketRemote(bgCtx, safeCookie)

			p.ticketMu.Lock()
			if ticket != "" {
				p.biliTicket = ticket
				p.ticketExpiresAt = time.Now().Add(ttl)
				p.ticketFailCount = 0
				p.ticketLastAttempt = time.Time{}
			} else {
				p.ticketFailCount++
				p.ticketLastAttempt = time.Now()
			}
			p.ticketInFlight = nil
			close(ch)
			p.ticketMu.Unlock()
		}()

		select {
		case <-ch:
			p.ticketMu.Lock()
			tok := ""
			if p.biliTicket != "" && time.Now().Before(p.ticketExpiresAt) {
				tok = p.biliTicket
			}
			p.ticketMu.Unlock()
			return tok
		case <-ctx.Done():
			return ""
		}
	}
}

func (p *Parser) fetchBiliTicketRemote(ctx context.Context, safeCookie string) (ticket string, ttl time.Duration) {
	reqCtx, cancel := context.WithTimeout(ctx, biliTicketTimeout)
	defer cancel()

	ts := time.Now().Unix()
	hexSign := computeBiliTicketHexSign(ts)
	csrf := extractCookieValue(safeCookie, "bili_jct")

	q := url.Values{}
	q.Set("key_id", "ec02")
	q.Set("hexsign", hexSign)
	q.Set("context[ts]", strconv.FormatInt(ts, 10))
	q.Set("csrf", csrf)
	endpoint := p.apiBaseURL + "/bapis/bilibili.api.ticket.v1.Ticket/GenWebTicket?" + q.Encode()

	headers := map[string]string{
		"User-Agent": httpx.DesktopUA,
		"Accept":     "application/json, text/plain, */*",
		"Referer":    "https://www.bilibili.com/",
		"Origin":     "https://www.bilibili.com",
	}
	if safeCookie != "" && shareurl.AllowsCredentials("bilibili", endpoint) {
		headers["Cookie"] = safeCookie
	}

	body, status, _, err := p.client.PostBytes(reqCtx, endpoint, "application/x-www-form-urlencoded", nil, headers, 256<<10)
	if err != nil {
		return "", 0
	}
	if status < 200 || status >= 300 {
		return "", 0
	}

	var resp struct {
		Code int `json:"code"`
		Data *struct {
			Ticket    string `json:"ticket"`
			CreatedAt int64  `json:"created_at"`
			TTL       int64  `json:"ttl"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &resp); err != nil || resp.Code != 0 || resp.Data == nil {
		return "", 0
	}
	tok := sanitizeSingleLineToken(resp.Data.Ticket)
	if tok == "" || isBiliCookieTombstone(tok) || !isValidBiliCookieToken("bili_ticket", tok) {
		return "", 0
	}

	effTTL := biliTicketDefaultTTL
	if resp.Data.TTL > 0 {
		d := time.Duration(resp.Data.TTL) * time.Second
		if d > biliTicketExpiryBuffer {
			effTTL = d - biliTicketExpiryBuffer
		} else {
			effTTL = d
		}
	}
	return tok, effTTL
}

func extractCookieValue(cookieHeader, targetName string) string {
	for _, part := range strings.Split(cookieHeader, ";") {
		part = strings.TrimSpace(part)
		eq := strings.IndexByte(part, '=')
		if eq <= 0 {
			continue
		}
		if strings.EqualFold(strings.TrimSpace(part[:eq]), targetName) {
			val := strings.TrimSpace(part[eq+1:])
			if isValidBiliCookieToken(targetName, val) {
				return val
			}
		}
	}
	return ""
}

func appendBiliTicketCookie(cookie, ticket string) string {
	ticket = strings.TrimSpace(ticket)
	if ticket == "" || !isValidBiliCookieToken("bili_ticket", ticket) || reHasBiliTicket.MatchString(cookie) {
		return cookie
	}
	cookie = strings.Trim(cookie, " ;\t\r\n")
	if cookie == "" {
		return "bili_ticket=" + ticket
	}
	return cookie + "; bili_ticket=" + ticket
}

func appendPlayURLPreferenceCookies(cookie string) string {
	cookie = strings.Trim(cookie, " ;\t\r\n")
	var extra []string
	if !reHasCurrentFnval.MatchString(cookie) {
		extra = append(extra, "CURRENT_FNVAL=4048")
	}
	if !reHasCurrentQuality.MatchString(cookie) {
		extra = append(extra, "CURRENT_QUALITY=0")
	}
	if len(extra) == 0 {
		return cookie
	}
	if cookie == "" {
		return strings.Join(extra, "; ")
	}
	return cookie + "; " + strings.Join(extra, "; ")
}
