package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strings"
	"testing"
)

var (
	uiHTMLCommentRe = regexp.MustCompile(`(?s)<!--.*?-->`)
	uiScriptTagRe   = regexp.MustCompile(`(?is)<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>(.*?)</script>`)
	uiScriptOpenRe  = regexp.MustCompile(`(?i)<script\b`)
	uiLinkTagRe     = regexp.MustCompile(`(?is)<link\b((?:[^>"']|"[^"]*"|'[^']*')*)>`)
)

type discoveredWebUIAssets struct {
	scripts        []string
	modulePreloads []string
	stylesheets    []string
}

func inspectServedWebUIHTML(rawHTML string) (discoveredWebUIAssets, error) {
	var out discoveredWebUIAssets
	cleaned := uiHTMLCommentRe.ReplaceAllString(rawHTML, "")

	scriptMatches := uiScriptTagRe.FindAllStringSubmatch(cleaned, -1)
	if openCount := len(uiScriptOpenRe.FindAllStringIndex(cleaned, -1)); openCount != len(scriptMatches) {
		return out, fmt.Errorf("malformed or unclosed <script> tag count mismatch: open=%d closed=%d", openCount, len(scriptMatches))
	}

	seenScripts := make(map[string]bool)
	for _, m := range scriptMatches {
		attrs := parseWebUITagAttrs(m[1])
		body := strings.TrimSpace(m[2])
		if isExecutableWebUIScript(attrs["type"]) {
			if body != "" {
				return out, fmt.Errorf("inline executable <script> body violates script-src 'self': %q", body)
			}
			src, hasSrc := attrs["src"]
			src = strings.TrimSpace(src)
			if !hasSrc || src == "" {
				return out, fmt.Errorf("executable <script> tag missing src attribute")
			}
			if !strings.HasPrefix(src, "/ui/") {
				return out, fmt.Errorf("script src %q must be mounted under /ui/", src)
			}
			p := stripAssetQueryAndFragment(src)
			if !seenScripts[p] {
				seenScripts[p] = true
				out.scripts = append(out.scripts, p)
			}
		}
	}

	seenPreloads := make(map[string]bool)
	seenStyles := make(map[string]bool)
	for _, m := range uiLinkTagRe.FindAllStringSubmatch(cleaned, -1) {
		attrs := parseWebUITagAttrs(m[1])
		relTokens := strings.Fields(strings.ToLower(attrs["rel"]))
		href := strings.TrimSpace(attrs["href"])

		switch {
		case slices.Contains(relTokens, "stylesheet"):
			if href == "" || !strings.HasPrefix(href, "/ui/") {
				return out, fmt.Errorf("stylesheet link href %q must be mounted under /ui/", href)
			}
			p := stripAssetQueryAndFragment(href)
			if !seenStyles[p] {
				seenStyles[p] = true
				out.stylesheets = append(out.stylesheets, p)
			}
		case slices.Contains(relTokens, "modulepreload"):
			if href == "" || !strings.HasPrefix(href, "/ui/") {
				return out, fmt.Errorf("modulepreload link href %q must be mounted under /ui/", href)
			}
			p := stripAssetQueryAndFragment(href)
			if !seenPreloads[p] {
				seenPreloads[p] = true
				out.modulePreloads = append(out.modulePreloads, p)
			}
		}
	}

	return out, nil
}

func isExecutableWebUIScript(rawType string) bool {
	essence, _, _ := strings.Cut(strings.ToLower(strings.TrimSpace(rawType)), ";")
	essence = strings.TrimSpace(essence)
	if essence == "" || essence == "module" || essence == "importmap" || essence == "speculationrules" {
		return true
	}
	return strings.Contains(essence, "javascript") ||
		strings.Contains(essence, "ecmascript") ||
		strings.Contains(essence, "jscript") ||
		strings.Contains(essence, "livescript")
}

func stripAssetQueryAndFragment(u string) string {
	if idx := strings.IndexAny(u, "?#"); idx >= 0 {
		return u[:idx]
	}
	return u
}

func parseWebUITagAttrs(raw string) map[string]string {
	attrs := make(map[string]string)
	i, n := 0, len(raw)
	isSpace := func(b byte) bool {
		return b == ' ' || b == '\t' || b == '\n' || b == '\r' || b == '\f'
	}
	for i < n {
		for i < n && (isSpace(raw[i]) || raw[i] == '/') {
			i++
		}
		if i >= n {
			break
		}
		nameStart := i
		for i < n && !isSpace(raw[i]) && raw[i] != '=' && raw[i] != '/' {
			i++
		}
		name := strings.ToLower(raw[nameStart:i])
		if name == "" {
			i++
			continue
		}
		for i < n && isSpace(raw[i]) {
			i++
		}
		if i >= n || raw[i] != '=' {
			attrs[name] = ""
			continue
		}
		i++ // consume '='
		for i < n && isSpace(raw[i]) {
			i++
		}
		if i >= n {
			attrs[name] = ""
			break
		}
		if raw[i] == '"' || raw[i] == '\'' {
			quote := raw[i]
			i++
			valStart := i
			for i < n && raw[i] != quote {
				i++
			}
			attrs[name] = raw[valStart:i]
			if i < n && raw[i] == quote {
				i++
			}
		} else {
			valStart := i
			for i < n && !isSpace(raw[i]) {
				i++
			}
			val := raw[valStart:i]
			if i == n && strings.HasSuffix(val, "/") && !strings.HasSuffix(val, "/ui/") {
				val = strings.TrimSuffix(val, "/")
			}
			attrs[name] = val
		}
	}
	return attrs
}

func TestWebUISingleEntrypointAndRootJSONPurity(t *testing.T) {
	srv, err := New(Dependencies{
		Config: Config{
			APIKey:       "ui-test-secret",
			RateLimitRPS: 0,
		},
		Registry: NewDefaultRegistry(nil),
		Logger:   newSilentLogger(),
	})
	if err != nil {
		t.Fatalf("server.New failed: %v", err)
	}
	h := srv.Handler()

	// 1. Root `/` NEVER serves HTML even when a browser sends `Accept: text/html`;
	// it remains purely a protected 3.0 ServiceInfo JSON endpoint.
	browserRootUnauth := httptest.NewRequest(http.MethodGet, "/", nil)
	browserRootUnauth.Header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
	browserRootUnauthRec := httptest.NewRecorder()
	h.ServeHTTP(browserRootUnauthRec, browserRootUnauth)
	if ct := browserRootUnauthRec.Header().Get("Content-Type"); !strings.Contains(ct, "application/json") {
		t.Fatalf("GET / with Accept: text/html must return JSON, got Content-Type %q", ct)
	}
	if !strings.Contains(browserRootUnauthRec.Body.String(), `"code":401`) || !strings.Contains(browserRootUnauthRec.Body.String(), `"data":[]`) {
		t.Fatalf("unauthenticated browser GET / expected 401 JSON, got %s", browserRootUnauthRec.Body.String())
	}

	browserRootAuth := httptest.NewRequest(http.MethodGet, "/", nil)
	browserRootAuth.Header.Set("Accept", "text/html,application/xhtml+xml")
	browserRootAuth.Header.Set("X-API-Key", "ui-test-secret")
	browserRootAuthRec := httptest.NewRecorder()
	h.ServeHTTP(browserRootAuthRec, browserRootAuth)
	if browserRootAuthRec.Code != http.StatusOK || !strings.Contains(browserRootAuthRec.Body.String(), `"service":"omniclip"`) {
		t.Fatalf("authenticated browser GET / expected ServiceInfo JSON, got %d: %s", browserRootAuthRec.Code, browserRootAuthRec.Body.String())
	}

	// 2. Canonical `/ui` is the ONLY frontend HTML entrypoint and loads publicly so users can input API keys.
	uiReq := httptest.NewRequest(http.MethodGet, "/ui", nil)
	uiRec := httptest.NewRecorder()
	h.ServeHTTP(uiRec, uiReq)
	if uiRec.Code != http.StatusOK {
		t.Fatalf("GET /ui status = %d, want 200", uiRec.Code)
	}
	if ct := uiRec.Header().Get("Content-Type"); ct != "text/html; charset=utf-8" {
		t.Errorf("GET /ui Content-Type = %q, want text/html; charset=utf-8", ct)
	}
	if csp := uiRec.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "script-src 'self'") || !strings.Contains(csp, "connect-src 'self'") || !strings.Contains(csp, "object-src 'none'") {
		t.Errorf("GET /ui missing strict CSP directives: %q", csp)
	}
	uiHTML := uiRec.Body.String()
	if !strings.Contains(uiHTML, "OmniClip") {
		t.Errorf("GET /ui body missing frontend OmniClip markup")
	}

	discovered, err := inspectServedWebUIHTML(uiHTML)
	if err != nil {
		t.Fatalf("GET /ui HTML failed CSP / asset discovery check: %v", err)
	}
	if len(discovered.scripts) == 0 {
		t.Fatal("GET /ui HTML must reference at least one /ui/... JS script")
	}
	if len(discovered.stylesheets) == 0 {
		t.Fatal("GET /ui HTML must reference at least one /ui/... CSS stylesheet")
	}

	uiHeadReq := httptest.NewRequest(http.MethodHead, "/ui", nil)
	uiHeadRec := httptest.NewRecorder()
	h.ServeHTTP(uiHeadRec, uiHeadReq)
	if uiHeadRec.Code != http.StatusOK || uiHeadRec.Body.Len() != 0 {
		t.Errorf("HEAD /ui status=%d len=%d, want 200 and empty body", uiHeadRec.Code, uiHeadRec.Body.Len())
	}

	// 3. `/ui/` and `/ui/index.html` permanently redirect (308) to canonical `/ui`.
	for _, alias := range []string{"/ui/", "/ui/index.html", "/ui/?tab=batch"} {
		req := httptest.NewRequest(http.MethodGet, alias, nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusPermanentRedirect {
			t.Errorf("GET %s status = %d, want 308 redirect to /ui", alias, rec.Code)
		}
		wantLoc := "/ui"
		if strings.Contains(alias, "?") {
			wantLoc = "/ui?tab=batch"
		}
		if loc := rec.Header().Get("Location"); loc != wantLoc {
			t.Errorf("GET %s Location = %q, want %q", alias, loc, wantLoc)
		}
	}

	// 4. Dynamically discovered static JS/CSS assets + favicon.svg under `/ui/*` work cleanly without X-API-Key.
	type assetCheck struct {
		path   string
		wantCT string
	}
	var assetChecks []assetCheck
	for _, cssPath := range discovered.stylesheets {
		assetChecks = append(assetChecks, assetCheck{path: cssPath, wantCT: "text/css; charset=utf-8"})
	}
	for _, jsPath := range append(slices.Clone(discovered.scripts), discovered.modulePreloads...) {
		assetChecks = append(assetChecks, assetCheck{path: jsPath, wantCT: "text/javascript; charset=utf-8"})
	}
	assetChecks = append(assetChecks, assetCheck{path: "/ui/favicon.svg", wantCT: "image/svg+xml"})

	for _, ac := range assetChecks {
		req := httptest.NewRequest(http.MethodGet, ac.path, nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Errorf("GET %s status = %d, want 200", ac.path, rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); ct != ac.wantCT {
			t.Errorf("GET %s Content-Type = %q, want %q", ac.path, ct, ac.wantCT)
		}
		if rec.Body.Len() == 0 {
			t.Errorf("GET %s returned empty body", ac.path)
		}
		if xcto := rec.Header().Get("X-Content-Type-Options"); xcto != "nosniff" {
			t.Errorf("GET %s X-Content-Type-Options = %q, want nosniff", ac.path, xcto)
		}

		headReq := httptest.NewRequest(http.MethodHead, ac.path, nil)
		headRec := httptest.NewRecorder()
		h.ServeHTTP(headRec, headReq)
		if headRec.Code != http.StatusOK || headRec.Body.Len() != 0 {
			t.Errorf("HEAD %s status=%d len=%d, want 200 and empty body", ac.path, headRec.Code, headRec.Body.Len())
		}
	}

	// 5. Missing, dot-segment, and non-index `.html` `/ui/*` requests return 404 3.0 JSON (`data:[]`), and traversal never leaks files.
	for _, badAsset := range []string{"/ui/assets/does-not-exist.js", "/ui/.hidden", "/ui/assets/.secret.js", "/ui/other.html"} {
		missReq := httptest.NewRequest(http.MethodGet, badAsset, nil)
		missRec := httptest.NewRecorder()
		h.ServeHTTP(missRec, missReq)
		if missRec.Code != http.StatusNotFound || !strings.Contains(missRec.Body.String(), `"code":404`) || !strings.Contains(missRec.Body.String(), `"data":[]`) {
			t.Errorf("GET %s expected 404 3.0 JSON, got %d: %s", badAsset, missRec.Code, missRec.Body.String())
		}
	}

	// Unauthenticated traversal out of `/ui/` is not treated as a public WebUI path (returns 3.0 401 JSON, data:[]).
	travReq := httptest.NewRequest(http.MethodGet, "/ui/%2e%2e/go.mod", nil)
	travRec := httptest.NewRecorder()
	h.ServeHTTP(travRec, travReq)
	if !strings.Contains(travRec.Body.String(), `"code":401`) || !strings.Contains(travRec.Body.String(), `"data":[]`) || strings.Contains(travRec.Body.String(), "module ") {
		t.Errorf("unauthenticated GET /ui/%%2e%%2e/go.mod expected 401 3.0 JSON without file leak, got %d: %s", travRec.Code, travRec.Body.String())
	}

	// Authenticated traversal redirects out of `/ui/` and hits 404 3.0 JSON (`data:[]`), never leaking files.
	travAuthReq := httptest.NewRequest(http.MethodGet, "/ui/%2e%2e/go.mod", nil)
	travAuthReq.Header.Set("X-API-Key", "ui-test-secret")
	travAuthRec := httptest.NewRecorder()
	h.ServeHTTP(travAuthRec, travAuthReq)
	if strings.Contains(travAuthRec.Body.String(), "module ") {
		t.Errorf("authenticated GET /ui/%%2e%%2e/go.mod leaked file contents: %s", travAuthRec.Body.String())
	}
	if travAuthRec.Code != http.StatusMovedPermanently && travAuthRec.Code != http.StatusNotFound {
		t.Errorf("authenticated GET /ui/%%2e%%2e/go.mod status = %d, want 301 or 404", travAuthRec.Code)
	}

	// 6. Disallowed method `POST /ui` (and `POST` on `/ui/*` static asset) returns 405 with Allow: GET, HEAD and 3.0 JSON (`data:[]`).
	for _, postTarget := range []string{"/ui", discovered.scripts[0]} {
		postReq := httptest.NewRequest(http.MethodPost, postTarget, strings.NewReader("{}"))
		postRec := httptest.NewRecorder()
		h.ServeHTTP(postRec, postReq)
		if postRec.Code != http.StatusMethodNotAllowed {
			t.Fatalf("POST %s status = %d, want 405", postTarget, postRec.Code)
		}
		if allow := postRec.Header().Get("Allow"); allow != "GET, HEAD" {
			t.Errorf("POST %s Allow = %q, want GET, HEAD", postTarget, allow)
		}
		var errEnv map[string]any
		if err := json.Unmarshal(postRec.Body.Bytes(), &errEnv); err != nil || !strings.Contains(postRec.Body.String(), `"data":[]`) {
			t.Errorf("POST %s body invalid 3.0 error JSON: %s", postTarget, postRec.Body.String())
		}
	}
}
