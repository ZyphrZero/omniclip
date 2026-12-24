package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestBuildLoggerLevelsAndFormats(t *testing.T) {
	cases := []struct {
		name      string
		logLevel  string
		logFormat string
		wantDebug bool
		wantInfo  bool
		wantWarn  bool
		wantError bool
	}{
		{
			name:      "default_info_json",
			logLevel:  "",
			logFormat: "",
			wantDebug: false,
			wantInfo:  true,
			wantWarn:  true,
			wantError: true,
		},
		{
			name:      "debug_text",
			logLevel:  "DEBUG",
			logFormat: "text",
			wantDebug: true,
			wantInfo:  true,
			wantWarn:  true,
			wantError: true,
		},
		{
			name:      "warn_json",
			logLevel:  "warn",
			logFormat: "json",
			wantDebug: false,
			wantInfo:  false,
			wantWarn:  true,
			wantError: true,
		},
		{
			name:      "warning_alias_text",
			logLevel:  "warning",
			logFormat: "TEXT",
			wantDebug: false,
			wantInfo:  false,
			wantWarn:  true,
			wantError: true,
		},
		{
			name:      "error_json",
			logLevel:  "error",
			logFormat: "json",
			wantDebug: false,
			wantInfo:  false,
			wantWarn:  false,
			wantError: true,
		},
	}

	ctx := context.Background()
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("LOG_LEVEL", tc.logLevel)
			t.Setenv("LOG_FORMAT", tc.logFormat)

			logger := buildLogger()
			if logger == nil {
				t.Fatal("buildLogger returned nil")
			}
			if got := logger.Enabled(ctx, slog.LevelDebug); got != tc.wantDebug {
				t.Errorf("Enabled(Debug) = %v, want %v", got, tc.wantDebug)
			}
			if got := logger.Enabled(ctx, slog.LevelInfo); got != tc.wantInfo {
				t.Errorf("Enabled(Info) = %v, want %v", got, tc.wantInfo)
			}
			if got := logger.Enabled(ctx, slog.LevelWarn); got != tc.wantWarn {
				t.Errorf("Enabled(Warn) = %v, want %v", got, tc.wantWarn)
			}
			if got := logger.Enabled(ctx, slog.LevelError); got != tc.wantError {
				t.Errorf("Enabled(Error) = %v, want %v", got, tc.wantError)
			}

			_, isText := logger.Handler().(*slog.TextHandler)
			_, isJSON := logger.Handler().(*slog.JSONHandler)
			if strings.EqualFold(tc.logFormat, "text") {
				if !isText {
					t.Errorf("expected *slog.TextHandler for LOG_FORMAT=%q, got %T", tc.logFormat, logger.Handler())
				}
			} else if !isJSON {
				t.Errorf("expected *slog.JSONHandler for LOG_FORMAT=%q, got %T", tc.logFormat, logger.Handler())
			}
		})
	}
}

func TestRunStartupAndContextCancelGracefulShutdown(t *testing.T) {
	tempRoot := t.TempDir()
	dlDir := filepath.Join(tempRoot, "bili-downloads")

	t.Setenv("LISTEN_ADDR", "127.0.0.1:0")
	t.Setenv("BILIBILI_DOWNLOAD_DIR", dlDir)
	t.Setenv("FFMPEG_PATH", filepath.Join(tempRoot, "nonexistent-ffmpeg"))
	t.Setenv("DOUYIN_SESSION_DIR", filepath.Join(tempRoot, "dy-sess"))
	t.Setenv("XHS_SESSION_DIR", filepath.Join(tempRoot, "xhs-sess"))
	t.Setenv("BILIBILI_SESSION_DIR", filepath.Join(tempRoot, "bili-sess"))
	t.Setenv("NETEASE_SESSION_DIR", filepath.Join(tempRoot, "netease-sess"))
	t.Setenv("LOG_LEVEL", "error")
	t.Setenv("LOG_FORMAT", "text")

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	addrCh := make(chan string, 1)
	errCh := make(chan error, 1)
	go func() {
		errCh <- runServer(ctx, func(addr string) {
			addrCh <- addr
		})
	}()

	var boundAddr string
	select {
	case boundAddr = <-addrCh:
	case err := <-errCh:
		t.Fatalf("runServer exited early before listening: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for server to bind ephemeral port")
	}

	// Verify live HTTP endpoints on the bound ephemeral loopback port.
	client := &http.Client{Timeout: 3 * time.Second}
	resp, err := client.Get("http://" + boundAddr + "/healthz")
	if err != nil {
		t.Fatalf("GET /healthz failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"status":"ok"`) {
		t.Fatalf("unexpected /healthz response: HTTP %d body=%s", resp.StatusCode, string(body))
	}

	cfgResp, err := client.Get("http://" + boundAddr + "/api/v1/bilibili/downloads/config")
	if err != nil {
		t.Fatalf("GET /api/v1/bilibili/downloads/config failed: %v", err)
	}
	var cfgEnv struct {
		Code int `json:"code"`
		Data struct {
			Enabled bool   `json:"enabled"`
			MuxMode string `json:"mux_mode"`
		} `json:"data"`
	}
	if err := json.NewDecoder(cfgResp.Body).Decode(&cfgEnv); err != nil {
		_ = cfgResp.Body.Close()
		t.Fatalf("decode download config: %v", err)
	}
	_ = cfgResp.Body.Close()
	if cfgEnv.Code != 200 || !cfgEnv.Data.Enabled || cfgEnv.Data.MuxMode != "fmp4" {
		t.Fatalf("unexpected download config: %+v", cfgEnv)
	}

	// Trigger graceful shutdown via context cancellation.
	cancel()
	select {
	case runErr := <-errCh:
		if runErr != nil {
			t.Fatalf("expected clean nil error on context-canceled shutdown, got %v", runErr)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for graceful shutdown")
	}

	// Also exercise top-level run(ctx) directly with downloads disabled (`BILIBILI_DOWNLOAD_DIR=off`).
	nonExistentReadOnlyCheck := filepath.Join(tempRoot, "must-not-be-created")
	_ = nonExistentReadOnlyCheck
	t.Setenv("BILIBILI_DOWNLOAD_DIR", "off")
	runCtx, runCancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	go func() {
		runDone <- run(runCtx)
	}()
	time.Sleep(50 * time.Millisecond)
	runCancel()
	select {
	case err := <-runDone:
		if err != nil {
			t.Fatalf("run(ctx) with BILIBILI_DOWNLOAD_DIR=off failed: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for run(ctx) to return")
	}

	// Ensure no stray `.downloads` directory was created in working directory.
	if _, statErr := os.Stat(".downloads"); statErr == nil {
		t.Errorf("unexpected .downloads directory created when BILIBILI_DOWNLOAD_DIR was overridden/disabled")
	}

	// Verify invalid LISTEN_ADDR returns an error cleanly and releases resources.
	t.Setenv("LISTEN_ADDR", "127.0.0.1:not-a-port")
	if err := run(context.Background()); err == nil {
		t.Fatal("expected run() with invalid LISTEN_ADDR to return bind error")
	}
}
