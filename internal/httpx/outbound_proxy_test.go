package httpx

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ZyphrZero/omniclip/internal/ssrf"
)

func TestIsTwitterOutboundHost(t *testing.T) {
	allowed := []string{
		"x.com",
		"api.x.com",
		"mobile.x.com",
		"twitter.com",
		"api.twitter.com",
		"t.co",
		"twimg.com",
		"cdn.syndication.twimg.com",
		"pbs.twimg.com",
		"video.twimg.com",
	}
	for _, h := range allowed {
		if !IsTwitterOutboundHost(h) {
			t.Errorf("IsTwitterOutboundHost(%q) = false, want true", h)
		}
	}

	denied := []string{
		"",
		"localhost",
		"127.0.0.1",
		"pipix.com",
		"h5.pipix.com",
		"notx.com",
		"faketwimg.com",
		"fxtwitter.com",
		"douyin.com",
	}
	for _, h := range denied {
		if IsTwitterOutboundHost(h) {
			t.Errorf("IsTwitterOutboundHost(%q) = true, want false", h)
		}
	}
}

func TestHostScopedProxyTransportRoutesOnlyApprovedHostsAndPreservesSSRF(t *testing.T) {
	var proxyHits atomic.Int32
	mockProxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"proxied_host":"` + r.Host + `"}`))
	}))
	defer mockProxy.Close()

	guard := ssrf.NewGuard(ssrf.Config{
		LookupIP: func(_ context.Context, host string) ([]netip.Addr, error) {
			if host == "rebind.evil.test" {
				return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
			}
			return nil, errors.New("unexpected DNS lookup for " + host)
		},
	})

	rt := NewHostScopedProxyTransport(guard, mockProxy.URL, IsTwitterOutboundHost, 5*time.Second, false)
	client := NewClient(Options{
		Guard:     guard,
		Transport: rt,
	})

	// 1. Approved X domain over standard HTTP port routes via configured proxy
	body, status, _, err := client.GetBytes(context.Background(), "http://cdn.syndication.twimg.com/tweet-result?id=1", nil, 1024)
	if err != nil {
		t.Fatalf("approved X host via proxy failed: %v", err)
	}
	if status != http.StatusOK || string(body) != `{"proxied_host":"cdn.syndication.twimg.com"}` {
		t.Fatalf("unexpected proxied response: status=%d body=%s", status, string(body))
	}
	if proxyHits.Load() != 1 {
		t.Fatalf("proxyHits = %d, want 1", proxyHits.Load())
	}

	// 2. Non-standard port on X domain is STILL blocked pre-flight by Guard.ValidateURL
	if _, _, _, err := client.GetBytes(context.Background(), "http://x.com:8080/test", nil, 1024); err == nil {
		t.Fatalf("expected non-standard port on x.com to be rejected by SSRF Guard")
	}

	// 3. Unapproved host resolving to 127.0.0.1 MUST NOT use proxy and MUST fail SSRF IP check
	if _, _, _, err := client.GetBytes(context.Background(), "http://rebind.evil.test/secret", nil, 1024); !errors.Is(err, ssrf.ErrBlockedIP) {
		t.Fatalf("expected ssrf.ErrBlockedIP for unapproved host, got %v", err)
	}
	if proxyHits.Load() != 1 {
		t.Fatalf("unapproved host leaked to proxy! proxyHits = %d, want 1", proxyHits.Load())
	}

	// 4. "direct" spec disables proxy even if HTTP_PROXY is set in environment
	t.Setenv("HTTP_PROXY", mockProxy.URL)
	fn, err := ResolveOutboundProxyFunc("direct")
	if err != nil || fn != nil {
		t.Fatalf("ResolveOutboundProxyFunc(direct): nonNilFn=%t err=%v, want (false, nil)", fn != nil, err)
	}
}
