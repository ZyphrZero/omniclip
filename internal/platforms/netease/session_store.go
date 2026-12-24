package netease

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
	scopeNetease               = "music.163.com"
	neteaseSessionFileName     = "web_session.json"
	maxNeteaseSessionFileBytes = 1 << 20 // 1 MiB safety limit on persisted session JSON
)

// StoredCookie represents a sanitized NetEase Cloud Music cookie persisted with 0600 permissions.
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

// AuthUserSummary carries non-sensitive display metadata for the authenticated NetEase Cloud Music account.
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

// persistedNeteaseSessionRecord is stored on disk with 0600 permissions inside a 0700 restricted config directory.
type persistedNeteaseSessionRecord struct {
	PrimaryScope string                    `json:"primary_scope"`
	Cookies      map[string][]StoredCookie `json:"cookies"` // keyed by scopeNetease ("music.163.com")
	User         *AuthUserSummary          `json:"user,omitempty"`
	UpdatedAt    int64                     `json:"updated_at"`
}

// SessionStore manages hot in-memory NetEase Cloud Music credentials backed by atomic 0600 file persistence.
type SessionStore struct {
	ioMu        sync.Mutex // serializes disk + memory transactions across Save/Clear/loadFromDisk
	mu          sync.RWMutex
	storagePath string
	record      persistedNeteaseSessionRecord
	persisted   bool
}

// DefaultSessionDir returns the restricted user-local directory for persisted NetEase sessions
// (never defaulting inside the Git repository).
func DefaultSessionDir() string {
	if envDir := strings.TrimSpace(os.Getenv("NETEASE_SESSION_DIR")); envDir != "" {
		return envDir
	}
	if cfgDir, err := os.UserConfigDir(); err == nil && strings.TrimSpace(cfgDir) != "" {
		return filepath.Join(cfgDir, "omniclip", "netease")
	}
	return filepath.Join(os.TempDir(), "omniclip_sessions", "netease")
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
		storagePath: filepath.Join(dir, neteaseSessionFileName),
		record: persistedNeteaseSessionRecord{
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
		return errors.New("netease: session file must be a regular non-symlink file")
	}
	if info.Size() > maxNeteaseSessionFileBytes {
		return errors.New("netease: session file exceeds 1 MiB safety limit")
	}

	f, err := os.Open(s.storagePath)
	if err != nil {
		return err
	}
	raw, readErr := io.ReadAll(io.LimitReader(f, maxNeteaseSessionFileBytes+1))
	_ = f.Close()
	if readErr != nil {
		return readErr
	}
	if int64(len(raw)) > maxNeteaseSessionFileBytes {
		return errors.New("netease: session file exceeds 1 MiB safety limit")
	}

	var rec persistedNeteaseSessionRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return err
	}
	cleaned := sanitizeNeteaseStoredCookies(rec.Cookies[scopeNetease])
	if !IsAuthenticatedNeteaseCookies(cleaned) {
		return nil
	}
	rec.PrimaryScope = scopeNetease
	rec.Cookies = map[string][]StoredCookie{
		scopeNetease: cleaned,
	}
	if rec.User != nil && rec.User.Avatar != "" {
		rec.User.Avatar = upgradeHTTPS(rec.User.Avatar)
	}

	s.mu.Lock()
	s.record = rec
	s.persisted = true
	s.mu.Unlock()
	return nil
}

// Save atomically updates the hot in-memory session and writes it to the restricted 0600 disk file.
// It rejects cookie sets that do not contain a real authenticated `MUSIC_U` cookie.
func (s *SessionStore) Save(rawCookies []StoredCookie, user *AuthUserSummary) error {
	if s == nil {
		return nil
	}
	cleaned := sanitizeNeteaseStoredCookies(rawCookies)
	if !IsAuthenticatedNeteaseCookies(cleaned) {
		return errors.New("netease: refusing to persist unauthenticated cookie set (missing MUSIC_U)")
	}

	var normUser *AuthUserSummary
	if user != nil && (strings.TrimSpace(user.UserID) != "" || strings.TrimSpace(user.Nickname) != "" || strings.TrimSpace(user.Avatar) != "") {
		normUser = &AuthUserSummary{
			UserID:   strings.TrimSpace(user.UserID),
			Nickname: strings.TrimSpace(user.Nickname),
			Avatar:   upgradeHTTPS(user.Avatar),
		}
	}

	s.ioMu.Lock()
	defer s.ioMu.Unlock()

	rec := persistedNeteaseSessionRecord{
		PrimaryScope: scopeNetease,
		Cookies: map[string][]StoredCookie{
			scopeNetease: cleaned,
		},
		User:      normUser,
		UpdatedAt: time.Now().Unix(),
	}

	var persistErr error
	persistedOK := false
	if s.storagePath != "" {
		if err := writeRestrictedNeteaseSessionFile(s.storagePath, rec); err != nil {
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
	s.record = persistedNeteaseSessionRecord{Cookies: make(map[string][]StoredCookie)}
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
// shareurl.AllowsCredentials("netease", targetURL) permits credential transmission and the store holds
// an active authenticated NetEase session (`MUSIC_U`).
func (s *SessionStore) CookieHeaderForURL(targetURL string) string {
	if s == nil || !shareurl.AllowsCredentials("netease", targetURL) {
		return ""
	}
	s.mu.RLock()
	list := s.record.Cookies[scopeNetease]
	s.mu.RUnlock()

	return formatNeteaseCookieHeaderForURL(list, targetURL)
}

// CookieHeader returns the sanitized HTTP Cookie header for primary NetEase API requests.
func (s *SessionStore) CookieHeader() string {
	return s.CookieHeaderForURL(defaultAPIBaseURL + "/")
}

// Info builds a non-sensitive summary of the current session (never exposing raw cookie values).
func (s *SessionStore) Info() AuthSessionInfo {
	info := AuthSessionInfo{
		Scopes:           []string{},
		CookieNames:      []string{},
		BrowserAvailable: true, // Native EAPI HTTP interface requires no local browser binary.
	}
	if s == nil {
		return info
	}

	s.mu.RLock()
	rec := s.record
	persisted := s.persisted
	s.mu.RUnlock()

	active := filterNonExpiredNeteaseCookies(rec.Cookies[scopeNetease])
	if !IsAuthenticatedNeteaseCookies(active) {
		return info
	}

	info.LoggedIn = true
	info.PrimaryScope = scopeNetease
	info.Scopes = []string{scopeNetease}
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

// ResolveNeteaseCookieHeader resolves the effective sanitized Cookie header for targetURL with priority:
// reqCookie -> SessionStore -> envCookie, strictly gated by shareurl.AllowsCredentials("netease", targetURL).
// When no credential source is present on an authorized NetEase endpoint, it returns the baseline anonymous
// client cookie (`os=pc; appver=8.9.75`).
func ResolveNeteaseCookieHeader(targetURL, reqCookie string, store *SessionStore, envCookie string) string {
	if !shareurl.AllowsCredentials("netease", targetURL) {
		return ""
	}
	if hdr := formatNeteaseRawCookieInput(reqCookie); hdr != "" {
		return ensureNeteaseClientDefaults(hdr)
	}
	if store != nil {
		if hdr := store.CookieHeaderForURL(targetURL); hdr != "" {
			return ensureNeteaseClientDefaults(hdr)
		}
	}
	if hdr := formatNeteaseRawCookieInput(envCookie); hdr != "" {
		return ensureNeteaseClientDefaults(hdr)
	}
	return "os=pc; appver=8.9.75"
}

// IsAuthenticatedNeteaseCookies reports whether cookies contain a non-empty, non-expired `MUSIC_U`
// authentication cookie on an authorized NetEase domain. Guest tokens (`MUSIC_A`, `NMTID`, `__csrf`)
// alone are never classified as logged in.
func IsAuthenticatedNeteaseCookies(cookies []StoredCookie) bool {
	return extractNeteaseMusicUValue(cookies) != ""
}

func formatNeteaseCookieHeaderForURL(list []StoredCookie, targetURL string) string {
	if !shareurl.AllowsCredentials("netease", targetURL) {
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

	active := filterNonExpiredNeteaseCookies(list)
	if !IsAuthenticatedNeteaseCookies(active) {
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
		if !isValidNeteaseCookieToken(c.Name, c.Value) {
			continue
		}
		domOK, exactHost, domLen := neteaseCookieMatchesHost(c.Domain, reqHost)
		if !domOK {
			continue
		}
		cPath := c.Path
		if cPath == "" {
			cPath = "/"
		}
		if !neteaseCookieMatchesPath(cPath, reqPath) {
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
	hasMusicU := false
	for _, mc := range matched {
		if _, dup := seenName[mc.cookie.Name]; dup {
			continue
		}
		seenName[mc.cookie.Name] = struct{}{}
		if strings.EqualFold(mc.cookie.Name, "MUSIC_U") {
			hasMusicU = true
		}
		parts = append(parts, mc.cookie.Name+"="+mc.cookie.Value)
	}
	if !hasMusicU || len(parts) == 0 {
		return ""
	}
	return strings.Join(parts, "; ")
}

func extractNeteaseMusicUValue(cookies []StoredCookie) string {
	now := float64(time.Now().Unix())
	for _, c := range cookies {
		if c.Expires > 0 && c.Expires < now {
			continue
		}
		if !isNeteaseAuthCookieDomain(c.Domain) || !isValidNeteaseCookiePath(c.Path) {
			continue
		}
		name := strings.TrimSpace(c.Name)
		val := unquoteCookieValue(c.Value)
		if val == "" || isNeteaseCookieTombstone(val) || !isValidNeteaseCookieToken(name, val) {
			continue
		}
		if strings.EqualFold(name, "MUSIC_U") {
			return val
		}
	}
	return ""
}

func isNeteaseCookieDomain(domain string) bool {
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
	return base == "163.com" || base == scopeNetease || strings.HasSuffix(base, "."+scopeNetease)
}

func isNeteaseAuthCookieDomain(domain string) bool {
	if !isNeteaseCookieDomain(domain) {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(domain)) {
	case ".163.com", "163.com", ".music.163.com", "music.163.com", "y.music.163.com", "interface3.music.163.com":
		return true
	default:
		return false
	}
}

func isValidNeteaseCookiePath(p string) bool {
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

func neteaseCookieMatchesHost(cookieDomain, reqHost string) (matched bool, exactHost bool, domainLen int) {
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

func neteaseCookieMatchesPath(cookiePath, reqPath string) bool {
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

func filterNonExpiredNeteaseCookies(list []StoredCookie) []StoredCookie {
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
		if isNeteaseCookieTombstone(c.Value) || !isNeteaseCookieDomain(c.Domain) || !isValidNeteaseCookiePath(c.Path) || !isValidNeteaseCookieToken(c.Name, c.Value) {
			continue
		}
		out = append(out, c)
	}
	return out
}

func sanitizeNeteaseStoredCookies(list []StoredCookie) []StoredCookie {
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
		if name == "" || val == "" || isNeteaseCookieTombstone(val) || !isNeteaseCookieDomain(dom) {
			continue
		}
		if !isValidNeteaseCookieToken(name, val) {
			continue
		}
		if p == "" {
			p = "/"
		} else if !isValidNeteaseCookiePath(p) {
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

// formatNeteaseRawCookieInput accepts either a bare MUSIC_U value or a semicolon-separated Cookie string
// and returns a sanitized RFC 6265 Cookie header (without trailing client defaults).
func formatNeteaseRawCookieInput(raw string) string {
	raw = strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || r == 0 {
			return -1
		}
		return r
	}, strings.TrimSpace(raw))
	if raw == "" {
		return ""
	}

	// Support passing a bare MUSIC_U token value directly.
	if !strings.Contains(raw, "=") {
		val := unquoteCookieValue(raw)
		if isNeteaseCookieTombstone(val) || !isValidNeteaseCookieToken("MUSIC_U", val) {
			return ""
		}
		return "MUSIC_U=" + val
	}

	order := make([]string, 0, 8)
	values := make(map[string]string, 8)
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
		if !isValidNeteaseCookieName(k) {
			continue
		}
		v := unquoteCookieValue(part[eq+1:])
		if isNeteaseCookieTombstone(v) {
			for existing := range values {
				if strings.EqualFold(existing, k) {
					delete(values, existing)
				}
			}
			continue
		}
		if !isValidNeteaseCookieToken(k, v) {
			continue
		}
		if strings.EqualFold(k, "MUSIC_U") {
			for existing := range values {
				if strings.EqualFold(existing, "MUSIC_U") && existing != k {
					delete(values, existing)
				}
			}
		}
		if _, exists := values[k]; !exists {
			order = append(order, k)
		}
		values[k] = v
	}

	seen := make(map[string]struct{}, len(order))
	parts := make([]string, 0, len(order))
	for _, k := range order {
		if _, dup := seen[k]; dup {
			continue
		}
		if v := values[k]; v != "" {
			seen[k] = struct{}{}
			parts = append(parts, k+"="+v)
		}
	}
	return strings.Join(parts, "; ")
}

func ensureNeteaseClientDefaults(cookieHeader string) string {
	var hasOS, hasAppVer bool
	parts := make([]string, 0, 8)
	for _, part := range strings.Split(cookieHeader, ";") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		if eq := strings.IndexByte(part, '='); eq > 0 {
			key := strings.ToLower(strings.TrimSpace(part[:eq]))
			switch key {
			case "os":
				hasOS = true
			case "appver":
				hasAppVer = true
			}
		}
		parts = append(parts, part)
	}
	if !hasOS {
		parts = append(parts, "os=pc")
	}
	if !hasAppVer {
		parts = append(parts, "appver=8.9.75")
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

func isNeteaseCookieTombstone(v string) bool {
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

func isValidNeteaseCookieName(k string) bool {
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

func isValidNeteaseCookieToken(k, v string) bool {
	if !isValidNeteaseCookieName(k) || v == "" {
		return false
	}
	for i := 0; i < len(v); i++ {
		if !isRFC6265CookieOctet(v[i]) {
			return false
		}
	}
	return true
}

func writeRestrictedNeteaseSessionFile(targetPath string, rec persistedNeteaseSessionRecord) error {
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
