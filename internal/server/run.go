package server

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/ZyphrZero/omniclip/internal/httpx"
)

// Run starts the OmniClip HTTP server with environment-based configuration and blocks until ctx is cancelled
// or the HTTP server exits with a fatal error.
func Run(ctx context.Context) error {
	return RunServer(ctx, nil)
}

// RunServer starts the OmniClip HTTP server and invokes onListen (when non-nil) with the actual bound address
// immediately before serving requests.
func RunServer(ctx context.Context, onListen func(addr string)) error {
	if ctx == nil {
		ctx = context.Background()
	}
	dotenvLoaded, dotenvErr := LoadDotEnv(".env")

	logger := BuildLogger()
	slog.SetDefault(logger)
	if dotenvErr != nil {
		logger.Warn("failed to load local .env file", slog.Any("error", dotenvErr))
	} else if dotenvLoaded > 0 {
		logger.Info("loaded environment variables from local .env", slog.Int("count", dotenvLoaded))
	}

	cfg := ConfigFromEnv()
	httpClient := httpx.NewDefaultClient()
	reg := NewDefaultRegistryWithOptions(httpClient, RegistryOptions{
		BrowserBin:              cfg.BrowserBin,
		BrowserCDPURL:           cfg.BrowserCDPURL,
		EnableXHSBrowserAuth:    true,
		XHSSessionDir:           cfg.XHSSessionDir,
		XHSBrowserBin:           cfg.XHSBrowserBin,
		XHSBrowserProxy:         cfg.XHSBrowserProxy,
		XHSBrowserCDPURL:        cfg.XHSBrowserCDPURL,
		EnableDouyinBrowserAuth: true,
		DouyinSessionDir:        cfg.DouyinSessionDir,
		DouyinBrowserBin:        cfg.DouyinBrowserBin,
		DouyinBrowserProxy:      cfg.DouyinBrowserProxy,
		DouyinBrowserCDPURL:     cfg.DouyinBrowserCDPURL,
		EnableBilibiliQRAuth:    true,
		BilibiliSessionDir:      cfg.BilibiliSessionDir,
		EnableNeteaseQRAuth:     true,
		NeteaseSessionDir:       cfg.NeteaseSessionDir,
		TwitterProxy:            cfg.TwitterProxy,
	})

	srv, err := New(Dependencies{
		Config:   cfg,
		Registry: reg,
		Logger:   logger,
	})
	if err != nil {
		_ = reg.Close()
		logger.Error("failed to initialize server", slog.Any("error", err))
		return err
	}
	defer func() {
		if closeErr := srv.Close(); closeErr != nil {
			logger.Warn("server resource cleanup returned error", slog.Any("error", closeErr))
		}
	}()

	listenAddr := strings.TrimSpace(cfg.Addr)
	if listenAddr == "" {
		listenAddr = ":8080"
	}
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		logger.Error("failed to bind listen address", slog.String("addr", listenAddr), slog.Any("error", err))
		return err
	}
	actualAddr := ln.Addr().String()

	reqCtx, cancelReqs := context.WithCancel(context.Background())
	defer cancelReqs()

	httpServer := &http.Server{
		Addr:              actualAddr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		BaseContext:       func(net.Listener) context.Context { return reqCtx },
	}

	var biliMuxMode string
	if dm := srv.BilibiliDownloadManager(); dm != nil {
		biliMuxMode = dm.ConfigInfo().MuxMode
	}
	logger.Info("OmniClip server listening",
		slog.String("addr", actualAddr),
		slog.Int("platforms", len(reg.List())),
		slog.Bool("api_key_enabled", cfg.APIKey != ""),
		slog.Bool("trust_proxy_headers", cfg.TrustProxyHeaders),
		slog.Bool("vercel_runtime", isVercelRuntime()),
		slog.Float64("rate_limit_rps", cfg.RateLimitRPS),
		slog.String("bilibili_download_dir", cfg.BilibiliDownloadDir),
		slog.String("bilibili_mux_mode", biliMuxMode),
	)
	if onListen != nil {
		onListen(actualAddr)
	}

	errCh := make(chan error, 1)
	go func() {
		if serveErr := httpServer.Serve(ln); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			errCh <- serveErr
		}
		close(errCh)
	}()

	select {
	case serveErr := <-errCh:
		if serveErr != nil {
			logger.Error("http server terminated with error", slog.Any("error", serveErr))
			return serveErr
		}
	case <-ctx.Done():
		logger.Info("shutdown signal received, cancelling in-flight requests and draining...")
		cancelReqs()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if shutdownErr := httpServer.Shutdown(shutdownCtx); shutdownErr != nil {
			_ = httpServer.Close()
			logger.Error("graceful shutdown failed", slog.Any("error", shutdownErr))
			return shutdownErr
		}
		if closeErr := srv.Close(); closeErr != nil {
			logger.Warn("server resource cleanup returned error", slog.Any("error", closeErr))
		}
		logger.Info("OmniClip server stopped cleanly")
	}
	return nil
}

// BuildLogger constructs the structured slog.Logger controlled by LOG_LEVEL and LOG_FORMAT.
func BuildLogger() *slog.Logger {
	var level slog.Level
	switch strings.ToLower(strings.TrimSpace(os.Getenv("LOG_LEVEL"))) {
	case "debug":
		level = slog.LevelDebug
	case "warn", "warning":
		level = slog.LevelWarn
	case "error":
		level = slog.LevelError
	default:
		level = slog.LevelInfo
	}

	opts := &slog.HandlerOptions{Level: level}
	format := strings.ToLower(strings.TrimSpace(os.Getenv("LOG_FORMAT")))
	if format == "text" {
		return slog.New(slog.NewTextHandler(os.Stdout, opts))
	}
	return slog.New(slog.NewJSONHandler(os.Stdout, opts))
}
