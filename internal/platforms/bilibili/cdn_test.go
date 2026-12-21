package bilibili

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ZyphrZero/omniclip/internal/httpx/httpxtest"
	"github.com/ZyphrZero/omniclip/internal/ssrf"
)

func TestCDNBlacklistPortsAndFilterStreamURLs(t *testing.T) {
	blockedHosts := []string{
		"",
		"xy123x45x67mcdn.bilivideo.cn",
		"upos-sz-pcdn01.bilivideo.com",
		"node1.szbdyd.com",
		"szbdyd.com",
		"edge.mountaintoys.cn",
		"upos-sz-mirror14b.bilivideo.com",
		"cdn.nexusedgeio.com",
		"x.ahdohpiechei.com",
	}
	for _, h := range blockedHosts {
		if !IsBlockedCDNHost(h) {
			t.Errorf("IsBlockedCDNHost(%q) = false, want true", h)
		}
	}

	allowedHosts := []string{
		"upos-sz-mirrorhw.bilivideo.com",
		"upos-sz-mirrorcos.bilivideo.com",
		"upos-sz-mirrorakam.akamaized.net",
		"cn-sh-fx-01-01.bilivideo.com",
	}
	for _, h := range allowedHosts {
		if IsBlockedCDNHost(h) {
			t.Errorf("IsBlockedCDNHost(%q) = true, want false", h)
		}
	}

	// Hostname-only check: query containing "mcdn" or "pcdn" on a clean host must NOT be blocked.
	if IsBlockedCDNURL("https://upos-sz-mirrorhw.bilivideo.com/upgcxcode/video.m4s?tag=mcdn&x=pcdn") {
		t.Fatal("query string containing mcdn/pcdn on a clean host must not be blocked")
	}
	// Non-80/443 ports (e.g. PCDN :4480) must be blocked; standard 80/443 allowed.
	for _, badPortURL := range []string{
		"https://upos-sz-mirrorhw.bilivideo.com:4480/v.m4s",
		"http://upos-sz-mirrorhw.bilivideo.com:8080/v.m4s",
		"https://upos-sz-mirrorhw.bilivideo.com:80/v.m4s",
		"http://upos-sz-mirrorhw.bilivideo.com:443/v.m4s",
		"ftp://upos-sz-mirrorhw.bilivideo.com/v.m4s",
	} {
		if !IsBlockedCDNURL(badPortURL) {
			t.Errorf("IsBlockedCDNURL(%q) = false, want true", badPortURL)
		}
	}
	for _, okPortURL := range []string{
		"https://upos-sz-mirrorhw.bilivideo.com:443/v.m4s",
		"http://upos-sz-mirrorhw.bilivideo.com:80/v.m4s",
	} {
		u, _ := url.Parse(okPortURL)
		if !HasAllowedStandardPort(u) {
			t.Errorf("HasAllowedStandardPort(%q) = false, want true", okPortURL)
		}
	}

	// FilterStreamURLs removes PCDN/MCDN & non-standard ports, upgrades http->https, deduplicates.
	got := FilterStreamURLs([]string{
		"https://xy1mcdn.bilivideo.cn/v.m4s?a=1",
		"https://upos-sz-mirror14b.bilivideo.com/v.m4s?a=1",
		"https://cn-sh-01.bilivideo.com:4480/v.m4s?a=1",
		"http://upos-sz-mirrorhw.bilivideo.com/v.m4s?a=1",
		"https://upos-sz-mirrorhw.bilivideo.com/v.m4s?a=1", // duplicate after https upgrade
		"https://upos-sz-mirrorakam.akamaized.net/v.m4s?a=1",
	})
	want := []string{
		"https://upos-sz-mirrorhw.bilivideo.com/v.m4s?a=1",
		"https://upos-sz-mirrorakam.akamaized.net/v.m4s?a=1",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("FilterStreamURLs = %v, want %v", got, want)
	}

	// Fallback: when ALL URLs are blocked hosts on standard ports, fall back to port-valid URLs
	// (still excluding non-standard port URLs when port-valid URLs exist).
	fb1 := FilterStreamURLs([]string{
		"https://xy1mcdn.bilivideo.cn:4480/p.m4s",
		"https://xy2mcdn.bilivideo.cn/p.m4s",
	})
	if !slices.Equal(fb1, []string{"https://xy2mcdn.bilivideo.cn/p.m4s"}) {
		t.Fatalf("port-valid fallback = %v", fb1)
	}

	// Final fallback: when EVERY URL has a non-standard port, preserve normalized URL rather than empty.
	fb2 := FilterStreamURLs([]string{"https://xy1mcdn.bilivideo.cn:4480/p.m4s"})
	if !slices.Equal(fb2, []string{"https://xy1mcdn.bilivideo.cn:4480/p.m4s"}) {
		t.Fatalf("all-filtered fallback = %v", fb2)
	}
}

func TestBuildCDNCandidatesTwoLayerAndFlags(t *testing.T) {
	raw := []string{
		"https://xy1mcdn.bilivideo.cn/upgcxcode/demo.m4s?e=1",
		"https://upos-sz-mirrorakam.akamaized.net/upgcxcode/demo.m4s?e=1",
		"https://upos-sz-mirrorhw.bilivideo.com/upgcxcode/demo.m4s?e=1",
	}

	// 1. Default options: Layer 1 native (keeping native Akamai & hw) -> Layer 2 official mirrors (excluding native hw and never Akamai).
	cands := BuildCDNCandidates(raw, DefaultCDNOptions(), nil)
	if len(cands) < 4 {
		t.Fatalf("expected Layer 1 + Layer 2 candidates, got %d", len(cands))
	}
	if !cands[0].IsOriginal || cands[0].Host != "upos-sz-mirrorakam.akamaized.net" {
		t.Fatalf("expected native Akamai preserved first in Layer 1, got %+v", cands[0])
	}
	if !cands[1].IsOriginal || cands[1].Host != "upos-sz-mirrorhw.bilivideo.com" {
		t.Fatalf("expected native hw second in Layer 1, got %+v", cands[1])
	}
	for _, c := range cands[2:] {
		if c.IsOriginal {
			t.Fatalf("unexpected Layer 1 candidate in Layer 2 slice: %+v", c)
		}
		if c.Host == "upos-sz-mirrorhw.bilivideo.com" {
			t.Fatalf("Layer 2 must not duplicate native host %q", c.Host)
		}
		if strings.Contains(c.Host, "akamai") {
			t.Fatalf("Layer 2 must never rewrite to Akamai: %+v", c)
		}
		if !strings.HasSuffix(c.URL, "/upgcxcode/demo.m4s?e=1") {
			t.Fatalf("Layer 2 rewrite corrupted path/query: %q", c.URL)
		}
	}

	// 2. PreferMirror=true puts Layer 2 official mirrors before Layer 1 native URLs.
	prefOpts := DefaultCDNOptions()
	prefOpts.PreferMirror = true
	prefOpts.MirrorHosts = []string{"upos-sz-mirrorcos.bilivideo.com", "upos-sz-mirrorali.bilivideo.com"}
	prefCands := BuildCDNCandidates(raw, prefOpts, nil)
	if len(prefCands) != 4 || prefCands[0].IsOriginal || prefCands[0].Host != "upos-sz-mirrorcos.bilivideo.com" || !prefCands[2].IsOriginal {
		t.Fatalf("PreferMirror=true ordering mismatch: %+v", prefCands)
	}

	// 3. EnableMirrorFallback=false omits Layer 2 completely.
	noMirror := BuildCDNCandidates(raw, CDNOptions{EnableMirrorFallback: false}, nil)
	if len(noMirror) != 2 || !noMirror[0].IsOriginal || !noMirror[1].IsOriginal {
		t.Fatalf("EnableMirrorFallback=false should only contain Layer 1, got %+v", noMirror)
	}

	// 4. Skip Layer 2 rewrite for /mallxcodeboss/ URLs.
	mallCands := BuildCDNCandidates([]string{
		"https://upos-sz-mirrorhw.bilivideo.com/mallxcodeboss/abc/demo.m4s?e=1",
	}, DefaultCDNOptions(), nil)
	if len(mallCands) != 1 || !mallCands[0].IsOriginal {
		t.Fatalf("/mallxcodeboss/ must skip Layer 2 mirror rewrite, got %+v", mallCands)
	}

	// 5. Never rewrite Akamai-only URLs to UPOS mirrors.
	akamaiOnly := BuildCDNCandidates([]string{
		"https://upos-sz-mirrorakam.akamaized.net/upgcxcode/demo.m4s?e=1",
	}, DefaultCDNOptions(), nil)
	if len(akamaiOnly) != 1 || !akamaiOnly[0].IsOriginal {
		t.Fatalf("Akamai-only native stream must not be rewritten to UPOS mirrors, got %+v", akamaiOnly)
	}
}

func TestHostHealthCircuitBreakerAndLayerIsolation(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	hh := NewHostHealthWithConfig(DefaultHostFailureThreshold, DefaultHostCooldown, func() time.Time { return now })

	// 1st failure does NOT demote yet.
	hh.RecordFailure("upos-sz-mirrorhw.bilivideo.com", true)
	if hh.IsDemoted("upos-sz-mirrorhw.bilivideo.com", true) {
		t.Fatal("host must not be demoted after only 1 failure")
	}

	// 2nd consecutive failure demotes (host, true) for 180s without affecting (host, false).
	hh.RecordFailure("upos-sz-mirrorhw.bilivideo.com", true)
	if !hh.IsDemoted("upos-sz-mirrorhw.bilivideo.com", true) {
		t.Fatal("host must be demoted after 2 consecutive failures")
	}
	if hh.IsDemoted("upos-sz-mirrorhw.bilivideo.com", false) {
		t.Fatal("native demotion must not bleed into rewritten mirror layer key")
	}

	// SortLayer moves demoted host to the end of its layer while keeping relative order.
	sorted := hh.SortLayer([]CDNCandidate{
		{Host: "upos-sz-mirrorhw.bilivideo.com", IsOriginal: true, URL: "https://hw/1"},
		{Host: "upos-sz-mirrorcos.bilivideo.com", IsOriginal: true, URL: "https://cos/1"},
		{Host: "upos-sz-mirrorali.bilivideo.com", IsOriginal: true, URL: "https://ali/1"},
	})
	if sorted[0].Host != "upos-sz-mirrorcos.bilivideo.com" ||
		sorted[1].Host != "upos-sz-mirrorali.bilivideo.com" ||
		sorted[2].Host != "upos-sz-mirrorhw.bilivideo.com" {
		t.Fatalf("unexpected SortLayer order: %+v", sorted)
	}

	// Still demoted at 179s; automatically recovered at 180s.
	now = now.Add(179 * time.Second)
	if !hh.IsDemoted("upos-sz-mirrorhw.bilivideo.com", true) {
		t.Fatal("host should still be demoted at 179s")
	}
	now = now.Add(1 * time.Second)
	if hh.IsDemoted("upos-sz-mirrorhw.bilivideo.com", true) {
		t.Fatal("host should recover after 180s cooldown")
	}

	// RecordSuccess immediately clears demotion.
	hh.RecordFailure("upos-sz-mirrorcos.bilivideo.com", false)
	hh.RecordFailure("upos-sz-mirrorcos.bilivideo.com", false)
	if !hh.IsDemoted("upos-sz-mirrorcos.bilivideo.com", false) {
		t.Fatal("expected cos mirror demoted")
	}
	hh.RecordSuccess("upos-sz-mirrorcos.bilivideo.com", false)
	if hh.IsDemoted("upos-sz-mirrorcos.bilivideo.com", false) {
		t.Fatal("RecordSuccess must clear demotion immediately")
	}

	// Thread-safety smoke check under concurrency.
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			h := "upos-sz-mirrorhw.bilivideo.com"
			for j := 0; j < 20; j++ {
				if (id+j)%3 == 0 {
					hh.RecordSuccess(h, j%2 == 0)
				} else {
					hh.RecordFailure(h, j%2 == 0)
				}
				_ = hh.IsDemoted(h, j%2 == 0)
			}
		}(i)
	}
	wg.Wait()
}

func TestProbeStreamURLRangeGetRejectionsAndFailover(t *testing.T) {
	var (
		headCount  atomic.Int32
		cookieLeak atomic.Int32
		hits       atomic.Int32
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.Method != http.MethodGet {
			headCount.Add(1)
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if r.Header.Get("Cookie") != "" {
			cookieLeak.Add(1)
		}
		if r.Header.Get("Range") != "bytes=0-0" {
			t.Errorf("expected Range: bytes=0-0, got %q", r.Header.Get("Range"))
		}
		if r.Header.Get("Accept-Encoding") != "identity" {
			t.Errorf("expected Accept-Encoding: identity, got %q", r.Header.Get("Accept-Encoding"))
		}
		if r.Header.Get("Referer") != "https://www.bilibili.com/video/BV1xx411c7mD" {
			t.Errorf("unexpected Referer: %q", r.Header.Get("Referer"))
		}

		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		switch origHost {
		case "bad-html.bilivideo.com":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Content-Range", "bytes 0-0/999999")
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write([]byte("<"))

		case "bad-json.bilivideo.com":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Content-Range", "bytes 0-0/999999")
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write([]byte("{"))

		case "tiny.bilivideo.com":
			w.Header().Set("Content-Type", "video/mp4")
			w.Header().Set("Content-Range", "bytes 0-0/1024") // exactly 1024 -> rejected (must be > 1024)
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write([]byte{0})

		case "upos-sz-mirrorcos.bilivideo.com":
			w.Header().Set("Content-Type", "video/mp4")
			w.Header().Set("Content-Range", "bytes 0-0/10485760")
			w.Header().Set("ETag", `W/"etag-10mb-ok"`)
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write([]byte{0x00})

		case "fallback-200.bilivideo.com":
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Header().Set("Accept-Ranges", "bytes")
			w.Header().Set("Content-Length", "4096")
			w.Header().Set("ETag", `"plain-etag"`)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(make([]byte, 4096))

		default:
			w.WriteHeader(http.StatusForbidden)
		}
	}))
	defer srv.Close()

	client := httpxtest.NewHostRewriteClient(srv)
	hh := NewHostHealth()
	cands := []CDNCandidate{
		{URL: "https://bad-html.bilivideo.com/v.m4s", Host: "bad-html.bilivideo.com", IsOriginal: true},
		{URL: "https://bad-json.bilivideo.com/v.m4s", Host: "bad-json.bilivideo.com", IsOriginal: true},
		{URL: "https://tiny.bilivideo.com/v.m4s", Host: "tiny.bilivideo.com", IsOriginal: true},
		{URL: "https://upos-sz-mirrorcos.bilivideo.com/v.m4s", Host: "upos-sz-mirrorcos.bilivideo.com", IsOriginal: false},
	}

	res, err := ProbeStreamURL(context.Background(), client, cands, hh, "https://www.bilibili.com/video/BV1xx411c7mD")
	if err != nil {
		t.Fatalf("ProbeStreamURL failed: %v", err)
	}
	if headCount.Load() != 0 || cookieLeak.Load() != 0 {
		t.Fatalf("probe violated constraints: non-GET=%d cookieLeaks=%d", headCount.Load(), cookieLeak.Load())
	}
	if hits.Load() != 4 {
		t.Fatalf("expected 4 probe attempts until winner, got %d", hits.Load())
	}
	if res.URL != "https://upos-sz-mirrorcos.bilivideo.com/v.m4s" || res.IsOriginal {
		t.Fatalf("unexpected winning candidate: %+v", res)
	}
	if res.ContentLength != 10485760 || res.ETag != "etag-10mb-ok" || !res.AcceptRanges {
		t.Fatalf("unexpected ProbeResult metadata: %+v", res)
	}

	// Second probe failure on tiny.bilivideo.com demotes it via HostHealth (threshold=2).
	_, err = ProbeStreamURL(context.Background(), client, []CDNCandidate{
		{URL: "https://tiny.bilivideo.com/v.m4s", Host: "tiny.bilivideo.com", IsOriginal: true},
	}, hh, "https://www.bilibili.com/video/BV1xx411c7mD")
	if err == nil {
		t.Fatal("expected error probing only tiny candidate")
	}
	if !hh.IsDemoted("tiny.bilivideo.com", true) {
		t.Fatal("expected tiny.bilivideo.com to be demoted after 2nd failure")
	}

	// 200 OK fallback parsing Content-Length when Content-Range is absent.
	res200, err := ProbeStreamURL(context.Background(), client, []CDNCandidate{
		{URL: "https://fallback-200.bilivideo.com/v.m4s", Host: "fallback-200.bilivideo.com", IsOriginal: true},
	}, hh, "https://www.bilibili.com/video/BV1xx411c7mD")
	if err != nil {
		t.Fatalf("ProbeStreamURL 200 fallback failed: %v", err)
	}
	if res200.ContentLength != 4096 || res200.ETag != "plain-etag" || !res200.AcceptRanges {
		t.Fatalf("unexpected 200 ProbeResult: %+v", res200)
	}
}

func TestDownloadWhitelistBilibiliCDNCoverage(t *testing.T) {
	wlPath := filepath.Join("..", "..", "..", "download_whitelist.txt")
	wl, err := ssrf.LoadWhitelistFile(wlPath)
	if err != nil {
		t.Fatalf("LoadWhitelistFile(%q) failed: %v", wlPath, err)
	}

	allowed := []string{
		"https://upos-sz-mirrorhw.bilivideo.com/upgcxcode/demo.m4s",
		"https://upos-sz-mirrorcosb.bilivideo.com/upgcxcode/demo.m4s",
		"https://cn-sh-fx-01-01.bilivideo.com/upgcxcode/demo.m4s",
		"https://xy123.bilivideo.cn/upgcxcode/demo.m4s",
		"https://i0.hdslb.com/bfs/archive/cover.jpg",
		"https://upos-sz-mirrorakam.akamaized.net/upgcxcode/demo.m4s",
		"https://upos-hz-mirrorakam.akamaized.net/upgcxcode/demo.m4s",
	}
	for _, raw := range allowed {
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatalf("url.Parse(%q): %v", raw, err)
		}
		if !wl.Allows(u.Hostname()) {
			t.Errorf("download_whitelist.txt should allow %q", raw)
		}
	}

	denied := []string{
		"https://evil.example.com/demo.mp4",
		"https://notbilivideo.com/demo.mp4",
		"https://evil-hdslb.com/cover.jpg",
		"https://other.akamaized.net/not-bilibili.mp4",
	}
	for _, raw := range denied {
		u, _ := url.Parse(raw)
		if wl.Allows(u.Hostname()) {
			t.Errorf("download_whitelist.txt must NOT allow %q", raw)
		}
	}
}
