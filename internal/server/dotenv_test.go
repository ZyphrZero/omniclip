package server

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestLoadDotEnvParsingAndPrecedence(t *testing.T) {
	testKeys := []string{
		"DOTENV_TEST_API_KEY",
		"DOTENV_TEST_EXPORTED",
		"DOTENV_TEST_SINGLE_QUOTED",
		"DOTENV_TEST_DOUBLE_QUOTED",
		"DOTENV_TEST_COOKIE",
		"DOTENV_TEST_INLINE_COMMENT",
		"DOTENV_TEST_HASH_IN_SECRET",
		"DOTENV_TEST_DUP",
		"DOTENV_TEST_EXISTING",
		"DOTENV_TEST_EXISTING_EMPTY",
	}
	unsetEnvForTest(t, testKeys...)

	// Missing file is a silent no-op.
	n, err := LoadDotEnv(filepath.Join(t.TempDir(), "does-not-exist.env"))
	if err != nil || n != 0 {
		t.Fatalf("LoadDotEnv(missing) = (%d, %v), want (0, nil)", n, err)
	}

	// Pre-set environment variables (including empty string) MUST NOT be overwritten by .env.
	t.Setenv("DOTENV_TEST_EXISTING", "from-process-env")
	t.Setenv("DOTENV_TEST_EXISTING_EMPTY", "")

	var content bytes.Buffer
	content.Write([]byte{0xEF, 0xBB, 0xBF}) // UTF-8 BOM
	content.WriteString("# Leading comment\r\n")
	content.WriteString("\r\n")
	content.WriteString("DOTENV_TEST_API_KEY=my-dotenv-key-2026\r\n")
	content.WriteString("export DOTENV_TEST_EXPORTED = exported-val\r\n")
	content.WriteString("DOTENV_TEST_SINGLE_QUOTED='raw#val;a=1\\n' # trailing comment\n")
	content.WriteString("DOTENV_TEST_DOUBLE_QUOTED=\"line1\\nline2\\\"q\\\"\\\\end\" # trailing comment\n")
	content.WriteString("DOTENV_TEST_COOKIE=SESSDATA=abc123; bili_jct=def456; DedeUserID=789\n")
	content.WriteString("DOTENV_TEST_INLINE_COMMENT=plain-value   # this comment is stripped\n")
	content.WriteString("DOTENV_TEST_HASH_IN_SECRET=pass#word#123\n")
	content.WriteString("DOTENV_TEST_DUP=first\n")
	content.WriteString("DOTENV_TEST_DUP=second\n")
	content.WriteString("DOTENV_TEST_EXISTING=must-not-override\n")
	content.WriteString("DOTENV_TEST_EXISTING_EMPTY=must-not-override-empty\n")
	content.WriteString("INVALID-KEY=ignored\n")
	content.WriteString("NO_EQUALS_LINE\n")

	envPath := filepath.Join(t.TempDir(), ".env")
	if err := os.WriteFile(envPath, content.Bytes(), 0o600); err != nil {
		t.Fatalf("write temp .env: %v", err)
	}

	loaded, err := LoadDotEnv(envPath)
	if err != nil {
		t.Fatalf("LoadDotEnv failed: %v", err)
	}
	if loaded != 8 {
		t.Fatalf("LoadDotEnv loaded = %d, want 8", loaded)
	}

	want := map[string]string{
		"DOTENV_TEST_API_KEY":        "my-dotenv-key-2026",
		"DOTENV_TEST_EXPORTED":       "exported-val",
		"DOTENV_TEST_SINGLE_QUOTED":  `raw#val;a=1\n`,
		"DOTENV_TEST_DOUBLE_QUOTED":  "line1\nline2\"q\"\\end",
		"DOTENV_TEST_COOKIE":         "SESSDATA=abc123; bili_jct=def456; DedeUserID=789",
		"DOTENV_TEST_INLINE_COMMENT": "plain-value",
		"DOTENV_TEST_HASH_IN_SECRET": "pass#word#123",
		"DOTENV_TEST_DUP":            "second",
		"DOTENV_TEST_EXISTING":       "from-process-env",
		"DOTENV_TEST_EXISTING_EMPTY": "",
	}
	for k, w := range want {
		if got := os.Getenv(k); got != w {
			t.Errorf("os.Getenv(%q) = %q, want %q", k, got, w)
		}
	}
}

func TestLoadDotEnvSafetyRejectsDirAndOversizedFile(t *testing.T) {
	dirPath := t.TempDir()
	if _, err := LoadDotEnv(dirPath); err == nil {
		t.Fatalf("expected LoadDotEnv on directory to fail")
	}

	bigPath := filepath.Join(dirPath, "huge.env")
	oversized := bytes.Repeat([]byte("A"), int(maxDotEnvBytes)+16)
	if err := os.WriteFile(bigPath, oversized, 0o600); err != nil {
		t.Fatalf("write oversized file: %v", err)
	}
	if _, err := LoadDotEnv(bigPath); err == nil {
		t.Fatalf("expected LoadDotEnv on oversized file to fail")
	}
}

func TestRunServerAutoLoadsDotEnvAPIKey(t *testing.T) {
	unsetEnvForTest(t,
		"VERCEL",
		"API_KEY",
		"LISTEN_ADDR",
		"ADDR",
		"PORT",
		"BILIBILI_DOWNLOAD_DIR",
		"LOG_LEVEL",
		"LOG_FORMAT",
	)

	tmpDir := t.TempDir()
	dotenvBody := strings.Join([]string{
		"API_KEY=dotenv-runtime-secret-key",
		"LISTEN_ADDR=127.0.0.1:0",
		"BILIBILI_DOWNLOAD_DIR=off",
		"LOG_LEVEL=error",
		"LOG_FORMAT=text",
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(tmpDir, ".env"), []byte(dotenvBody), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}

	origWD, err := os.Getwd()
	if err != nil {
		t.Fatalf("Getwd: %v", err)
	}
	if err := os.Chdir(tmpDir); err != nil {
		t.Fatalf("Chdir(%s): %v", tmpDir, err)
	}
	t.Cleanup(func() {
		_ = os.Chdir(origWD)
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	addrCh := make(chan string, 1)
	errCh := make(chan error, 1)
	go func() {
		errCh <- RunServer(ctx, func(addr string) {
			addrCh <- addr
		})
	}()

	var boundAddr string
	select {
	case boundAddr = <-addrCh:
	case runErr := <-errCh:
		t.Fatalf("RunServer exited early: %v", runErr)
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for RunServer to bind")
	}

	client := &http.Client{Timeout: 3 * time.Second}

	// Unauthenticated request must be rejected with code:401 (proving API_KEY was loaded from .env).
	unauthResp, err := client.Get("http://" + boundAddr + "/api/v1/platforms")
	if err != nil {
		t.Fatalf("unauth GET /api/v1/platforms: %v", err)
	}
	unauthBody, _ := io.ReadAll(unauthResp.Body)
	_ = unauthResp.Body.Close()
	if !strings.Contains(string(unauthBody), `"code":401`) || !strings.Contains(string(unauthBody), `"data":[]`) {
		t.Fatalf("expected code:401 from .env API_KEY, got: %s", string(unauthBody))
	}

	// Request carrying API_KEY from .env must pass with code:200.
	authReq, err := http.NewRequest(http.MethodGet, "http://"+boundAddr+"/api/v1/platforms", nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	authReq.Header.Set("X-API-Key", "dotenv-runtime-secret-key")
	authResp, err := client.Do(authReq)
	if err != nil {
		t.Fatalf("auth GET /api/v1/platforms: %v", err)
	}
	authBody, _ := io.ReadAll(authResp.Body)
	_ = authResp.Body.Close()
	if !strings.Contains(string(authBody), `"code":200`) {
		t.Fatalf("expected code:200 with .env API_KEY, got: %s", string(authBody))
	}

	cancel()
	select {
	case runErr := <-errCh:
		if runErr != nil {
			t.Fatalf("expected clean shutdown, got: %v", runErr)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for RunServer shutdown")
	}
}
