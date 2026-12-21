package bilibili

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ZyphrZero/omniclip/internal/httpx"
)

const (
	// DefaultHostFailureThreshold is the consecutive failure count that demotes a CDN host.
	DefaultHostFailureThreshold = 2
	// DefaultHostCooldown is the demotion window before a demoted CDN host is retried at normal priority.
	DefaultHostCooldown = 180 * time.Second

	defaultProbeTimeout   = 5 * time.Second
	minValidMediaSizeByte = 1025 // reject tiny error/placeholder responses (<= 1024 bytes)
	maxProbeDrainBytes    = 4096
)

// OfficialMirrorHosts lists official Bilibili UPOS mirror hosts used for Layer 2 fallback rewriting.
// Akamai hosts are intentionally excluded because rewriting foreign signatures to Akamai returns 403.
var OfficialMirrorHosts = []string{
	"upos-sz-mirrorcos.bilivideo.com",
	"upos-sz-mirrorcosb.bilivideo.com",
	"upos-sz-mirrorcoso1.bilivideo.com",
	"upos-sz-mirrorhw.bilivideo.com",
	"upos-sz-mirrorhwb.bilivideo.com",
	"upos-sz-mirrorhwo1.bilivideo.com",
	"upos-sz-mirrorali.bilivideo.com",
	"upos-sz-mirroralib.bilivideo.com",
	"upos-sz-mirroralio1.bilivideo.com",
	"upos-sz-mirroraliov.bilivideo.com",
	"upos-sz-mirrorcosov.bilivideo.com",
}

// CDNOptions controls two-layer Bilibili CDN candidate construction.
type CDNOptions struct {
	// EnableMirrorFallback enables Layer 2 official UPOS host-rewritten fallback candidates (default true).
	EnableMirrorFallback bool
	// PreferMirror places Layer 2 official UPOS mirrors before Layer 1 native URLs (default false).
	PreferMirror bool
	// MirrorHosts optionally overrides OfficialMirrorHosts.
	MirrorHosts []string
}

// DefaultCDNOptions returns the recommended Bilibili CDN candidate options.
func DefaultCDNOptions() CDNOptions {
	return CDNOptions{
		EnableMirrorFallback: true,
		PreferMirror:         false,
	}
}

// CDNCandidate represents a single stream download URL candidate in Layer 1 (native) or Layer 2 (rewritten mirror).
type CDNCandidate struct {
	URL        string `json:"url"`
	Host       string `json:"host"`
	IsOriginal bool   `json:"is_original"`
}

// ProbeResult captures validated stream metadata from a Range 0-0 GET probe.
type ProbeResult struct {
	URL           string
	Host          string
	IsOriginal    bool
	ContentLength int64
	ETag          string
	ContentType   string
	AcceptRanges  bool
}

// IsBlockedCDNHost reports whether host matches the hostname-only PCDN/MCDN blacklist.
func IsBlockedCDNHost(host string) bool {
	h := strings.ToLower(strings.Trim(strings.TrimSpace(host), "."))
	if h == "" {
		return true
	}
	if strings.Contains(h, "mcdn") || strings.Contains(h, "pcdn") {
		return true
	}
	if h == "upos-sz-mirror14b.bilivideo.com" {
		return true
	}
	for _, suffix := range []string{
		"szbdyd.com",
		"mountaintoys.cn",
		"nexusedgeio.com",
		"ahdohpiechei.com",
	} {
		if h == suffix || strings.HasSuffix(h, "."+suffix) {
			return true
		}
	}
	return false
}

// HasAllowedStandardPort reports whether u uses standard HTTP(S) ports (80 for http, 443 for https),
// matching internal/ssrf.DefaultGuard's strict scheme-port boundary.
func HasAllowedStandardPort(u *url.URL) bool {
	if u == nil {
		return false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return false
	}
	pStr := u.Port()
	if pStr == "" {
		return true
	}
	if scheme == "http" {
		return pStr == "80"
	}
	return pStr == "443"
}

// IsBlockedCDNURL reports whether rawURL should be filtered out due to invalid scheme,
// non-80/443 port (e.g. PCDN :4480), or hostname-only PCDN/MCDN blacklist rules.
func IsBlockedCDNURL(rawURL string) bool {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u == nil || u.Hostname() == "" {
		return true
	}
	if !HasAllowedStandardPort(u) {
		return true
	}
	return IsBlockedCDNHost(u.Hostname())
}

// FilterStreamURLs normalizes, deduplicates, and filters out PCDN/MCDN hosts and non-80/443 ports.
// If every input URL is filtered out, it falls back first to port-valid unfiltered URLs and finally
// to all normalized URLs so callers never lose a playable stream unnecessarily.
func FilterStreamURLs(rawURLs []string) []string {
	if len(rawURLs) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(rawURLs))
	allNorm := make([]string, 0, len(rawURLs))
	portValid := make([]string, 0, len(rawURLs))
	clean := make([]string, 0, len(rawURLs))

	for _, raw := range rawURLs {
		norm := toHTTPS(raw)
		if norm == "" {
			continue
		}
		if _, dup := seen[norm]; dup {
			continue
		}
		u, err := url.Parse(norm)
		if err != nil || u == nil || u.Hostname() == "" {
			continue
		}
		scheme := strings.ToLower(u.Scheme)
		if scheme != "http" && scheme != "https" {
			continue
		}
		seen[norm] = struct{}{}
		allNorm = append(allNorm, norm)
		if HasAllowedStandardPort(u) {
			portValid = append(portValid, norm)
			if !IsBlockedCDNHost(u.Hostname()) {
				clean = append(clean, norm)
			}
		}
	}

	if len(clean) > 0 {
		return clean
	}
	if len(portValid) > 0 {
		return portValid
	}
	return allNorm
}

type hostHealthKey struct {
	host       string
	isOriginal bool
}

type hostHealthEntry struct {
	consecutiveFailures int
	demotedUntil        time.Time
}

// HostHealth implements a thread-safe circuit breaker that demotes failing CDN hosts to the end
// of their respective layer (native vs mirror) for a cooldown window without permanently dropping them.
type HostHealth struct {
	mu               sync.Mutex
	failureThreshold int
	cooldown         time.Duration
	now              func() time.Time
	entries          map[hostHealthKey]*hostHealthEntry
}

// NewHostHealth creates a HostHealth circuit breaker with default threshold (2) and cooldown (180s).
func NewHostHealth() *HostHealth {
	return NewHostHealthWithConfig(DefaultHostFailureThreshold, DefaultHostCooldown, nil)
}

// NewHostHealthWithConfig constructs a HostHealth with custom threshold, cooldown, and optional clock.
func NewHostHealthWithConfig(failureThreshold int, cooldown time.Duration, nowFn func() time.Time) *HostHealth {
	if failureThreshold <= 0 {
		failureThreshold = DefaultHostFailureThreshold
	}
	if cooldown <= 0 {
		cooldown = DefaultHostCooldown
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	return &HostHealth{
		failureThreshold: failureThreshold,
		cooldown:         cooldown,
		now:              nowFn,
		entries:          make(map[hostHealthKey]*hostHealthEntry),
	}
}

// RecordFailure records a failed probe/fetch for (host, isOriginal) and demotes it upon reaching threshold.
func (h *HostHealth) RecordFailure(host string, isOriginal bool) {
	if h == nil {
		return
	}
	key := hostHealthKey{host: strings.ToLower(strings.TrimSpace(host)), isOriginal: isOriginal}
	if key.host == "" {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()

	now := h.now()
	entry, ok := h.entries[key]
	if !ok {
		entry = &hostHealthEntry{}
		h.entries[key] = entry
	}
	if !entry.demotedUntil.IsZero() && !now.Before(entry.demotedUntil) {
		// Previous cooldown already expired; start counting fresh failures.
		entry.consecutiveFailures = 0
		entry.demotedUntil = time.Time{}
	}
	entry.consecutiveFailures++
	if entry.consecutiveFailures >= h.failureThreshold {
		entry.demotedUntil = now.Add(h.cooldown)
	}
}

// RecordSuccess resets consecutive failures and clears any active demotion for (host, isOriginal).
func (h *HostHealth) RecordSuccess(host string, isOriginal bool) {
	if h == nil {
		return
	}
	key := hostHealthKey{host: strings.ToLower(strings.TrimSpace(host)), isOriginal: isOriginal}
	if key.host == "" {
		return
	}
	h.mu.Lock()
	delete(h.entries, key)
	h.mu.Unlock()
}

// IsDemoted reports whether (host, isOriginal) is currently in its cooldown demotion window.
func (h *HostHealth) IsDemoted(host string, isOriginal bool) bool {
	if h == nil {
		return false
	}
	key := hostHealthKey{host: strings.ToLower(strings.TrimSpace(host)), isOriginal: isOriginal}
	if key.host == "" {
		return false
	}
	h.mu.Lock()
	defer h.mu.Unlock()

	entry, ok := h.entries[key]
	if !ok || entry.demotedUntil.IsZero() {
		return false
	}
	if !h.now().Before(entry.demotedUntil) {
		delete(h.entries, key)
		return false
	}
	return true
}

// SortLayer stably moves currently demoted candidates to the end of the slice while preserving order within each group.
func (h *HostHealth) SortLayer(candidates []CDNCandidate) []CDNCandidate {
	if len(candidates) <= 1 {
		out := make([]CDNCandidate, len(candidates))
		copy(out, candidates)
		return out
	}
	if h == nil {
		out := make([]CDNCandidate, len(candidates))
		copy(out, candidates)
		return out
	}
	healthy := make([]CDNCandidate, 0, len(candidates))
	demoted := make([]CDNCandidate, 0, len(candidates))
	for _, c := range candidates {
		if h.IsDemoted(c.Host, c.IsOriginal) {
			demoted = append(demoted, c)
		} else {
			healthy = append(healthy, c)
		}
	}
	return append(healthy, demoted...)
}

// BuildCDNCandidates builds two-layer Bilibili stream candidates:
//   - Layer 1: filtered native URLs (baseUrl + backupUrl, keeping native Akamai URLs).
//   - Layer 2: host-rewritten official upos-sz-mirror*.bilivideo.com mirrors (skipping /mallxcodeboss/
//     and never rewriting to Akamai).
//
// Each layer is independently ordered by health (demoted hosts move to the end of their own layer).
func BuildCDNCandidates(rawURLs []string, opts CDNOptions, health *HostHealth) []CDNCandidate {
	filtered := FilterStreamURLs(rawURLs)
	if len(filtered) == 0 {
		return nil
	}

	layer1 := make([]CDNCandidate, 0, len(filtered))
	nativeHosts := make(map[string]struct{}, len(filtered))
	var rewriteTemplate *url.URL

	for _, raw := range filtered {
		u, err := url.Parse(raw)
		if err != nil || u == nil || u.Hostname() == "" {
			continue
		}
		host := strings.ToLower(u.Hostname())
		layer1 = append(layer1, CDNCandidate{
			URL:        raw,
			Host:       host,
			IsOriginal: true,
		})
		nativeHosts[host] = struct{}{}

		// Choose the first eligible template for Layer 2 mirror rewriting:
		// skip /mallxcodeboss/ and prefer non-Akamai native Bilibili URLs.
		if !strings.Contains(strings.ToLower(u.Path), "/mallxcodeboss/") {
			if rewriteTemplate == nil {
				rewriteTemplate = u
			} else if isAkamaiHost(rewriteTemplate.Hostname()) && !isAkamaiHost(host) {
				rewriteTemplate = u
			}
		}
	}

	var layer2 []CDNCandidate
	if opts.EnableMirrorFallback && rewriteTemplate != nil && !isAkamaiHost(rewriteTemplate.Hostname()) {
		mirrors := opts.MirrorHosts
		if len(mirrors) == 0 {
			mirrors = OfficialMirrorHosts
		}
		seenMirror := make(map[string]struct{}, len(mirrors))
		for _, mHost := range mirrors {
			mh := strings.ToLower(strings.TrimSpace(mHost))
			if mh == "" || isAkamaiHost(mh) || IsBlockedCDNHost(mh) {
				continue
			}
			if _, existsNative := nativeHosts[mh]; existsNative {
				continue
			}
			if _, dup := seenMirror[mh]; dup {
				continue
			}
			seenMirror[mh] = struct{}{}

			rewritten := *rewriteTemplate
			rewritten.Scheme = "https"
			rewritten.Host = mh
			layer2 = append(layer2, CDNCandidate{
				URL:        rewritten.String(),
				Host:       mh,
				IsOriginal: false,
			})
		}
	}

	sorted1 := health.SortLayer(layer1)
	sorted2 := health.SortLayer(layer2)

	out := make([]CDNCandidate, 0, len(sorted1)+len(sorted2))
	if opts.PreferMirror {
		out = append(out, sorted2...)
		out = append(out, sorted1...)
	} else {
		out = append(out, sorted1...)
		out = append(out, sorted2...)
	}
	return out
}

func isAkamaiHost(host string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	return strings.Contains(h, "akamai")
}

// ProbeStreamURL probes ordered CDN candidates using cookie-free GET requests with
// `Range: bytes=0-0` and `Accept-Encoding: identity` (never HEAD). It rejects text/JSON/XML
// responses and tiny invalid payloads (<= 1024 bytes), updates HostHealth per attempt, and
// returns the first valid ProbeResult with total ContentLength and normalized ETag.
func ProbeStreamURL(
	ctx context.Context,
	client *httpx.Client,
	candidates []CDNCandidate,
	health *HostHealth,
	referer string,
) (*ProbeResult, error) {
	if len(candidates) == 0 {
		return nil, errors.New("bilibili: no CDN candidates to probe")
	}
	if client == nil {
		client = httpx.NewDefaultClient()
	}
	if ctx == nil {
		ctx = context.Background()
	}
	ref := strings.TrimSpace(referer)
	if ref == "" {
		ref = "https://www.bilibili.com/"
	}

	var lastErr error
	for _, cand := range candidates {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		res, err := probeSingleCandidate(ctx, client, cand, ref)
		if err == nil && res != nil {
			health.RecordSuccess(cand.Host, cand.IsOriginal)
			return res, nil
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		health.RecordFailure(cand.Host, cand.IsOriginal)
		lastErr = err
	}
	if lastErr == nil {
		lastErr = errors.New("bilibili: all CDN probe candidates failed")
	}
	return nil, lastErr
}

func probeSingleCandidate(ctx context.Context, client *httpx.Client, cand CDNCandidate, referer string) (*ProbeResult, error) {
	probeCtx, cancel := context.WithTimeout(ctx, defaultProbeTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, cand.URL, nil)
	if err != nil {
		return nil, err
	}
	// Strictly cookie-free Range 0-0 GET with identity encoding.
	req.Header.Set("User-Agent", httpx.DesktopUA)
	req.Header.Set("Referer", referer)
	req.Header.Set("Range", "bytes=0-0")
	req.Header.Set("Accept-Encoding", "identity")
	req.Header.Set("Accept", "*/*")

	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxProbeDrainBytes))
		_ = resp.Body.Close()
	}()

	if resp.StatusCode != http.StatusPartialContent && resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("probe %s returned HTTP %d", cand.Host, resp.StatusCode)
	}

	ct := strings.TrimSpace(resp.Header.Get("Content-Type"))
	if isInvalidProbeContentType(ct) {
		return nil, fmt.Errorf("probe %s returned non-media Content-Type %q", cand.Host, ct)
	}

	totalSize, acceptRanges := parseProbeTotalLength(resp)
	if totalSize < minValidMediaSizeByte {
		return nil, fmt.Errorf("probe %s returned invalid/tiny size %d", cand.Host, totalSize)
	}

	return &ProbeResult{
		URL:           cand.URL,
		Host:          cand.Host,
		IsOriginal:    cand.IsOriginal,
		ContentLength: totalSize,
		ETag:          normalizeETag(resp.Header.Get("ETag")),
		ContentType:   ct,
		AcceptRanges:  acceptRanges,
	}, nil
}

func isInvalidProbeContentType(ct string) bool {
	if ct == "" {
		return false
	}
	base := ct
	if semi := strings.IndexByte(base, ';'); semi >= 0 {
		base = base[:semi]
	}
	base = strings.ToLower(strings.TrimSpace(base))
	if strings.HasPrefix(base, "text/") {
		return true
	}
	if strings.Contains(base, "json") || strings.Contains(base, "xml") {
		return true
	}
	return false
}

func parseProbeTotalLength(resp *http.Response) (total int64, acceptRanges bool) {
	if resp == nil {
		return 0, false
	}
	if cr := strings.TrimSpace(resp.Header.Get("Content-Range")); cr != "" {
		if parsedTotal, ok := parseContentRangeTotal(cr); ok {
			return parsedTotal, true
		}
	}
	if resp.StatusCode == http.StatusPartialContent {
		acceptRanges = true
	} else if strings.EqualFold(strings.TrimSpace(resp.Header.Get("Accept-Ranges")), "bytes") {
		acceptRanges = true
	}
	if clStr := strings.TrimSpace(resp.Header.Get("Content-Length")); clStr != "" {
		if n, err := strconv.ParseInt(clStr, 10, 64); err == nil && n > 0 {
			return n, acceptRanges
		}
	}
	if resp.ContentLength > 0 {
		return resp.ContentLength, acceptRanges
	}
	return 0, acceptRanges
}

// parseContentRangeTotal extracts `<total>` from `bytes 0-0/<total>`.
func parseContentRangeTotal(headerVal string) (int64, bool) {
	slash := strings.LastIndexByte(headerVal, '/')
	if slash < 0 || slash+1 >= len(headerVal) {
		return 0, false
	}
	totalStr := strings.TrimSpace(headerVal[slash+1:])
	if totalStr == "" || totalStr == "*" {
		return 0, false
	}
	n, err := strconv.ParseInt(totalStr, 10, 64)
	if err != nil || n <= 0 {
		return 0, false
	}
	return n, true
}

func normalizeETag(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "W/")
	s = strings.TrimPrefix(s, "w/")
	s = strings.Trim(s, `"`)
	return strings.TrimSpace(s)
}
