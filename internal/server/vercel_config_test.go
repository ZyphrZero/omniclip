package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ZyphrZero/omniclip/internal/contract"
)

func TestConfigFromEnvVercelDefaultsAndOverrides(t *testing.T) {
	allEnvKeys := []string{
		"VERCEL",
		"LISTEN_ADDR",
		"ADDR",
		"PORT",
		"API_KEY",
		"TRUST_PROXY_HEADERS",
		"BILIBILI_DOWNLOAD_DIR",
		"XHS_SESSION_DIR",
		"DOUYIN_SESSION_DIR",
		"BILIBILI_SESSION_DIR",
		"NETEASE_SESSION_DIR",
	}

	t.Run("non_vercel_preserves_existing_defaults", func(t *testing.T) {
		unsetEnvForTest(t, allEnvKeys...)

		cfg := ConfigFromEnv()
		if cfg.TrustProxyHeaders {
			t.Errorf("non-Vercel TrustProxyHeaders = true, want false")
		}
		if cfg.BilibiliDownloadDir != ".downloads/bilibili" {
			t.Errorf("non-Vercel BilibiliDownloadDir = %q, want .downloads/bilibili", cfg.BilibiliDownloadDir)
		}
		if cfg.XHSSessionDir != "" || cfg.DouyinSessionDir != "" || cfg.BilibiliSessionDir != "" || cfg.NeteaseSessionDir != "" {
			t.Errorf("non-Vercel session dirs should default empty, got xhs=%q dy=%q bili=%q netease=%q",
				cfg.XHSSessionDir, cfg.DouyinSessionDir, cfg.BilibiliSessionDir, cfg.NeteaseSessionDir)
		}

		t.Setenv("VERCEL", "0")
		cfgZero := ConfigFromEnv()
		if cfgZero.TrustProxyHeaders || cfgZero.BilibiliDownloadDir != ".downloads/bilibili" {
			t.Errorf("VERCEL=0 should behave as non-Vercel, got trustProxy=%v biliDir=%q",
				cfgZero.TrustProxyHeaders, cfgZero.BilibiliDownloadDir)
		}
	})

	for _, vercelVal := range []string{"1", "true"} {
		t.Run("vercel_runtime_safe_defaults_"+vercelVal, func(t *testing.T) {
			unsetEnvForTest(t, allEnvKeys...)
			t.Setenv("VERCEL", vercelVal)
			t.Setenv("PORT", "3456")
			t.Setenv("API_KEY", "  vercel-deploy-secret  ")

			cfg := ConfigFromEnv()
			if cfg.Addr != ":3456" {
				t.Errorf("Addr = %q, want :3456", cfg.Addr)
			}
			if cfg.APIKey != "vercel-deploy-secret" {
				t.Errorf("APIKey = %q, want vercel-deploy-secret", cfg.APIKey)
			}
			if !cfg.TrustProxyHeaders {
				t.Errorf("Vercel TrustProxyHeaders = false, want true")
			}
			if cfg.BilibiliDownloadDir != "" {
				t.Errorf("Vercel BilibiliDownloadDir = %q, want empty (disabled)", cfg.BilibiliDownloadDir)
			}

			wantXHS := filepath.Join(os.TempDir(), "omniclip_sessions", "xiaohongshu")
			wantDY := filepath.Join(os.TempDir(), "omniclip_sessions", "douyin")
			wantBili := filepath.Join(os.TempDir(), "omniclip_sessions", "bilibili")
			wantNetease := filepath.Join(os.TempDir(), "omniclip_sessions", "netease")
			if cfg.XHSSessionDir != wantXHS {
				t.Errorf("Vercel XHSSessionDir = %q, want %q", cfg.XHSSessionDir, wantXHS)
			}
			if cfg.DouyinSessionDir != wantDY {
				t.Errorf("Vercel DouyinSessionDir = %q, want %q", cfg.DouyinSessionDir, wantDY)
			}
			if cfg.BilibiliSessionDir != wantBili {
				t.Errorf("Vercel BilibiliSessionDir = %q, want %q", cfg.BilibiliSessionDir, wantBili)
			}
			if cfg.NeteaseSessionDir != wantNetease {
				t.Errorf("Vercel NeteaseSessionDir = %q, want %q", cfg.NeteaseSessionDir, wantNetease)
			}
		})
	}

	t.Run("vercel_explicit_overrides_take_precedence", func(t *testing.T) {
		unsetEnvForTest(t, allEnvKeys...)
		t.Setenv("VERCEL", "1")
		t.Setenv("TRUST_PROXY_HEADERS", "false")
		t.Setenv("BILIBILI_DOWNLOAD_DIR", "/tmp/custom-bili-dl")
		t.Setenv("XHS_SESSION_DIR", "/tmp/custom-xhs")
		t.Setenv("DOUYIN_SESSION_DIR", "/tmp/custom-dy")
		t.Setenv("BILIBILI_SESSION_DIR", "/tmp/custom-bili")
		t.Setenv("NETEASE_SESSION_DIR", "/tmp/custom-netease")

		cfg := ConfigFromEnv()
		if cfg.TrustProxyHeaders {
			t.Errorf("explicit TRUST_PROXY_HEADERS=false was ignored on Vercel")
		}
		if cfg.BilibiliDownloadDir != "/tmp/custom-bili-dl" {
			t.Errorf("explicit BILIBILI_DOWNLOAD_DIR = %q, want /tmp/custom-bili-dl", cfg.BilibiliDownloadDir)
		}
		if cfg.XHSSessionDir != "/tmp/custom-xhs" || cfg.DouyinSessionDir != "/tmp/custom-dy" || cfg.BilibiliSessionDir != "/tmp/custom-bili" || cfg.NeteaseSessionDir != "/tmp/custom-netease" {
			t.Errorf("explicit session dirs not honored: xhs=%q dy=%q bili=%q netease=%q",
				cfg.XHSSessionDir, cfg.DouyinSessionDir, cfg.BilibiliSessionDir, cfg.NeteaseSessionDir)
		}
	})
}

func TestVercelManifestAndEntrypointPresence(t *testing.T) {
	manifestPath := filepath.Join("..", "..", "vercel.json")
	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatalf("read %s: %v", manifestPath, err)
	}
	var manifest struct {
		Schema    string `json:"$schema"`
		Framework string `json:"framework"`
		Build     struct {
			Env map[string]string `json:"env"`
		} `json:"build"`
		Redirects []struct {
			Source      string `json:"source"`
			Destination string `json:"destination"`
			Permanent   bool   `json:"permanent"`
			Has         []struct {
				Type  string `json:"type"`
				Key   string `json:"key"`
				Value string `json:"value"`
			} `json:"has"`
		} `json:"redirects"`
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatalf("parse vercel.json: %v", err)
	}
	if manifest.Schema != "https://openapi.vercel.sh/vercel.json" {
		t.Errorf("vercel.json $schema = %q, want https://openapi.vercel.sh/vercel.json", manifest.Schema)
	}
	if manifest.Framework != "go" {
		t.Errorf("vercel.json framework = %q, want go", manifest.Framework)
	}
	buildFlags := strings.TrimSpace(manifest.Build.Env["GO_BUILD_FLAGS"])
	if buildFlags == "" {
		t.Errorf("vercel.json build.env.GO_BUILD_FLAGS should be configured")
	}
	if !strings.Contains(buildFlags, "-buildvcs=false") {
		t.Errorf("vercel.json build.env.GO_BUILD_FLAGS = %q, must include -buildvcs=false to avoid Vercel git VCS stamping error (exit status 128)", buildFlags)
	}
	if len(manifest.Redirects) != 1 {
		t.Fatalf("vercel.json redirects count = %d, want 1", len(manifest.Redirects))
	}
	redir := manifest.Redirects[0]
	if redir.Source != "/" || redir.Destination != "/ui" || redir.Permanent {
		t.Errorf("vercel.json redirect = %+v, want source=/ destination=/ui permanent=false", redir)
	}
	if len(redir.Has) != 1 || redir.Has[0].Type != "header" || redir.Has[0].Key != "accept" || redir.Has[0].Value != ".*text/html.*" {
		t.Errorf("vercel.json redirect has = %+v, want browser accept text/html header guard", redir.Has)
	}

	entrypointPath := filepath.Join("..", "..", "cmd", "server", "main.go")
	if info, err := os.Stat(entrypointPath); err != nil || info.IsDir() {
		t.Fatalf("expected Vercel Go preset entrypoint at %s (err=%v)", entrypointPath, err)
	}
}

func TestVercelRuntimeAPIKeyAuthAndProxyRateLimiting(t *testing.T) {
	unsetEnvForTest(t,
		"VERCEL",
		"API_KEY",
		"TRUST_PROXY_HEADERS",
		"BILIBILI_DOWNLOAD_DIR",
		"RATE_LIMIT_RPS",
		"RATE_LIMIT_BURST",
		"XHS_SESSION_DIR",
		"DOUYIN_SESSION_DIR",
		"BILIBILI_SESSION_DIR",
		"NETEASE_SESSION_DIR",
	)
	t.Setenv("VERCEL", "1")
	t.Setenv("API_KEY", "vercel-e2e-secret")
	t.Setenv("RATE_LIMIT_RPS", "0.01")
	t.Setenv("RATE_LIMIT_BURST", "1")

	cfg := ConfigFromEnv()
	srv, err := New(Dependencies{
		Config:   cfg,
		Registry: NewDefaultRegistry(nil),
		Logger:   newSilentLogger(),
	})
	if err != nil {
		t.Fatalf("server.New with Vercel ConfigFromEnv failed: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	h := srv.Handler()

	// 1. Public shell / health / OpenAPI remain reachable without API_KEY.
	for _, pubPath := range []string{"/healthz", "/ui", "/openapi.yaml"} {
		req := httptest.NewRequest(http.MethodGet, pubPath, nil)
		req.Header.Set("X-Forwarded-For", "198.51.100.1")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s status = %d, want 200", pubPath, rec.Code)
		}
	}

	// 2. Protected routes reject unauthenticated calls with 3.0 code 401 and data:[].
	unauthReq := httptest.NewRequest(http.MethodGet, "/api/v1/platforms", nil)
	unauthReq.Header.Set("X-Forwarded-For", "198.51.100.2")
	unauthRec := httptest.NewRecorder()
	h.ServeHTTP(unauthRec, unauthReq)
	var unauthEnv wireEnvelope
	if err := json.Unmarshal(unauthRec.Body.Bytes(), &unauthEnv); err != nil {
		t.Fatalf("unmarshal unauth response: %v", err)
	}
	if unauthEnv.Code != contract.CodeUnauthorized || strings.TrimSpace(string(unauthEnv.Data)) != "[]" {
		t.Fatalf("unauthenticated /api/v1/platforms = %+v, want code=401 data=[]", unauthEnv)
	}

	// 3. All three API key transport mechanisms succeed (using distinct X-Forwarded-For client IPs to confirm TrustProxyHeaders=true).
	authCases := []struct {
		name  string
		ip    string
		url   string
		apply func(r *http.Request)
	}{
		{
			name: "x_api_key_header",
			ip:   "198.51.100.10",
			url:  "/api/v1/platforms",
			apply: func(r *http.Request) {
				r.Header.Set("X-API-Key", "vercel-e2e-secret")
			},
		},
		{
			name: "bearer_header",
			ip:   "198.51.100.11",
			url:  "/api/v1/platforms",
			apply: func(r *http.Request) {
				r.Header.Set("Authorization", "Bearer vercel-e2e-secret")
			},
		},
		{
			name: "query_key",
			ip:   "198.51.100.12",
			url:  "/api/v1/bilibili/downloads/config?key=vercel-e2e-secret",
		},
	}

	for _, tc := range authCases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, tc.url, nil)
			req.RemoteAddr = "127.0.0.1:45678"
			req.Header.Set("X-Forwarded-For", tc.ip)
			if tc.apply != nil {
				tc.apply(req)
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			var env wireEnvelope
			if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
				t.Fatalf("unmarshal %s response: %v", tc.name, err)
			}
			if env.Code != contract.CodeOK {
				t.Fatalf("%s code = %d (msg=%q), want 200", tc.name, env.Code, env.Msg)
			}
			if tc.name == "query_key" {
				var dlCfg struct {
					Enabled bool `json:"enabled"`
				}
				if err := json.Unmarshal(env.Data, &dlCfg); err != nil {
					t.Fatalf("unmarshal bilibili download config: %v", err)
				}
				if dlCfg.Enabled {
					t.Errorf("expected Bilibili disk downloader disabled by default on Vercel, got enabled=true")
				}
			}
		})
	}

	// 4. Repeat request from an already-exhausted X-Forwarded-For IP hits 429, proving per-client rate limiting works behind Vercel proxy.
	rlReq := httptest.NewRequest(http.MethodGet, "/api/v1/platforms", nil)
	rlReq.RemoteAddr = "127.0.0.1:45679"
	rlReq.Header.Set("X-Forwarded-For", "198.51.100.10")
	rlReq.Header.Set("X-API-Key", "vercel-e2e-secret")
	rlRec := httptest.NewRecorder()
	h.ServeHTTP(rlRec, rlReq)
	var rlEnv wireEnvelope
	if err := json.Unmarshal(rlRec.Body.Bytes(), &rlEnv); err != nil {
		t.Fatalf("unmarshal rate-limited response: %v", err)
	}
	if rlEnv.Code != contract.CodeTooManyRequests {
		t.Fatalf("second request from same X-Forwarded-For IP got code=%d, want 429", rlEnv.Code)
	}
}
