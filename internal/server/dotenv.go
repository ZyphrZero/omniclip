package server

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
)

const maxDotEnvBytes int64 = 1 << 20 // 1 MiB safety limit for local .env files

// LoadDotEnv reads a local KEY=VALUE file (typically ".env" in the current working directory)
// and sets any keys that are not already present in the process environment.
// Existing process / OS / Vercel environment variables always take precedence and are never overwritten.
// Missing files are ignored cleanly and return (0, nil).
func LoadDotEnv(path string) (int, error) {
	if strings.TrimSpace(path) == "" {
		return 0, nil
	}

	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, nil
		}
		return 0, fmt.Errorf("stat dotenv %q: %w", path, err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return 0, fmt.Errorf("dotenv %q must be a regular non-symlink file", path)
	}
	if info.Size() > maxDotEnvBytes {
		return 0, fmt.Errorf("dotenv %q exceeds %d byte limit", path, maxDotEnvBytes)
	}

	f, err := os.Open(path)
	if err != nil {
		return 0, fmt.Errorf("open dotenv %q: %w", path, err)
	}
	defer func() { _ = f.Close() }()

	raw, err := io.ReadAll(io.LimitReader(f, maxDotEnvBytes+1))
	if err != nil {
		return 0, fmt.Errorf("read dotenv %q: %w", path, err)
	}
	if int64(len(raw)) > maxDotEnvBytes {
		return 0, fmt.Errorf("dotenv %q exceeds %d byte limit", path, maxDotEnvBytes)
	}

	entries := parseDotEnv(raw)
	applied := 0
	for _, kv := range entries {
		if _, exists := os.LookupEnv(kv.key); exists {
			continue
		}
		if err := os.Setenv(kv.key, kv.val); err != nil {
			return applied, fmt.Errorf("set env %q from dotenv: %w", kv.key, err)
		}
		applied++
	}
	return applied, nil
}

type dotEnvEntry struct {
	key string
	val string
}

func parseDotEnv(raw []byte) []dotEnvEntry {
	// Strip UTF-8 BOM commonly added by Windows editors.
	raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})

	content := strings.ReplaceAll(string(raw), "\r\n", "\n")
	content = strings.ReplaceAll(content, "\r", "\n")

	lines := strings.Split(content, "\n")
	order := make([]string, 0, len(lines))
	values := make(map[string]string, len(lines))

	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}

		// Allow optional `export KEY=VALUE` shell syntax.
		if strings.HasPrefix(trimmed, "export ") || strings.HasPrefix(trimmed, "export\t") {
			trimmed = strings.TrimSpace(trimmed[len("export"):])
		}

		eqIdx := strings.IndexByte(trimmed, '=')
		if eqIdx <= 0 {
			continue
		}

		key := strings.TrimSpace(trimmed[:eqIdx])
		if !isValidEnvKey(key) {
			continue
		}

		val := parseDotEnvValue(trimmed[eqIdx+1:])
		if _, seen := values[key]; !seen {
			order = append(order, key)
		}
		values[key] = val
	}

	out := make([]dotEnvEntry, 0, len(order))
	for _, key := range order {
		out = append(out, dotEnvEntry{key: key, val: values[key]})
	}
	return out
}

func isValidEnvKey(key string) bool {
	if key == "" {
		return false
	}
	for i := 0; i < len(key); i++ {
		c := key[i]
		isLetter := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_'
		isDigit := c >= '0' && c <= '9'
		if i == 0 && !isLetter {
			return false
		}
		if !isLetter && !isDigit {
			return false
		}
	}
	return true
}

func parseDotEnvValue(raw string) string {
	s := strings.TrimLeft(raw, " \t")
	if s == "" {
		return ""
	}

	switch s[0] {
	case '\'':
		// Single-quoted value: completely literal until the next single quote.
		if end := strings.IndexByte(s[1:], '\''); end >= 0 {
			return s[1 : 1+end]
		}
		return strings.TrimRight(s[1:], " \t")
	case '"':
		// Double-quoted value: supports \", \\, \n, \r, \t escapes until unescaped closing quote.
		var buf strings.Builder
		escaped := false
		for i := 1; i < len(s); i++ {
			ch := s[i]
			if escaped {
				switch ch {
				case 'n':
					buf.WriteByte('\n')
				case 'r':
					buf.WriteByte('\r')
				case 't':
					buf.WriteByte('\t')
				case '"', '\\':
					buf.WriteByte(ch)
				default:
					buf.WriteByte('\\')
					buf.WriteByte(ch)
				}
				escaped = false
				continue
			}
			if ch == '\\' {
				escaped = true
				continue
			}
			if ch == '"' {
				return buf.String()
			}
			buf.WriteByte(ch)
		}
		if escaped {
			buf.WriteByte('\\')
		}
		return buf.String()
	default:
		// Unquoted value: only strip `# comment` when preceded by whitespace so tokens like `secret#123` stay intact.
		for i := 0; i < len(s); i++ {
			if s[i] == '#' && i > 0 && (s[i-1] == ' ' || s[i-1] == '\t') {
				s = s[:i]
				break
			}
		}
		return strings.TrimRight(s, " \t")
	}
}
