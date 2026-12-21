package bilibili

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/shareurl"
)

const (
	scopeBilibili               = "bilibili.com"
	bilibiliSessionFileName     = "web_session.json"
	maxBilibiliSessionFileBytes = 1 << 20 // 1 MiB safety limit on persisted session JSON
)

// StoredCookie represents a sanitized Bilibili Web cookie persisted with 0600 permissions.
type StoredCookie struct {
	Name     string  `json:"name"`
	Value    string  `json:"value"`
	Domain   string  `json:"domain"`
	Path     string  `json:"path"`
	Expires  float64 `json:"expires,omitempty"`
	HTTPOnly bool    `json:"http_only,omitempty"`
	Secure   bool    `json:"secure,omitempty"`
	SameSite string  `json:"same_site,omitempty"`
}

// AuthUserSummary carries non-sensitive display metadata for the authenticated Bilibili Web account.
type AuthUserSummary struct {
	UserID   string `json:"user_id,omitempty"`
	Nickname string `json:"nickname,omitempty"`
	Avatar   string `json:"avatar,omitempty"`
}

// AuthSessionInfo reports non-sensitive authentication status without ever exposing raw Cookie/session tokens.
type AuthSessionInfo struct {
	LoggedIn         bool             `json:"logged_in"`
	PrimaryScope     string           `json:"primary_scope,omitempty"`
	Scopes           []string         `json:"scopes"`
	CookieNames      []string         `json:"cookie_names"`
	User             *AuthUserSummary `json:"user,omitempty"`
	Persisted        bool             `json:"persisted"`
	UpdatedAt        string           `json:"updated_at,omitempty"`
	BrowserAvailable bool             `json:"browser_available"`
}

// persistedBilibiliSessionRecord is stored on disk with 0600 permissions inside a 0700 restricted config directory.
type persistedBilibiliSessionRecord struct {
	PrimaryScope string                    `json:"primary_scope"`
	Cookies      map[string][]StoredCookie `json:"cookies"` // keyed by scopeBilibili ("bilibili.com")
	RefreshToken string                    `json:"refresh_token,omitempty"`
	User         *AuthUserSummary          `json:"user,omitempty"`
	UpdatedAt    int64                     `json:"updated_at"`
}

// SessionStore manages hot in-memory Bilibili Web credentials backed by atomic 0600 file persistence.
type SessionStore struct {
	ioMu        sync.Mutex // serializes disk + memory transactions across Save/Clear/loadFromDisk
	mu          sync.RWMutex
	storagePath string
	record      persistedBilibiliSessionRecord
	persisted   bool
}

// DefaultSessionDir returns the restricted user-local directory for persisted Bilibili Web sessions
// (never defaulting inside the Git repository).
func DefaultSessionDir() string {
	if envDir := strings.TrimSpace(os.Getenv("BILIBILI_SESSION_DIR")); envDir != "" {
		return envDir
	}
	if cfgDir, err := os.UserConfigDir(); err == nil && strings.TrimSpace(cfgDir) != "" {
		return filepath.Join(cfgDir, "omniclip", "bilibili")
	}
	return filepath.Join(os.TempDir(), "omniclip_sessions", "bilibili")
}

// NewSessionStore constructs a SessionStore rooted at dir (or DefaultSessionDir() when empty)
// and best-effort loads any existing valid session from disk.
func NewSessionStore(dir string) *SessionStore {
	return newSessionStore(dir)
}

func newSessionStore(dir string) *SessionStore {
	if strings.TrimSpace(dir) == "" {
		dir = DefaultSessionDir()
	}
	st := &SessionStore{
		storagePath: filepath.Join(dir, bilibiliSessionFileName),
		record: persistedBilibiliSessionRecord{
			Cookies: make(map[string][]StoredCookie),
		},
	}
	_ = st.loadFromDisk()
	return st
}

func (s *SessionStore) loadFromDisk() error {
	if s == nil || s.storagePath == "" {
		return nil
	}
	s.ioMu.Lock()
	defer s.ioMu.Unlock()

	info, err := os.Lstat(s.storagePath)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return errors.New("bilibili: session file must be a regular non-symlink file")
	}
	if info.Size() > maxBilibiliSessionFileBytes {
		return errors.New("bilibili: session file exceeds 1 MiB safety limit")
	}

	f, err := os.Open(s.storagePath)
	if err != nil {
		return err
	}
	raw, readErr := io.ReadAll(io.LimitReader(f, maxBilibiliSessionFileBytes+1))
	_ = f.Close()
	if readErr != nil {
		return readErr
	}
	if int64(len(raw)) > maxBilibiliSessionFileBytes {
		return errors.New("bilibili: session file exceeds 1 MiB safety limit")
	}

	var rec persistedBilibiliSessionRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return err
	}
	cleaned := sanitizeBiliStoredCookies(rec.Cookies[scopeBilibili])
	if !IsAuthenticatedBilibiliCookies(cleaned) {
		return nil
	}
	rec.PrimaryScope = scopeBilibili
	rec.Cookies = map[string][]StoredCookie{
		scopeBilibili: cleaned,
	}
	rec.RefreshToken = sanitizeSingleLineToken(rec.RefreshToken)
	if rec.User != nil && rec.User.Avatar != "" {
		rec.User.Avatar = toHTTPS(rec.User.Avatar)
	}

	s.mu.Lock()
	s.record = rec
	s.persisted = true
	s.mu.Unlock()
	return nil
}

// Save atomically updates the hot in-memory session and writes it to the restricted 0600 disk file.
// It rejects cookie sets that do not contain a real authenticated `.bilibili.com` `SESSDATA` cookie.
func (s *SessionStore) Save(rawCookies []StoredCookie, refreshToken string, user *AuthUserSummary) error {
	if s == nil {
		return nil
	}
	cleaned := sanitizeBiliStoredCookies(rawCookies)
	if !IsAuthenticatedBilibiliCookies(cleaned) {
		return errors.New("bilibili: refusing to persist unauthenticated cookie set (missing SESSDATA)")
	}

	var normUser *AuthUserSummary
	if user != nil && (strings.TrimSpace(user.UserID) != "" || strings.TrimSpace(user.Nickname) != "" || strings.TrimSpace(user.Avatar) != "") {
		normUser = &AuthUserSummary{
			UserID:   strings.TrimSpace(user.UserID),
			Nickname: strings.TrimSpace(user.Nickname),
			Avatar:   toHTTPS(user.Avatar),
		}
	}

	s.ioMu.Lock()
	defer s.ioMu.Unlock()

	rec := persistedBilibiliSessionRecord{
		PrimaryScope: scopeBilibili,
		Cookies: map[string][]StoredCookie{
			scopeBilibili: cleaned,
		},
		RefreshToken: sanitizeSingleLineToken(refreshToken),
		User:         normUser,
		UpdatedAt:    time.Now().Unix(),
	}

	var persistErr error
	persistedOK := false
	if s.storagePath != "" {
		if err := writeRestrictedBiliSessionFile(s.storagePath, rec); err != nil {
			persistErr = err
		} else {
			persistedOK = true
		}
	}

	s.mu.Lock()
	s.record = rec
	s.persisted = persistedOK
	s.mu.Unlock()
	return persistErr
}

// Clear wipes both the hot in-memory session and any persisted session file on disk.
func (s *SessionStore) Clear() error {
	if s == nil {
		return nil
	}
	s.ioMu.Lock()
	defer s.ioMu.Unlock()

	s.mu.Lock()
	s.record = persistedBilibiliSessionRecord{Cookies: make(map[string][]StoredCookie)}
	s.persisted = false
	path := s.storagePath
	s.mu.Unlock()

	if path != "" {
		if err := removeFileWithWindowsRetry(path); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	return nil
}

// CookieHeaderForURL returns the sanitized HTTP Cookie header for targetURL ONLY when
// shareurl.AllowsCredentials("bilibili", targetURL) permits credential transmission and the store holds
// an active authenticated Bilibili session (`SESSDATA`).
func (s *SessionStore) CookieHeaderForURL(targetURL string) string {
	if s == nil || !shareurl.AllowsCredentials("bilibili", targetURL) {
		return ""
	}
	s.mu.RLock()
	list := s.record.Cookies[scopeBilibili]
	s.mu.RUnlock()

	return formatBiliCookieHeaderForURL(list, targetURL)
}

// CookieHeader returns the sanitized HTTP Cookie header for primary Bilibili API requests (`https://api.bilibili.com/`).
func (s *SessionStore) CookieHeader() string {
	return s.CookieHeaderForURL("https://api.bilibili.com/")
}

// passportExitCredentials extracts the active authenticated Cookie header and `bili_jct` CSRF token
// strictly for best-effort server-side session invalidation at `https://passport.bilibili.com/login/exit/v2`
// during explicit Logout(), honoring credential scope, Secure, Domain, and Path attributes.
func (s *SessionStore) passportExitCredentials(targetURL string) (cookieHeader, csrfToken string) {
	if s == nil || shareurl.CredentialScope("bilibili", targetURL) != "passport.bilibili.com" {
		return "", ""
	}
	u, err := url.Parse(strings.TrimSpace(targetURL))
	if err != nil || u == nil || !strings.EqualFold(u.Scheme, "https") || !strings.EqualFold(u.Hostname(), "passport.bilibili.com") {
		return "", ""
	}
	reqHost := strings.ToLower(u.Hostname())
	reqPath := u.Path
	if reqPath == "" {
		reqPath = "/"
	}

	s.mu.RLock()
	list := s.record.Cookies[scopeBilibili]
	s.mu.RUnlock()

	active := filterNonExpiredBiliCookies(list)
	if !IsAuthenticatedBilibiliCookies(active) {
		return "", ""
	}

	type matchedCookie struct {
		cookie    StoredCookie
		pathLen   int
		exactHost bool
		domainLen int
		origIdx   int
	}
	matched := make([]matchedCookie, 0, len(active))
	for i, c := range active {
		if isBiliCookieTombstone(c.Value) || !isValidBiliCookieToken(c.Name, c.Value) {
			continue
		}
		// targetURL is verified https:// above, so c.Secure is satisfied.
		domOK, exactHost, domLen := biliCookieMatchesHost(c.Domain, reqHost)
		if !domOK {
			continue
		}
		cPath := c.Path
		if cPath == "" {
			cPath = "/"
		}
		if !biliCookieMatchesPath(cPath, reqPath) {
			continue
		}
		matched = append(matched, matchedCookie{
			cookie:    c,
			pathLen:   len(cPath),
			exactHost: exactHost,
			domainLen: domLen,
			origIdx:   i,
		})
	}
	if len(matched) == 0 {
		return "", ""
	}

	sort.SliceStable(matched, func(i, j int) bool {
		if matched[i].pathLen != matched[j].pathLen {
			return matched[i].pathLen > matched[j].pathLen
		}
		if matched[i].exactHost != matched[j].exactHost {
			return matched[i].exactHost
		}
		if matched[i].domainLen != matched[j].domainLen {
			return matched[i].domainLen > matched[j].domainLen
		}
		return matched[i].origIdx < matched[j].origIdx
	})

	seen := make(map[string]struct{}, len(matched))
	parts := make([]string, 0, len(matched))
	hasMatchedSessData := false
	for _, mc := range matched {
		c := mc.cookie
		if _, dup := seen[c.Name]; dup {
			continue
		}
		seen[c.Name] = struct{}{}
		if strings.EqualFold(c.Name, "SESSDATA") {
			hasMatchedSessData = true
		}
		if strings.EqualFold(c.Name, "bili_jct") && csrfToken == "" {
			csrfToken = c.Value
		}
		parts = append(parts, c.Name+"="+c.Value)
	}
	if !hasMatchedSessData || len(parts) == 0 || csrfToken == "" {
		return "", ""
	}
	return strings.Join(parts, "; "), csrfToken
}

// Info builds a non-sensitive summary of the current session (never exposing raw cookie values or refresh_token).
func (s *SessionStore) Info() AuthSessionInfo {
	info := AuthSessionInfo{
		Scopes:           []string{},
		CookieNames:      []string{},
		BrowserAvailable: true, // Native Passport HTTP API requires no local browser binary.
	}
	if s == nil {
		return info
	}

	s.mu.RLock()
	rec := s.record
	persisted := s.persisted
	s.mu.RUnlock()

	active := filterNonExpiredBiliCookies(rec.Cookies[scopeBilibili])
	if !IsAuthenticatedBilibiliCookies(active) {
		return info
	}

	info.LoggedIn = true
	info.PrimaryScope = scopeBilibili
	info.Scopes = []string{scopeBilibili}
	info.Persisted = persisted

	nameSet := make(map[string]struct{}, len(active))
	for _, c := range active {
		nameSet[c.Name] = struct{}{}
	}
	for name := range nameSet {
		info.CookieNames = append(info.CookieNames, name)
	}
	sort.Strings(info.CookieNames)

	if rec.User != nil {
		uCopy := *rec.User
		info.User = &uCopy
	}
	if rec.UpdatedAt > 0 {
		info.UpdatedAt = time.Unix(rec.UpdatedAt, 0).In(contract.ShanghaiZone).Format(contract.PublishTimeLayout)
	}
	return info
}

// ResolveBilibiliCookieHeader resolves the effective sanitized Cookie header for targetURL with priority:
// reqCookie -> SessionStore -> envCookie, strictly gated by shareurl.AllowsCredentials("bilibili", targetURL).
func ResolveBilibiliCookieHeader(targetURL, reqCookie string, store *SessionStore, envCookie string) string {
	if !shareurl.AllowsCredentials("bilibili", targetURL) {
		return ""
	}
	if hdr := parseBiliSafeCookies(reqCookie).format(); hdr != "" {
		return hdr
	}
	if store != nil {
		if hdr := store.CookieHeaderForURL(targetURL); hdr != "" {
			return hdr
		}
	}
	if hdr := parseBiliSafeCookies(envCookie).format(); hdr != "" {
		return hdr
	}
	return ""
}

// IsAuthenticatedBilibiliCookies reports whether cookies contain a non-empty, non-expired `.bilibili.com`
// `SESSDATA` authentication cookie. Guest cookies (`buvid3`, `buvid4`, `sid`, etc.) are never classified as logged in.
func IsAuthenticatedBilibiliCookies(cookies []StoredCookie) bool {
	return extractBiliSessDataValue(cookies) != ""
}

func formatBiliCookieHeaderForURL(list []StoredCookie, targetURL string) string {
	if !shareurl.AllowsCredentials("bilibili", targetURL) {
		return ""
	}
	u, err := url.Parse(strings.TrimSpace(targetURL))
	if err != nil || u == nil || u.Hostname() == "" {
		return ""
	}
	reqHost := strings.ToLower(u.Hostname())
	reqPath := u.Path
	if reqPath == "" {
		reqPath = "/"
	}
	isHTTPS := strings.EqualFold(u.Scheme, "https")

	active := filterNonExpiredBiliCookies(list)
	if !IsAuthenticatedBilibiliCookies(active) {
		return ""
	}

	type matchedCookie struct {
		cookie    StoredCookie
		pathLen   int
		exactHost bool
		domainLen int
		origIdx   int
	}
	matched := make([]matchedCookie, 0, len(active))
	for i, c := range active {
		if c.Secure && !isHTTPS {
			continue
		}
		if !isValidBiliCookieToken(c.Name, c.Value) {
			continue
		}
		domOK, exactHost, domLen := biliCookieMatchesHost(c.Domain, reqHost)
		if !domOK {
			continue
		}
		cPath := c.Path
		if cPath == "" {
			cPath = "/"
		}
		if !biliCookieMatchesPath(cPath, reqPath) {
			continue
		}
		matched = append(matched, matchedCookie{
			cookie:    c,
			pathLen:   len(cPath),
			exactHost: exactHost,
			domainLen: domLen,
			origIdx:   i,
		})
	}
	if len(matched) == 0 {
		return ""
	}

	sort.SliceStable(matched, func(i, j int) bool {
		if matched[i].pathLen != matched[j].pathLen {
			return matched[i].pathLen > matched[j].pathLen
		}
		if matched[i].exactHost != matched[j].exactHost {
			return matched[i].exactHost
		}
		if matched[i].domainLen != matched[j].domainLen {
			return matched[i].domainLen > matched[j].domainLen
		}
		return matched[i].origIdx < matched[j].origIdx
	})

	seenName := make(map[string]struct{}, len(matched))
	parts := make([]string, 0, len(matched))
	for _, mc := range matched {
		if _, dup := seenName[mc.cookie.Name]; dup {
			continue
		}
		seenName[mc.cookie.Name] = struct{}{}
		parts = append(parts, mc.cookie.Name+"="+mc.cookie.Value)
	}
	return strings.Join(parts, "; ")
}

func extractBiliSessDataValue(cookies []StoredCookie) string {
	now := float64(time.Now().Unix())
	for _, c := range cookies {
		if c.Expires > 0 && c.Expires < now {
			continue
		}
		if !isBiliAuthCookieDomain(c.Domain) || !isValidBiliCookiePath(c.Path) {
			continue
		}
		name := strings.TrimSpace(c.Name)
		val := unquoteCookieValue(c.Value)
		if val == "" || isBiliCookieTombstone(val) || !isValidBiliCookieToken(name, val) {
			continue
		}
		if strings.EqualFold(name, "SESSDATA") {
			return val
		}
	}
	return ""
}

func isBiliCookieDomain(domain string) bool {
	dom := strings.ToLower(strings.TrimSpace(domain))
	if dom == "" {
		return false
	}
	for i := 0; i < len(dom); i++ {
		ch := dom[i]
		isValidChar := (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '.' || ch == '-'
		if !isValidChar {
			return false
		}
	}
	if strings.Contains(dom, "..") || strings.HasSuffix(dom, ".") {
		return false
	}
	base := strings.TrimPrefix(dom, ".")
	if base == "" || strings.HasPrefix(base, "-") || strings.HasSuffix(base, "-") {
		return false
	}
	return base == scopeBilibili || strings.HasSuffix(base, "."+scopeBilibili)
}

func isBiliAuthCookieDomain(domain string) bool {
	if !isBiliCookieDomain(domain) {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(domain)) {
	case ".bilibili.com", "bilibili.com", "www.bilibili.com", "api.bilibili.com":
		return true
	default:
		return false
	}
}

func isValidBiliCookiePath(p string) bool {
	if p == "" {
		return true
	}
	if p[0] != '/' {
		return false
	}
	for i := 0; i < len(p); i++ {
		if p[i] < 0x21 || p[i] > 0x7e || p[i] == ';' {
			return false
		}
	}
	return true
}

func biliCookieMatchesHost(cookieDomain, reqHost string) (matched bool, exactHost bool, domainLen int) {
	dom := strings.ToLower(strings.TrimSpace(cookieDomain))
	host := strings.ToLower(strings.TrimSpace(reqHost))
	if dom == "" || host == "" {
		return false, false, 0
	}
	if strings.HasPrefix(dom, ".") {
		base := strings.TrimPrefix(dom, ".")
		if base == "" {
			return false, false, 0
		}
		if host == base || strings.HasSuffix(host, "."+base) {
			return true, false, len(base)
		}
		return false, false, 0
	}
	if host == dom {
		return true, true, len(dom)
	}
	return false, false, 0
}

func biliCookieMatchesPath(cookiePath, reqPath string) bool {
	cp := cookiePath
	if cp == "" {
		cp = "/"
	}
	rp := reqPath
	if rp == "" {
		rp = "/"
	}
	if rp == cp {
		return true
	}
	if !strings.HasPrefix(rp, cp) {
		return false
	}
	if strings.HasSuffix(cp, "/") {
		return true
	}
	return len(rp) > len(cp) && rp[len(cp)] == '/'
}

func filterNonExpiredBiliCookies(list []StoredCookie) []StoredCookie {
	if len(list) == 0 {
		return nil
	}
	now := float64(time.Now().Unix())
	out := make([]StoredCookie, 0, len(list))
	for _, c := range list {
		if c.Expires > 0 && c.Expires < now {
			continue
		}
		c.Value = unquoteCookieValue(c.Value)
		if isBiliCookieTombstone(c.Value) || !isBiliCookieDomain(c.Domain) || !isValidBiliCookiePath(c.Path) || !isValidBiliCookieToken(c.Name, c.Value) {
			continue
		}
		out = append(out, c)
	}
	return out
}

func sanitizeBiliStoredCookies(list []StoredCookie) []StoredCookie {
	if len(list) == 0 {
		return nil
	}
	seen := make(map[string]int, len(list))
	var clean []StoredCookie
	for _, c := range list {
		name := strings.TrimSpace(c.Name)
		val := unquoteCookieValue(c.Value)
		dom := strings.TrimSpace(c.Domain)
		p := strings.TrimSpace(c.Path)
		if name == "" || val == "" || isBiliCookieTombstone(val) || !isBiliCookieDomain(dom) {
			continue
		}
		if !isValidBiliCookieToken(name, val) {
			continue
		}
		if p == "" {
			p = "/"
		} else if !isValidBiliCookiePath(p) {
			continue
		}
		c.Name = name
		c.Value = val
		c.Domain = dom
		c.Path = p
		key := strings.ToLower(dom) + "|" + c.Path + "|" + name
		if idx, dup := seen[key]; dup {
			clean[idx] = c
		} else {
			seen[key] = len(clean)
			clean = append(clean, c)
		}
	}
	return clean
}

type biliSafeCookieJar struct {
	order  []string
	values map[string]string
}

func (j *biliSafeCookieJar) findMatchingKey(k string) string {
	if _, ok := j.values[k]; ok {
		return k
	}
	if strings.EqualFold(k, "SESSDATA") {
		for existing := range j.values {
			if strings.EqualFold(existing, "SESSDATA") {
				return existing
			}
		}
	}
	return ""
}

func (j *biliSafeCookieJar) deleteMatchingKey(k string) {
	if existing := j.findMatchingKey(k); existing != "" {
		delete(j.values, existing)
	}
	for existing := range j.values {
		if strings.EqualFold(existing, k) {
			delete(j.values, existing)
		}
	}
}

func parseBiliSafeCookies(raw string) *biliSafeCookieJar {
	j := &biliSafeCookieJar{values: make(map[string]string)}
	raw = strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || r == 0 {
			return -1
		}
		return r
	}, raw)
	for _, part := range strings.Split(raw, ";") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		eq := strings.IndexByte(part, '=')
		if eq <= 0 {
			continue
		}
		k := strings.TrimSpace(part[:eq])
		if !isValidBiliCookieName(k) {
			continue
		}
		v := unquoteCookieValue(part[eq+1:])
		if isBiliCookieTombstone(v) {
			j.deleteMatchingKey(k)
			continue
		}
		if !isValidBiliCookieToken(k, v) {
			continue
		}
		if existing := j.findMatchingKey(k); existing != "" && existing != k {
			delete(j.values, existing)
		}
		if _, exists := j.values[k]; !exists {
			j.order = append(j.order, k)
		}
		j.values[k] = v
	}
	return j
}

func (j *biliSafeCookieJar) format() string {
	if j == nil || len(j.order) == 0 {
		return ""
	}
	seen := make(map[string]struct{}, len(j.order))
	parts := make([]string, 0, len(j.order))
	for _, k := range j.order {
		if _, dup := seen[k]; dup {
			continue
		}
		if v := j.values[k]; v != "" {
			seen[k] = struct{}{}
			parts = append(parts, k+"="+v)
		}
	}
	return strings.Join(parts, "; ")
}

func unquoteCookieValue(raw string) string {
	v := strings.TrimSpace(raw)
	if len(v) >= 2 && v[0] == '"' && v[len(v)-1] == '"' {
		return v[1 : len(v)-1]
	}
	return v
}

func isBiliCookieTombstone(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "", "deleted", "null":
		return true
	default:
		return false
	}
}

func isRFC6265CookieNameByte(b byte) bool {
	if b < 0x21 || b > 0x7e {
		return false
	}
	switch b {
	case '(', ')', '<', '>', '@', ',', ';', ':', '\\', '"', '/', '[', ']', '?', '=', '{', '}':
		return false
	default:
		return true
	}
}

func isRFC6265CookieOctet(b byte) bool {
	if b < 0x21 || b > 0x7e {
		return false
	}
	switch b {
	case '"', ',', ';', '\\':
		return false
	default:
		return true
	}
}

func isValidBiliCookieName(k string) bool {
	if k == "" {
		return false
	}
	for i := 0; i < len(k); i++ {
		if !isRFC6265CookieNameByte(k[i]) {
			return false
		}
	}
	return true
}

func isValidBiliCookieToken(k, v string) bool {
	if !isValidBiliCookieName(k) || v == "" {
		return false
	}
	for i := 0; i < len(v); i++ {
		if !isRFC6265CookieOctet(v[i]) {
			return false
		}
	}
	return true
}

func sanitizeSingleLineToken(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 0x21 || s[i] > 0x7e {
			return ""
		}
	}
	return s
}

func writeRestrictedBiliSessionFile(targetPath string, rec persistedBilibiliSessionRecord) error {
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create session directory: %w", err)
	}
	data, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return err
	}
	tmpFile, err := os.CreateTemp(dir, ".web_session_*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmpFile.Name()
	cleanupTmp := func() {
		_ = tmpFile.Close()
		_ = os.Remove(tmpName)
	}
	if err := tmpFile.Chmod(0o600); err != nil {
		cleanupTmp()
		return err
	}
	if _, err := tmpFile.Write(data); err != nil {
		cleanupTmp()
		return err
	}
	if err := tmpFile.Sync(); err != nil {
		cleanupTmp()
		return err
	}
	if err := tmpFile.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := renameFileWithWindowsRetry(tmpName, targetPath); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	_ = os.Chmod(targetPath, 0o600)
	return nil
}

func renameFileWithWindowsRetry(src, dst string) error {
	err := os.Rename(src, dst)
	if err == nil || runtime.GOOS != "windows" {
		return err
	}
	for attempt := 1; attempt <= 4; attempt++ {
		time.Sleep(time.Duration(attempt) * 20 * time.Millisecond)
		if err = os.Rename(src, dst); err == nil {
			return nil
		}
	}
	return err
}

func removeFileWithWindowsRetry(path string) error {
	err := os.Remove(path)
	if err == nil || os.IsNotExist(err) || runtime.GOOS != "windows" {
		return err
	}
	for attempt := 1; attempt <= 4; attempt++ {
		time.Sleep(time.Duration(attempt) * 20 * time.Millisecond)
		if err = os.Remove(path); err == nil || os.IsNotExist(err) {
			return err
		}
	}
	return err
}
