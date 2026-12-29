// Package headlesscdp provides a zero-dependency headless browser discovery, lightweight
// chrome-headless-shell CLI adaptation, and isolated remote/local CDP WebSocket client.
package headlesscdp

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

// ErrBinaryNotFound indicates no local headless shell or Chromium-compatible browser executable was found.
var ErrBinaryNotFound = errors.New("headlesscdp: local headless browser executable not found")

// StealthInitScript patches baseline browser globals commonly omitted by standalone
// chrome-headless-shell builds (which strip the desktop //chrome layer) so standard
// same-origin web apps and anti-automation checks behave consistently with headless=new.
const StealthInitScript = `(() => {
	try {
		if (navigator.webdriver) {
			Object.defineProperty(navigator, 'webdriver', {
				get: () => false,
				configurable: true
			});
		}
		if (!window.chrome) {
			Object.defineProperty(window, 'chrome', {
				value: { app: { isInstalled: false }, runtime: {} },
				configurable: true,
				writable: true
			});
		}
		if (!navigator.languages || navigator.languages.length === 0) {
			Object.defineProperty(navigator, 'languages', {
				get: () => ['zh-CN', 'zh', 'en-US', 'en'],
				configurable: true
			});
		}
	} catch (_) {}
})();`

// headlessShellBinNames lists standalone lightweight headless shell binary names in priority order.
var headlessShellBinNames = []string{
	"chrome-headless-shell",
	"chromium-headless-shell",
	"headless-shell",
	"headless_shell",
}

// IsHeadlessShellBinary reports whether binPath refers to a standalone lightweight
// chrome-headless-shell / headless_shell binary rather than a full desktop browser.
func IsHeadlessShellBinary(binPath string) bool {
	base := strings.ToLower(strings.TrimSpace(filepath.Base(binPath)))
	base = strings.TrimSuffix(base, ".exe")
	if base == "" {
		return false
	}
	return strings.Contains(base, "headless-shell") || strings.Contains(base, "headless_shell")
}

// ShouldDisableSandbox reports whether --no-sandbox flags are required for headless startup
// (either explicitly requested via BROWSER_NO_SANDBOX or when running as UID 0 inside a Linux container).
func ShouldDisableSandbox() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("BROWSER_NO_SANDBOX"))) {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	}
	return runtime.GOOS == "linux" && os.Geteuid() == 0
}

// BuildLaunchArgs constructs command-line flags tailored to either standalone lightweight
// chrome-headless-shell binaries (which reject --headless=new) or full Chrome/Chromium/Edge binaries.
func BuildLaunchArgs(binPath string, port int, profileDir string, proxyArgs []string, initialURL string) []string {
	if strings.TrimSpace(initialURL) == "" {
		initialURL = "about:blank"
	}

	isShell := IsHeadlessShellBinary(binPath)
	args := make([]string, 0, 22+len(proxyArgs))
	if isShell {
		// Standalone chrome-headless-shell is already stripped of the //chrome UI layer
		// and does not support the unified desktop --headless=new switch.
		args = append(args, "--headless")
	} else {
		args = append(args,
			"--headless=new",
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-sync",
			"--disable-extensions",
			"--disable-popup-blocking",
		)
	}

	args = append(args,
		fmt.Sprintf("--remote-debugging-port=%d", port),
		"--remote-debugging-address=127.0.0.1",
		"--remote-allow-origins=*",
		"--user-data-dir="+profileDir,
		"--disable-background-networking",
		"--disable-gpu",
		"--disable-dev-shm-usage",
		"--disable-crash-reporter",
		"--mute-audio",
		"--window-size=1440,900",
		"--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
		"--disable-blink-features=AutomationControlled",
	)

	if ShouldDisableSandbox() {
		args = append(args, "--no-sandbox", "--disable-setuid-sandbox")
	}

	args = append(args, proxyArgs...)
	args = append(args, initialURL)
	return args
}

func resolveExplicitExecutable(raw string) (string, bool) {
	p := strings.TrimSpace(raw)
	if p == "" {
		return "", false
	}
	if st, err := os.Stat(p); err == nil && !st.IsDir() {
		return p, true
	}
	if resolved, err := exec.LookPath(p); err == nil {
		return resolved, true
	}
	return "", false
}

// DiscoverBinary locates a local headless browser executable.
// Priority order:
//  1. explicit path/command (fails immediately if non-empty and not found)
//  2. platformEnvKey (e.g. DOUYIN_BROWSER_BIN / XHS_BROWSER_BIN)
//  3. global BROWSER_BIN
//  4. lightweight standalone chrome-headless-shell / headless_shell in PATH or standard install dirs
//  5. full Chromium / Google Chrome / Microsoft Edge fallback
func DiscoverBinary(explicit string, platformEnvKey string) (string, error) {
	if p := strings.TrimSpace(explicit); p != "" {
		if resolved, ok := resolveExplicitExecutable(p); ok {
			return resolved, nil
		}
		return "", fmt.Errorf("%w: %q", ErrBinaryNotFound, p)
	}

	if platformEnvKey != "" {
		if envBin := strings.TrimSpace(os.Getenv(platformEnvKey)); envBin != "" {
			if resolved, ok := resolveExplicitExecutable(envBin); ok {
				return resolved, nil
			}
			return "", fmt.Errorf("%w: %s=%q", ErrBinaryNotFound, platformEnvKey, envBin)
		}
	}

	if globalBin := strings.TrimSpace(os.Getenv("BROWSER_BIN")); globalBin != "" {
		if resolved, ok := resolveExplicitExecutable(globalBin); ok {
			return resolved, nil
		}
		return "", fmt.Errorf("%w: BROWSER_BIN=%q", ErrBinaryNotFound, globalBin)
	}

	// Prefer lightweight standalone headless-shell binaries across all platforms.
	for _, shellName := range headlessShellBinNames {
		if resolved, err := exec.LookPath(shellName); err == nil {
			return resolved, nil
		}
	}
	for _, c := range headlessShellCandidatePaths(runtime.GOOS) {
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			return c, nil
		}
	}

	// Fall back to full Chromium / Chrome / Edge installations if present.
	switch runtime.GOOS {
	case "windows":
		var candidates []string
		for _, envDir := range []string{
			os.Getenv("PROGRAMFILES"),
			os.Getenv("PROGRAMFILES(X86)"),
			os.Getenv("LOCALAPPDATA"),
		} {
			if strings.TrimSpace(envDir) == "" {
				continue
			}
			candidates = append(candidates,
				filepath.Join(envDir, "Chromium", "Application", "chrome.exe"),
				filepath.Join(envDir, "Google", "Chrome", "Application", "chrome.exe"),
				filepath.Join(envDir, "Microsoft", "Edge", "Application", "msedge.exe"),
			)
		}
		candidates = append(candidates,
			`C:\Program Files\Google\Chrome\Application\chrome.exe`,
			`C:\Program Files (x86)\Google\Chrome\Application\chrome.exe`,
			`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`,
			`C:\Program Files\Microsoft\Edge\Application\msedge.exe`,
		)
		for _, c := range candidates {
			if st, err := os.Stat(c); err == nil && !st.IsDir() {
				return c, nil
			}
		}
	case "darwin":
		for _, c := range []string{
			"/Applications/Chromium.app/Contents/MacOS/Chromium",
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
		} {
			if st, err := os.Stat(c); err == nil && !st.IsDir() {
				return c, nil
			}
		}
	default:
		for _, binName := range []string{
			"chromium",
			"chromium-browser",
			"google-chrome",
			"google-chrome-stable",
			"microsoft-edge",
			"microsoft-edge-stable",
		} {
			if resolved, err := exec.LookPath(binName); err == nil {
				return resolved, nil
			}
		}
	}

	return "", ErrBinaryNotFound
}

func headlessShellCandidatePaths(goos string) []string {
	switch goos {
	case "windows":
		var out []string
		for _, envDir := range []string{
			os.Getenv("LOCALAPPDATA"),
			os.Getenv("PROGRAMFILES"),
			os.Getenv("PROGRAMFILES(X86)"),
		} {
			if strings.TrimSpace(envDir) == "" {
				continue
			}
			out = append(out,
				filepath.Join(envDir, "chrome-headless-shell", "chrome-headless-shell.exe"),
				filepath.Join(envDir, "chrome-headless-shell", "win64", "chrome-headless-shell.exe"),
				filepath.Join(envDir, "headless-shell", "headless-shell.exe"),
				filepath.Join(envDir, "headless-shell", "headless_shell.exe"),
			)
		}
		return out
	case "darwin":
		return []string{
			"/opt/homebrew/bin/chrome-headless-shell",
			"/usr/local/bin/chrome-headless-shell",
			"/Applications/chrome-headless-shell/chrome-headless-shell",
		}
	default:
		return []string{
			"/headless-shell/headless-shell",
			"/headless-shell/chrome-headless-shell",
			"/usr/bin/chrome-headless-shell",
			"/usr/local/bin/chrome-headless-shell",
			"/usr/lib/chromium/chrome-headless-shell",
			"/usr/lib/chromium/headless_shell",
			"/usr/lib/chromium-browser/chrome-headless-shell",
			"/usr/lib/chromium-browser/headless_shell",
			"/opt/chrome-headless-shell/chrome-headless-shell",
		}
	}
}
