package httpx

import (
	"crypto/tls"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/ZyphrZero/omniclip/internal/ssrf"
)

// IsTwitterOutboundHost reports whether host belongs strictly to official X (Twitter)
// API, web, short-link, or media CDN domains eligible for scoped outbound proxy routing.
func IsTwitterOutboundHost(host string) bool {
	h := strings.ToLower(strings.Trim(strings.TrimSpace(host), "."))
	if h == "" {
		return false
	}
	return h == "x.com" || strings.HasSuffix(h, ".x.com") ||
		h == "twitter.com" || strings.HasSuffix(h, ".twitter.com") ||
		h == "t.co" ||
		h == "twimg.com" || strings.HasSuffix(h, ".twimg.com")
}

// ResolveOutboundProxyFunc parses an outbound proxy specification:
//   - "", "direct", "none", "off", "false": disabled (returns nil, direct connection only)
//   - "system", "env", "auto": dynamically reads HTTPS_PROXY / HTTP_PROXY / ALL_PROXY per request
//   - explicit URL ("http://127.0.0.1:7890", "socks5://127.0.0.1:10808", or "127.0.0.1:7890"): fixed proxy
func ResolveOutboundProxyFunc(spec string) (func(*http.Request) (*url.URL, error), error) {
	trimmed := strings.TrimSpace(spec)
	switch strings.ToLower(trimmed) {
	case "", "direct", "none", "off", "false":
		return nil, nil
	case "system", "env", "auto":
		return dynamicEnvProxyFunc, nil
	default:
		u, err := parseOutboundProxyURL(trimmed)
		if err != nil {
			return nil, err
		}
		return http.ProxyURL(u), nil
	}
}

func dynamicEnvProxyFunc(req *http.Request) (*url.URL, error) {
	if req == nil || req.URL == nil {
		return nil, nil
	}
	var keys []string
	if strings.EqualFold(req.URL.Scheme, "https") {
		keys = []string{"HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"}
	} else {
		keys = []string{"HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"}
	}
	for _, k := range keys {
		if raw := strings.TrimSpace(os.Getenv(k)); raw != "" {
			return parseOutboundProxyURL(raw)
		}
	}
	return nil, nil
}

func parseOutboundProxyURL(raw string) (*url.URL, error) {
	candidate := strings.TrimSpace(raw)
	if candidate == "" {
		return nil, nil
	}
	if !strings.Contains(candidate, "://") {
		candidate = "http://" + candidate
	}
	u, err := url.Parse(candidate)
	if err != nil || u == nil || u.Hostname() == "" {
		return nil, fmt.Errorf("httpx: invalid outbound proxy URL")
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https", "socks5", "socks5h":
		return u, nil
	default:
		return nil, fmt.Errorf("httpx: unsupported outbound proxy scheme %q", u.Scheme)
	}
}

type hostScopedProxyRoundTripper struct {
	guard     *ssrf.Guard
	allowHost func(host string) bool
	proxyFn   func(*http.Request) (*url.URL, error)
	directTr  *http.Transport
	proxiedTr *http.Transport
}

func (rt *hostScopedProxyRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if req == nil || req.URL == nil {
		return nil, ssrf.ErrInvalidURL
	}
	if rt.guard != nil {
		if err := validateURLWithGuard(rt.guard, req.URL); err != nil {
			return nil, err
		}
	}
	if rt.proxyFn != nil && rt.allowHost != nil && rt.allowHost(req.URL.Hostname()) {
		pURL, err := rt.proxyFn(req)
		if err != nil {
			return nil, err
		}
		if pURL != nil {
			return rt.proxiedTr.RoundTrip(req)
		}
	}
	return rt.directTr.RoundTrip(req)
}

func (rt *hostScopedProxyRoundTripper) CloseIdleConnections() {
	if rt.directTr != nil {
		rt.directTr.CloseIdleConnections()
	}
	if rt.proxiedTr != nil {
		rt.proxiedTr.CloseIdleConnections()
	}
}

// NewHostScopedProxyTransport constructs an http.RoundTripper that enforces guard.ValidateURL on every
// request and routes ONLY hosts approved by allowHost through proxySpec when a proxy is active.
// All non-approved hosts (or requests when no proxy is configured) strictly use Proxy=nil + guard.DialContext.
func NewHostScopedProxyTransport(
	guard *ssrf.Guard,
	proxySpec string,
	allowHost func(host string) bool,
	responseHeaderTimeout time.Duration,
	disableCompression bool,
) http.RoundTripper {
	if guard == nil {
		guard = ssrf.DefaultGuard()
	}
	if responseHeaderTimeout <= 0 {
		responseHeaderTimeout = 15 * time.Second
	}

	directTr := &http.Transport{
		Proxy:                  nil,
		DialContext:            guard.DialContext,
		ForceAttemptHTTP2:      true,
		MaxIdleConns:           200,
		MaxIdleConnsPerHost:    32,
		IdleConnTimeout:        90 * time.Second,
		TLSHandshakeTimeout:    10 * time.Second,
		ResponseHeaderTimeout:  responseHeaderTimeout,
		ExpectContinueTimeout:  1 * time.Second,
		MaxResponseHeaderBytes: 32 << 10,
		DisableCompression:     disableCompression,
		TLSClientConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
		},
	}

	proxyFn, err := ResolveOutboundProxyFunc(proxySpec)
	if err != nil || proxyFn == nil || allowHost == nil {
		return directTr
	}

	dialer := &net.Dialer{
		Timeout:   10 * time.Second,
		KeepAlive: 30 * time.Second,
	}
	proxiedTr := &http.Transport{
		Proxy:                  proxyFn,
		DialContext:            dialer.DialContext,
		ForceAttemptHTTP2:      true,
		MaxIdleConns:           100,
		MaxIdleConnsPerHost:    32,
		IdleConnTimeout:        90 * time.Second,
		TLSHandshakeTimeout:    10 * time.Second,
		ResponseHeaderTimeout:  responseHeaderTimeout,
		ExpectContinueTimeout:  1 * time.Second,
		MaxResponseHeaderBytes: 32 << 10,
		DisableCompression:     disableCompression,
		TLSClientConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
		},
	}

	return &hostScopedProxyRoundTripper{
		guard:     guard,
		allowHost: allowHost,
		proxyFn:   proxyFn,
		directTr:  directTr,
		proxiedTr: proxiedTr,
	}
}

// NewHostScopedProxyClient constructs an SSRF-guarded Client that routes only allowHost domains
// through proxySpec while keeping all other domains on strict IP-pinned direct dialing.
func NewHostScopedProxyClient(proxySpec string, allowHost func(host string) bool) *Client {
	guard := ssrf.DefaultGuard()
	rt := NewHostScopedProxyTransport(guard, proxySpec, allowHost, 15*time.Second, false)
	return NewClient(Options{
		Guard:     guard,
		Transport: rt,
	})
}
