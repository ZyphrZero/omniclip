package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/ZyphrZero/omniclip/internal/server"
)

func TestVercelServerEntrypointStartupAuthAndShutdown(t *testing.T) {
	t.Setenv("VERCEL", "1")
	t.Setenv("LISTEN_ADDR", "127.0.0.1:0")
	t.Setenv("API_KEY", "test-vercel-entrypoint-key")
	t.Setenv("LOG_LEVEL", "error")
	t.Setenv("LOG_FORMAT", "text")

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	addrCh := make(chan string, 1)
	errCh := make(chan error, 1)
	go func() {
		errCh <- server.RunServer(ctx, func(addr string) {
			addrCh <- addr
		})
	}()

	var boundAddr string
	select {
	case boundAddr = <-addrCh:
	case err := <-errCh:
		t.Fatalf("server.RunServer exited early before listening: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for server to bind ephemeral port")
	}

	client := &http.Client{Timeout: 3 * time.Second}

	// 1. /healthz and /ui remain publicly accessible when API_KEY is configured.
	resp, err := client.Get("http://" + boundAddr + "/healthz")
	if err != nil {
		t.Fatalf("GET /healthz failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"status":"ok"`) {
		t.Fatalf("unexpected /healthz response: HTTP %d body=%s", resp.StatusCode, string(body))
	}

	uiResp, err := client.Get("http://" + boundAddr + "/ui")
	if err != nil {
		t.Fatalf("GET /ui failed: %v", err)
	}
	uiBody, _ := io.ReadAll(uiResp.Body)
	_ = uiResp.Body.Close()
	if uiResp.StatusCode != http.StatusOK || !strings.Contains(string(uiBody), "OmniClip") {
		t.Fatalf("unexpected /ui response: HTTP %d", uiResp.StatusCode)
	}

	// 2. Protected endpoint rejects unauthenticated call with 401 and succeeds with X-API-Key.
	unauthResp, err := client.Get("http://" + boundAddr + "/api/v1/platforms")
	if err != nil {
		t.Fatalf("GET /api/v1/platforms (unauth) failed: %v", err)
	}
	unauthBody, _ := io.ReadAll(unauthResp.Body)
	_ = unauthResp.Body.Close()
	if !strings.Contains(string(unauthBody), `"code":401`) || !strings.Contains(string(unauthBody), `"data":[]`) {
		t.Fatalf("expected 401 without X-API-Key, got: %s", string(unauthBody))
	}

	authReq, err := http.NewRequest(http.MethodGet, "http://"+boundAddr+"/api/v1/bilibili/downloads/config", nil)
	if err != nil {
		t.Fatalf("build authenticated request: %v", err)
	}
	authReq.Header.Set("X-API-Key", "test-vercel-entrypoint-key")
	authResp, err := client.Do(authReq)
	if err != nil {
		t.Fatalf("GET /api/v1/bilibili/downloads/config failed: %v", err)
	}
	var dlCfg struct {
		Code int `json:"code"`
		Data struct {
			Enabled bool `json:"enabled"`
		} `json:"data"`
	}
	if err := json.NewDecoder(authResp.Body).Decode(&dlCfg); err != nil {
		_ = authResp.Body.Close()
		t.Fatalf("decode download config: %v", err)
	}
	_ = authResp.Body.Close()
	if dlCfg.Code != 200 || dlCfg.Data.Enabled {
		t.Fatalf("expected code=200 and enabled=false on Vercel, got %+v", dlCfg)
	}

	// 3. Ensure no .downloads directory was created inside cmd/server.
	if _, statErr := os.Stat(".downloads"); statErr == nil {
		t.Errorf("unexpected .downloads directory created in Vercel mode")
	}

	cancel()
	select {
	case runErr := <-errCh:
		if runErr != nil {
			t.Fatalf("expected clean nil error on shutdown, got %v", runErr)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for graceful shutdown")
	}

	// Also exercise package-local run(ctx) helper directly.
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
			t.Fatalf("run(ctx) failed: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for run(ctx) to exit")
	}
}
