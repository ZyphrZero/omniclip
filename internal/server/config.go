// Package server implements the HTTP service, middleware chain (panic recovery, structured slog,
// CORS, IP token-bucket rate limiting, optional X-API-Key authentication), and modern /api/v1/* REST routes.
package server

import (
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/ZyphrZero/omniclip/internal/platforms/bilibili"
)

// DefaultMaxParseBodyBytes is the default 4 MiB body limit for POST /api/v1/parse* endpoints
// (accommodating client WebView pre-extracted initial_state and multi-page comments_data JSON payloads).
const DefaultMaxParseBodyBytes int64 = 4 << 20

// Config holds runtime HTTP server, security, rate-limit, and proxy configuration.
type Config struct {
	// Addr is the TCP listen address (env: PORT or LISTEN_ADDR, default ":8080").
	Addr string
	// APIKey enables X-API-Key authentication when non-empty (env: API_KEY).
	APIKey string
	// ParseTimeout bounds single-request platform parsing time (env: PARSE_TIMEOUT_SEC, default 25s).
	ParseTimeout time.Duration
	// AuthTimeout bounds single QR-code creation or status polling time (env: AUTH_TIMEOUT_SEC, default 30s).
	AuthTimeout time.Duration
	// ProxyTimeout bounds single-request media streaming time (env: PROXY_TIMEOUT_SEC, default 300s).
	ProxyTimeout time.Duration
	// MaxParseBodyBytes caps POST body size on parse and Bilibili download create/resume endpoints (env: MAX_PARSE_BODY_BYTES, default 4 MiB).
	MaxParseBodyBytes int64
	// RateLimitRPS sets per-IP token refill rate per second; <= 0 disables rate limiting (env: RATE_LIMIT_RPS, default 30).
	RateLimitRPS float64
	// RateLimitBurst sets per-IP maximum token burst (env: RATE_LIMIT_BURST, default 60).
	RateLimitBurst int
	// TrustProxyHeaders controls whether X-Forwarded-For / X-Real-IP are trusted for client IP extraction (env: TRUST_PROXY_HEADERS, default false; defaults to true on Vercel).
	TrustProxyHeaders bool
	// ProxyWhitelistFile optionally points to download_whitelist.txt to restrict proxy target domains (env: PROXY_WHITELIST_FILE).
	ProxyWhitelistFile string
	// ProxyAllowedSuffixes optionally specifies comma-separated domain suffixes allowed by the proxy (env: PROXY_ALLOWED_SUFFIXES).
	ProxyAllowedSuffixes []string
	// BrowserBin sets a global fallback local headless-shell/Chrome binary path (env: BROWSER_BIN).
	BrowserBin string
	// BrowserCDPURL sets a global fallback external lightweight CDP endpoint URL (env: BROWSER_CDP_URL).
	BrowserCDPURL string
	// XHSSessionDir overrides the restricted local directory for persisted Xiaohongshu Web sessions (env: XHS_SESSION_DIR).
	XHSSessionDir string
	// XHSBrowserBin overrides the local headless-shell/Chrome binary path for Xiaohongshu Web QR login (env: XHS_BROWSER_BIN, fallback: BROWSER_BIN).
	XHSBrowserBin string
	// XHSBrowserProxy controls headless Chrome proxy mode: ""/"direct" (default: --no-proxy-server), "system", or explicit proxy URL (env: XHS_BROWSER_PROXY).
	XHSBrowserProxy string
	// XHSBrowserCDPURL overrides the external lightweight CDP endpoint URL for Xiaohongshu (env: XHS_CDP_URL, fallback: BROWSER_CDP_URL).
	XHSBrowserCDPURL string
	// DouyinSessionDir overrides the restricted local directory for persisted Douyin Web sessions (env: DOUYIN_SESSION_DIR).
	DouyinSessionDir string
	// DouyinBrowserBin overrides the local headless-shell/Chrome binary path for Douyin Web QR login and comment fetching (env: DOUYIN_BROWSER_BIN, fallback: BROWSER_BIN).
	DouyinBrowserBin string
	// DouyinBrowserProxy controls headless Chrome proxy mode for Douyin: ""/"direct" (default: --no-proxy-server), "system", or explicit proxy URL (env: DOUYIN_BROWSER_PROXY).
	DouyinBrowserProxy string
	// DouyinBrowserCDPURL overrides the external lightweight CDP endpoint URL for Douyin (env: DOUYIN_CDP_URL, fallback: BROWSER_CDP_URL).
	DouyinBrowserCDPURL string
	// BilibiliSessionDir overrides the restricted local directory for persisted Bilibili Web sessions (env: BILIBILI_SESSION_DIR).
	BilibiliSessionDir string
	// NeteaseSessionDir overrides the restricted local directory for persisted NetEase Cloud Music sessions (env: NETEASE_SESSION_DIR).
	NeteaseSessionDir string
	// BilibiliDownloadDir sets the jailed root directory for server-side Bilibili downloads
	// (env: BILIBILI_DOWNLOAD_DIR, default ".downloads/bilibili"; disabled by default on Vercel read-only filesystems;
	// set to "" or "off"/"false"/"none"/"disabled" to disable).
	BilibiliDownloadDir string
	// BilibiliDownloadConcurrency bounds simultaneous active Bilibili download tasks (env: BILIBILI_DOWNLOAD_CONCURRENCY, default 2, clamp 1..8).
	BilibiliDownloadConcurrency int
	// BilibiliDownloadThreads sets default Range worker threads per file (env: BILIBILI_DOWNLOAD_THREADS, default 4, clamp 1..10).
	BilibiliDownloadThreads int
	// BilibiliDownloadChunkMB sets Range chunk size in MiB (env: BILIBILI_DOWNLOAD_CHUNK_MB, default 4, clamp 1..32).
	BilibiliDownloadChunkMB int
	// BilibiliDownloadMergeConcurrency bounds simultaneous FFmpeg/fMP4 mux jobs (env: BILIBILI_DOWNLOAD_MERGE_CONCURRENCY, default 1, clamp 1..4).
	BilibiliDownloadMergeConcurrency int
	// BilibiliDownloadSpeedLimitKB sets default per-task speed limit in KB/s; 0 means unlimited (env: BILIBILI_DOWNLOAD_SPEED_LIMIT_KB, default 0).
	BilibiliDownloadSpeedLimitKB int64
	// BilibiliDownloadFilenameTemplate overrides the default output filename template; empty delegates to assets.DefaultFilenameTemplate (env: BILIBILI_DOWNLOAD_FILENAME_TEMPLATE).
	BilibiliDownloadFilenameTemplate string
	// BilibiliDownloadCDNMirrorFallback enables Layer 2 official UPOS CDN mirror fallback; nil defaults to true (env: BILIBILI_DOWNLOAD_CDN_MIRROR_FALLBACK, default true).
	BilibiliDownloadCDNMirrorFallback *bool
	// FFmpegPath optionally specifies an explicit ffmpeg executable path; empty auto-detects from PATH (env: FFMPEG_PATH).
	FFmpegPath string
	// TwitterProxy controls outbound proxy for X (Twitter) API and media CDN requests:
	// ""/"direct"/"off" (direct), "system" (default in ConfigFromEnv: honor HTTPS_PROXY/HTTP_PROXY/ALL_PROXY),
	// or explicit http(s)/socks5 proxy URL (env: TWITTER_PROXY or X_PROXY).
	TwitterProxy string
}

// ConfigFromEnv loads server configuration from environment variables with production-safe defaults.
func ConfigFromEnv() Config {
	addr := strings.TrimSpace(os.Getenv("LISTEN_ADDR"))
	if addr == "" {
		addr = strings.TrimSpace(os.Getenv("ADDR"))
	}
	if addr == "" {
		port := strings.TrimSpace(os.Getenv("PORT"))
		if port == "" {
			port = "8080"
		}
		if strings.Contains(port, ":") {
			addr = port
		} else {
			addr = ":" + port
		}
	}

	onVercel := isVercelRuntime()

	parseTimeout := envDurationSeconds("PARSE_TIMEOUT_SEC", 25*time.Second)
	authTimeout := envDurationSeconds("AUTH_TIMEOUT_SEC", 30*time.Second)
	proxyTimeout := envDurationSeconds("PROXY_TIMEOUT_SEC", 300*time.Second)
	maxParseBody := envInt64("MAX_PARSE_BODY_BYTES", DefaultMaxParseBodyBytes)
	if maxParseBody <= 0 {
		maxParseBody = DefaultMaxParseBodyBytes
	}
	rps := envFloat("RATE_LIMIT_RPS", 30.0)
	burst := envInt("RATE_LIMIT_BURST", 60)
	trustProxy := envBool("TRUST_PROXY_HEADERS", onVercel)

	var suffixes []string
	if rawSuffixes := strings.TrimSpace(os.Getenv("PROXY_ALLOWED_SUFFIXES")); rawSuffixes != "" {
		for _, part := range strings.Split(rawSuffixes, ",") {
			if s := strings.TrimSpace(part); s != "" {
				suffixes = append(suffixes, s)
			}
		}
	}

	biliDownloadDir := bilibili.DefaultDownloadDir
	if onVercel {
		// Vercel deployment directories are read-only; disable disk-backed downloads unless explicitly configured.
		biliDownloadDir = ""
	}
	if rawDir, ok := os.LookupEnv("BILIBILI_DOWNLOAD_DIR"); ok {
		trimmedDir := strings.TrimSpace(rawDir)
		if isBilibiliDownloadDisabledToken(trimmedDir) {
			biliDownloadDir = ""
		} else {
			biliDownloadDir = trimmedDir
		}
	}

	xhsSessionDir := strings.TrimSpace(os.Getenv("XHS_SESSION_DIR"))
	douyinSessionDir := strings.TrimSpace(os.Getenv("DOUYIN_SESSION_DIR"))
	bilibiliSessionDir := strings.TrimSpace(os.Getenv("BILIBILI_SESSION_DIR"))
	neteaseSessionDir := strings.TrimSpace(os.Getenv("NETEASE_SESSION_DIR"))
	if onVercel {
		// Vercel only guarantees writable ephemeral storage under os.TempDir() (/tmp).
		if xhsSessionDir == "" {
			xhsSessionDir = filepath.Join(os.TempDir(), "omniclip_sessions", "xiaohongshu")
		}
		if douyinSessionDir == "" {
			douyinSessionDir = filepath.Join(os.TempDir(), "omniclip_sessions", "douyin")
		}
		if bilibiliSessionDir == "" {
			bilibiliSessionDir = filepath.Join(os.TempDir(), "omniclip_sessions", "bilibili")
		}
		if neteaseSessionDir == "" {
			neteaseSessionDir = filepath.Join(os.TempDir(), "omniclip_sessions", "netease")
		}
	}
	biliDownloadConcurrency := clampInt(
		envInt("BILIBILI_DOWNLOAD_CONCURRENCY", bilibili.DefaultDownloadMaxConcurrency),
		bilibili.MinDownloadConcurrency,
		bilibili.MaxDownloadConcurrency,
	)
	biliDownloadThreads := clampInt(
		envInt("BILIBILI_DOWNLOAD_THREADS", bilibili.DefaultDownloadThreads),
		bilibili.MinDownloadThreads,
		bilibili.MaxDownloadThreads,
	)
	biliDownloadChunkMB := clampInt(
		envInt("BILIBILI_DOWNLOAD_CHUNK_MB", bilibili.DefaultDownloadChunkSizeMB),
		bilibili.MinDownloadChunkSizeMB,
		bilibili.MaxDownloadChunkSizeMB,
	)
	biliDownloadMergeConcurrency := clampInt(
		envInt("BILIBILI_DOWNLOAD_MERGE_CONCURRENCY", bilibili.DefaultDownloadMergeConcurrency),
		bilibili.MinDownloadMergeConcurrency,
		bilibili.MaxDownloadMergeConcurrency,
	)
	biliDownloadSpeedLimitKB := envInt64("BILIBILI_DOWNLOAD_SPEED_LIMIT_KB", 0)
	if biliDownloadSpeedLimitKB < 0 {
		biliDownloadSpeedLimitKB = 0
	}
	biliDownloadCDNMirror := envBool("BILIBILI_DOWNLOAD_CDN_MIRROR_FALLBACK", true)
	twitterProxy := strings.TrimSpace(os.Getenv("TWITTER_PROXY"))
	if twitterProxy == "" {
		twitterProxy = strings.TrimSpace(os.Getenv("X_PROXY"))
	}
	if twitterProxy == "" {
		twitterProxy = "system"
	}

	browserBin := strings.TrimSpace(os.Getenv("BROWSER_BIN"))
	browserCDPURL := strings.TrimSpace(os.Getenv("BROWSER_CDP_URL"))
	xhsBrowserBin := strings.TrimSpace(os.Getenv("XHS_BROWSER_BIN"))
	if xhsBrowserBin == "" {
		xhsBrowserBin = browserBin
	}
	xhsBrowserCDPURL := strings.TrimSpace(os.Getenv("XHS_CDP_URL"))
	if xhsBrowserCDPURL == "" {
		xhsBrowserCDPURL = browserCDPURL
	}
	douyinBrowserBin := strings.TrimSpace(os.Getenv("DOUYIN_BROWSER_BIN"))
	if douyinBrowserBin == "" {
		douyinBrowserBin = browserBin
	}
	douyinBrowserCDPURL := strings.TrimSpace(os.Getenv("DOUYIN_CDP_URL"))
	if douyinBrowserCDPURL == "" {
		douyinBrowserCDPURL = browserCDPURL
	}

	return Config{
		Addr:                              addr,
		APIKey:                            strings.TrimSpace(os.Getenv("API_KEY")),
		ParseTimeout:                      parseTimeout,
		AuthTimeout:                       authTimeout,
		ProxyTimeout:                      proxyTimeout,
		MaxParseBodyBytes:                 maxParseBody,
		RateLimitRPS:                      rps,
		RateLimitBurst:                    burst,
		TrustProxyHeaders:                 trustProxy,
		ProxyWhitelistFile:                strings.TrimSpace(os.Getenv("PROXY_WHITELIST_FILE")),
		ProxyAllowedSuffixes:              suffixes,
		BrowserBin:                        browserBin,
		BrowserCDPURL:                     browserCDPURL,
		XHSSessionDir:                     xhsSessionDir,
		XHSBrowserBin:                     xhsBrowserBin,
		XHSBrowserProxy:                   strings.TrimSpace(os.Getenv("XHS_BROWSER_PROXY")),
		XHSBrowserCDPURL:                  xhsBrowserCDPURL,
		DouyinSessionDir:                  douyinSessionDir,
		DouyinBrowserBin:                  douyinBrowserBin,
		DouyinBrowserProxy:                strings.TrimSpace(os.Getenv("DOUYIN_BROWSER_PROXY")),
		DouyinBrowserCDPURL:               douyinBrowserCDPURL,
		BilibiliSessionDir:                bilibiliSessionDir,
		NeteaseSessionDir:                 neteaseSessionDir,
		BilibiliDownloadDir:               biliDownloadDir,
		BilibiliDownloadConcurrency:       biliDownloadConcurrency,
		BilibiliDownloadThreads:           biliDownloadThreads,
		BilibiliDownloadChunkMB:           biliDownloadChunkMB,
		BilibiliDownloadMergeConcurrency:  biliDownloadMergeConcurrency,
		BilibiliDownloadSpeedLimitKB:      biliDownloadSpeedLimitKB,
		BilibiliDownloadFilenameTemplate:  strings.TrimSpace(os.Getenv("BILIBILI_DOWNLOAD_FILENAME_TEMPLATE")),
		BilibiliDownloadCDNMirrorFallback: &biliDownloadCDNMirror,
		FFmpegPath:                        strings.TrimSpace(os.Getenv("FFMPEG_PATH")),
		TwitterProxy:                      twitterProxy,
	}
}

// BilibiliDownloadConfig converts server Config download fields into a bilibili.DownloadConfig.
func (c Config) BilibiliDownloadConfig(logger *slog.Logger) bilibili.DownloadConfig {
	var cdnMirror *bool
	if c.BilibiliDownloadCDNMirrorFallback != nil {
		v := *c.BilibiliDownloadCDNMirrorFallback
		cdnMirror = &v
	}
	return bilibili.DownloadConfig{
		DownloadDir:             strings.TrimSpace(c.BilibiliDownloadDir),
		MaxConcurrency:          c.BilibiliDownloadConcurrency,
		DefaultThreads:          c.BilibiliDownloadThreads,
		ChunkSizeMB:             c.BilibiliDownloadChunkMB,
		MergeConcurrency:        c.BilibiliDownloadMergeConcurrency,
		SpeedLimitKB:            c.BilibiliDownloadSpeedLimitKB,
		DefaultFilenameTemplate: strings.TrimSpace(c.BilibiliDownloadFilenameTemplate),
		FFmpegPath:              strings.TrimSpace(c.FFmpegPath),
		CDNMirrorFallback:       cdnMirror,
		Logger:                  logger,
	}
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func envInt64(key string, fallback int64) int64 {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	v, err := strconv.ParseInt(raw, 10, 64)
	if err != nil {
		return fallback
	}
	return v
}

func envDurationSeconds(key string, fallback time.Duration) time.Duration {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	if sec, err := strconv.Atoi(raw); err == nil && sec > 0 {
		return time.Duration(sec) * time.Second
	}
	if d, err := time.ParseDuration(raw); err == nil && d > 0 {
		return d
	}
	return fallback
}

func envFloat(key string, fallback float64) float64 {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	v, err := strconv.ParseFloat(raw, 64)
	if err != nil {
		return fallback
	}
	return v
}

func envInt(key string, fallback int) int {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	v, err := strconv.Atoi(raw)
	if err != nil {
		return fallback
	}
	return v
}

func isBilibiliDownloadDisabledToken(trimmed string) bool {
	switch strings.ToLower(trimmed) {
	case "", "off", "false", "none", "disabled":
		return true
	default:
		return false
	}
}

func isVercelRuntime() bool {
	return envBool("VERCEL", false)
}

func envBool(key string, fallback bool) bool {
	raw := strings.ToLower(strings.TrimSpace(os.Getenv(key)))
	switch raw {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	default:
		return fallback
	}
}
