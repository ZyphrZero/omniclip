package webui

import (
	"bytes"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strings"
	"testing"
)

var (
	htmlCommentPattern = regexp.MustCompile(`(?s)<!--.*?-->`)
	scriptTagPattern   = regexp.MustCompile(`(?is)<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>(.*?)</script>`)
	scriptOpenPattern  = regexp.MustCompile(`(?i)<script\b`)
	linkTagPattern     = regexp.MustCompile(`(?is)<link\b((?:[^>"']|"[^"]*"|'[^']*')*)>`)
)

type discoveredIndexAssets struct {
	scripts        []string
	modulePreloads []string
	stylesheets    []string
	icons          []string
}

func parseIndexHTMLAssets(rawHTML string) (discoveredIndexAssets, error) {
	var out discoveredIndexAssets
	cleaned := htmlCommentPattern.ReplaceAllString(rawHTML, "")

	scriptMatches := scriptTagPattern.FindAllStringSubmatch(cleaned, -1)
	if openCount := len(scriptOpenPattern.FindAllStringIndex(cleaned, -1)); openCount != len(scriptMatches) {
		return out, fmt.Errorf("malformed or unclosed <script> tag count mismatch: open=%d closed=%d", openCount, len(scriptMatches))
	}

	seenScripts := make(map[string]bool)
	for _, m := range scriptMatches {
		attrs := parseHTMLTagAttrs(m[1])
		body := strings.TrimSpace(m[2])
		if isExecutableScriptType(attrs["type"]) {
			if body != "" {
				return out, fmt.Errorf("inline executable <script> body violates script-src 'self': %q", body)
			}
			src, hasSrc := attrs["src"]
			src = strings.TrimSpace(src)
			if !hasSrc || src == "" {
				return out, fmt.Errorf("executable <script> tag missing src attribute")
			}
			if !strings.HasPrefix(src, "/ui/") {
				return out, fmt.Errorf("script src %q must be served from /ui/", src)
			}
			assetPath := stripQueryAndFragment(src)
			if !seenScripts[assetPath] {
				seenScripts[assetPath] = true
				out.scripts = append(out.scripts, assetPath)
			}
		}
	}

	seenPreloads := make(map[string]bool)
	seenStyles := make(map[string]bool)
	seenIcons := make(map[string]bool)
	for _, m := range linkTagPattern.FindAllStringSubmatch(cleaned, -1) {
		attrs := parseHTMLTagAttrs(m[1])
		relTokens := strings.Fields(strings.ToLower(attrs["rel"]))
		href := strings.TrimSpace(attrs["href"])

		switch {
		case slices.Contains(relTokens, "stylesheet"):
			if href == "" || !strings.HasPrefix(href, "/ui/") {
				return out, fmt.Errorf("stylesheet link href %q must be non-empty and served from /ui/", href)
			}
			assetPath := stripQueryAndFragment(href)
			if !seenStyles[assetPath] {
				seenStyles[assetPath] = true
				out.stylesheets = append(out.stylesheets, assetPath)
			}
		case slices.Contains(relTokens, "modulepreload"):
			if href == "" || !strings.HasPrefix(href, "/ui/") {
				return out, fmt.Errorf("modulepreload link href %q must be non-empty and served from /ui/", href)
			}
			assetPath := stripQueryAndFragment(href)
			if !seenPreloads[assetPath] {
				seenPreloads[assetPath] = true
				out.modulePreloads = append(out.modulePreloads, assetPath)
			}
		case slices.Contains(relTokens, "icon"):
			if href == "" || !strings.HasPrefix(href, "/ui/") {
				return out, fmt.Errorf("icon link href %q must be non-empty and served from /ui/", href)
			}
			assetPath := stripQueryAndFragment(href)
			if !seenIcons[assetPath] {
				seenIcons[assetPath] = true
				out.icons = append(out.icons, assetPath)
			}
		}
	}

	return out, nil
}

func isExecutableScriptType(rawType string) bool {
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

func stripQueryAndFragment(u string) string {
	if idx := strings.IndexAny(u, "?#"); idx >= 0 {
		return u[:idx]
	}
	return u
}

func parseHTMLTagAttrs(raw string) map[string]string {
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

func mustDiscoverEmbeddedIndexAssets(t *testing.T) (string, discoveredIndexAssets) {
	t.Helper()
	indexBytes, ct, err := ReadAsset("index.html")
	if err != nil {
		t.Fatalf("ReadAsset(\"index.html\") failed: %v", err)
	}
	if len(indexBytes) == 0 {
		t.Fatal("ReadAsset(\"index.html\") returned empty bytes")
	}
	if ct != "text/html; charset=utf-8" {
		t.Errorf("ReadAsset(\"index.html\") Content-Type = %q, want %q", ct, "text/html; charset=utf-8")
	}
	indexHTML := string(indexBytes)
	if !strings.Contains(indexHTML, "OmniClip") {
		t.Errorf("embedded index.html missing expected \"OmniClip\" marker")
	}

	discovered, err := parseIndexHTMLAssets(indexHTML)
	if err != nil {
		t.Fatalf("embedded index.html failed CSP / asset discovery audit: %v", err)
	}
	if len(discovered.scripts) == 0 {
		t.Fatal("embedded index.html must reference at least one /ui/... JS script")
	}
	if len(discovered.stylesheets) == 0 {
		t.Fatal("embedded index.html must reference at least one /ui/... CSS stylesheet")
	}
	return indexHTML, discovered
}

func TestEmbeddedAssetsIntegrityAndMIMETypes(t *testing.T) {
	_, discovered := mustDiscoverEmbeddedIndexAssets(t)

	// Verify favicon.svg alongside dynamically discovered index.html assets.
	favData, favCT, err := ReadAsset("favicon.svg")
	if err != nil {
		t.Fatalf("ReadAsset(\"favicon.svg\") failed: %v", err)
	}
	if len(favData) == 0 || !strings.Contains(string(favData), "<svg") {
		t.Fatalf("ReadAsset(\"favicon.svg\") missing expected <svg markup")
	}
	if favCT != "image/svg+xml" {
		t.Errorf("ReadAsset(\"favicon.svg\") Content-Type = %q, want %q", favCT, "image/svg+xml")
	}

	for _, cssURL := range discovered.stylesheets {
		rel := strings.TrimPrefix(cssURL, "/ui/")
		data, ct, err := ReadAsset(rel)
		if err != nil {
			t.Fatalf("ReadAsset(%q) for discovered stylesheet %q failed: %v", rel, cssURL, err)
		}
		if len(data) == 0 {
			t.Errorf("ReadAsset(%q) returned empty stylesheet bytes", rel)
		}
		if ct != "text/css; charset=utf-8" {
			t.Errorf("ReadAsset(%q) Content-Type = %q, want %q", rel, ct, "text/css; charset=utf-8")
		}
	}

	allJSURLs := append(slices.Clone(discovered.scripts), discovered.modulePreloads...)
	for _, jsURL := range allJSURLs {
		rel := strings.TrimPrefix(jsURL, "/ui/")
		data, ct, err := ReadAsset(rel)
		if err != nil {
			t.Fatalf("ReadAsset(%q) for discovered script %q failed: %v", rel, jsURL, err)
		}
		if len(data) == 0 {
			t.Errorf("ReadAsset(%q) returned empty script bytes", rel)
		}
		if ct != "text/javascript; charset=utf-8" {
			t.Errorf("ReadAsset(%q) Content-Type = %q, want %q", rel, ct, "text/javascript; charset=utf-8")
		}
	}

	for _, iconURL := range discovered.icons {
		rel := strings.TrimPrefix(iconURL, "/ui/")
		data, ct, err := ReadAsset(rel)
		if err != nil {
			t.Fatalf("ReadAsset(%q) for discovered icon %q failed: %v", rel, iconURL, err)
		}
		if len(data) == 0 {
			t.Errorf("ReadAsset(%q) returned empty icon bytes", rel)
		}
		if strings.HasSuffix(strings.ToLower(rel), ".svg") && ct != "image/svg+xml" {
			t.Errorf("ReadAsset(%q) Content-Type = %q, want %q", rel, ct, "image/svg+xml")
		}
	}

	for _, bad := range []string{"", ".", "../go.mod", "../../go.mod", ".hidden", "js/.secret.js", "assets/.secret.js", "css", "assets", "nonexistent.js"} {
		if _, _, err := ReadAsset(bad); !errors.Is(err, ErrAssetNotFound) {
			t.Errorf("ReadAsset(%q) error = %v, want ErrAssetNotFound", bad, err)
		}
	}
}

func TestServeIndexAndStaticAssetSeparation(t *testing.T) {
	indexHTML, discovered := mustDiscoverEmbeddedIndexAssets(t)

	getReq := httptest.NewRequest(http.MethodGet, "/ui", nil)
	getRec := httptest.NewRecorder()
	ServeIndex(getRec, getReq)
	if getRec.Code != http.StatusOK {
		t.Fatalf("ServeIndex GET status = %d, want 200", getRec.Code)
	}
	if ct := getRec.Header().Get("Content-Type"); ct != "text/html; charset=utf-8" {
		t.Errorf("ServeIndex Content-Type = %q, want text/html; charset=utf-8", ct)
	}
	csp := getRec.Header().Get("Content-Security-Policy")
	for _, wantDirective := range []string{"script-src 'self'", "connect-src 'self'", "object-src 'none'"} {
		if !strings.Contains(csp, wantDirective) {
			t.Errorf("ServeIndex CSP %q missing %q", csp, wantDirective)
		}
	}
	if rp := getRec.Header().Get("Referrer-Policy"); rp != "no-referrer" {
		t.Errorf("ServeIndex Referrer-Policy = %q, want no-referrer", rp)
	}
	if xcto := getRec.Header().Get("X-Content-Type-Options"); xcto != "nosniff" {
		t.Errorf("ServeIndex X-Content-Type-Options = %q, want nosniff", xcto)
	}
	if xfo := getRec.Header().Get("X-Frame-Options"); xfo != "SAMEORIGIN" {
		t.Errorf("ServeIndex X-Frame-Options = %q, want SAMEORIGIN", xfo)
	}
	if getRec.Body.String() != indexHTML {
		t.Error("ServeIndex GET body did not match embedded index.html")
	}

	headReq := httptest.NewRequest(http.MethodHead, "/ui", nil)
	headRec := httptest.NewRecorder()
	ServeIndex(headRec, headReq)
	if headRec.Code != http.StatusOK || headRec.Body.Len() != 0 {
		t.Errorf("ServeIndex HEAD status=%d len=%d, want 200 and empty body", headRec.Code, headRec.Body.Len())
	}

	type staticCheck struct {
		urlPath string
		wantCT  string
	}
	var checks []staticCheck
	for _, jsURL := range append(slices.Clone(discovered.scripts), discovered.modulePreloads...) {
		checks = append(checks, staticCheck{urlPath: jsURL, wantCT: "text/javascript; charset=utf-8"})
	}
	for _, cssURL := range discovered.stylesheets {
		checks = append(checks, staticCheck{urlPath: cssURL, wantCT: "text/css; charset=utf-8"})
	}
	checks = append(checks, staticCheck{urlPath: "/ui/favicon.svg", wantCT: "image/svg+xml"})

	for _, sc := range checks {
		rel := strings.TrimPrefix(sc.urlPath, "/ui/")
		wantBytes, _, err := ReadAsset(rel)
		if err != nil {
			t.Fatalf("ReadAsset(%q) failed: %v", rel, err)
		}

		rec := httptest.NewRecorder()
		if !ServeStaticAsset(rec, httptest.NewRequest(http.MethodGet, sc.urlPath, nil), rel) {
			t.Fatalf("ServeStaticAsset(%q) returned false, want true", rel)
		}
		if rec.Code != http.StatusOK {
			t.Errorf("ServeStaticAsset(%q) status = %d, want 200", rel, rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); ct != sc.wantCT {
			t.Errorf("ServeStaticAsset(%q) Content-Type = %q, want %q", rel, ct, sc.wantCT)
		}
		if cc := rec.Header().Get("Cache-Control"); cc != "public, max-age=300" {
			t.Errorf("ServeStaticAsset(%q) Cache-Control = %q, want public, max-age=300", rel, cc)
		}
		if xcto := rec.Header().Get("X-Content-Type-Options"); xcto != "nosniff" {
			t.Errorf("ServeStaticAsset(%q) X-Content-Type-Options = %q, want nosniff", rel, xcto)
		}
		if !bytes.Equal(rec.Body.Bytes(), wantBytes) {
			t.Errorf("ServeStaticAsset(%q) body mismatch (got %d bytes, want %d)", rel, rec.Body.Len(), len(wantBytes))
		}

		headAssetRec := httptest.NewRecorder()
		if !ServeStaticAsset(headAssetRec, httptest.NewRequest(http.MethodHead, sc.urlPath, nil), rel) {
			t.Fatalf("ServeStaticAsset(%q) HEAD returned false, want true", rel)
		}
		if headAssetRec.Code != http.StatusOK || headAssetRec.Body.Len() != 0 {
			t.Errorf("ServeStaticAsset(%q) HEAD status=%d len=%d, want 200 and empty body", rel, headAssetRec.Code, headAssetRec.Body.Len())
		}
	}

	// ServeStaticAsset must reject empty, .html, traversal, dot-files, and missing files.
	for _, disallowed := range []string{"", "index.html", "INDEX.HTML", "other.html", "sub/page.HTML", "../go.mod", ".hidden", "assets/.secret.js", "does-not-exist.js"} {
		rec := httptest.NewRecorder()
		if ServeStaticAsset(rec, httptest.NewRequest(http.MethodGet, "/ui/"+disallowed, nil), disallowed) {
			t.Errorf("ServeStaticAsset(%q) must return false", disallowed)
		}
	}
}

func TestContentTypeForExtModernBundleTypes(t *testing.T) {
	cases := []struct {
		ext  string
		want string
	}{
		{".html", "text/html; charset=utf-8"},
		{".HTM", "text/html; charset=utf-8"},
		{".css", "text/css; charset=utf-8"},
		{".js", "text/javascript; charset=utf-8"},
		{".mjs", "text/javascript; charset=utf-8"},
		{".svg", "image/svg+xml"},
		{".json", "application/json; charset=utf-8"},
		{".map", "application/json; charset=utf-8"},
		{".MAP", "application/json; charset=utf-8"},
		{".png", "image/png"},
		{".webp", "image/webp"},
		{".WEBP", "image/webp"},
		{".avif", "image/avif"},
		{".AVIF", "image/avif"},
		{".ico", "image/x-icon"},
		{".woff2", "font/woff2"},
		{".WOFF2", "font/woff2"},
		{".woff", "font/woff"},
		{".ttf", "font/ttf"},
		{".wasm", "application/wasm"},
		{".WASM", "application/wasm"},
		{".bin", "application/octet-stream"},
		{"", "application/octet-stream"},
	}
	for _, tc := range cases {
		if got := contentTypeForExt(tc.ext); got != tc.want {
			t.Errorf("contentTypeForExt(%q) = %q, want %q", tc.ext, got, tc.want)
		}
	}
}

func TestParseIndexHTMLAssetsViteBundleAndInlineScriptRejection(t *testing.T) {
	viteHTML := `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <link rel="icon" type="image/svg+xml" href="/ui/favicon.svg" />
    <title>OmniClip · 聚影</title>
    <script type="module" crossorigin src="/ui/assets/index-D8x9aBc1.js"></script>
    <link rel="modulepreload" crossorigin href="/ui/assets/vendor-Ab12Cd34.js">
    <link rel="stylesheet" crossorigin href="/ui/assets/index-Ef56Gh78.css">
  </head>
  <body>
    <!-- <script>commented out script is ignored</script> -->
    <div id="root"></div>
  </body>
</html>`

	got, err := parseIndexHTMLAssets(viteHTML)
	if err != nil {
		t.Fatalf("parseIndexHTMLAssets(viteHTML) unexpected error: %v", err)
	}
	if !slices.Equal(got.scripts, []string{"/ui/assets/index-D8x9aBc1.js"}) {
		t.Errorf("scripts = %v, want [/ui/assets/index-D8x9aBc1.js]", got.scripts)
	}
	if !slices.Equal(got.modulePreloads, []string{"/ui/assets/vendor-Ab12Cd34.js"}) {
		t.Errorf("modulePreloads = %v, want [/ui/assets/vendor-Ab12Cd34.js]", got.modulePreloads)
	}
	if !slices.Equal(got.stylesheets, []string{"/ui/assets/index-Ef56Gh78.css"}) {
		t.Errorf("stylesheets = %v, want [/ui/assets/index-Ef56Gh78.css]", got.stylesheets)
	}
	if !slices.Equal(got.icons, []string{"/ui/favicon.svg"}) {
		t.Errorf("icons = %v, want [/ui/favicon.svg]", got.icons)
	}

	badHTMLCases := []struct {
		name string
		html string
	}{
		{
			name: "inline classic script",
			html: `<html><head><link rel="stylesheet" href="/ui/assets/a.css"></head><body><script>window.__BOOT__ = 1;</script></body></html>`,
		},
		{
			name: "inline module script",
			html: `<html><head><link rel="stylesheet" href="/ui/assets/a.css"><script type="module">import '/ui/assets/a.js';</script></head></html>`,
		},
		{
			name: "external CDN script",
			html: `<html><head><link rel="stylesheet" href="/ui/assets/a.css"><script type="module" src="https://cdn.example.com/app.js"></script></head></html>`,
		},
		{
			name: "wrong root base script path",
			html: `<html><head><link rel="stylesheet" href="/ui/assets/a.css"><script type="module" src="/assets/index-123.js"></script></head></html>`,
		},
		{
			name: "external stylesheet URL",
			html: `<html><head><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter"><script type="module" src="/ui/assets/a.js"></script></head></html>`,
		},
	}
	for _, tc := range badHTMLCases {
		if _, err := parseIndexHTMLAssets(tc.html); err == nil {
			t.Errorf("parseIndexHTMLAssets(%s) expected error, got nil", tc.name)
		}
	}
}
