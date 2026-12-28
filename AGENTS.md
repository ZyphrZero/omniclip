# AGENTS.md

Repository guide for coding agents working in **OmniClip (聚影)** — a zero-dependency Go HTTP service for multi-platform watermark-free media parsing, anti-hotlink streaming proxy, and embedded Web Studio (`/ui`).

---

## 1. Hard Constraints

- **Zero third-party Go dependencies**: `go.mod` (`go 1.27`) uses the Go standard library only. Do **not** add external modules to `go.mod` or create a `go.sum`.
- **Single static binary**: The service must build cleanly with `CGO_ENABLED=0` and embed all runtime assets (`internal/webui/static` and `docs/openapi.yaml`) via `//go:embed`.
- **No committed secrets**: Never hardcode or commit real cookies, tokens, API keys, or local session files (`.sessions/`, `*web_session*.json`).

---

## 2. Project Structure

```text
omniclip/
├── cmd/omniclip/            # Entrypoint: slog setup, env config, registry wiring, HTTP server, graceful shutdown
├── internal/
│   ├── contract/            # Unified Video Parsing JSON Format 3.0 types, AppError, code normalization, Asia/Shanghai time
│   ├── registry/            # Parser interface, ParseRequest/ParseResult, in-process platform dispatcher & aliases
│   ├── shareurl/            # Single authoritative platform domain allowlist, URL normalization, credential host bounds, short-link expansion
│   ├── platforms/           # 14 platform parsers (each with offline unit tests):
│   │   ├── douyinhome/      #   Douyin homepage pagination (must register before douyin)
│   │   ├── douyin/          #   Douyin works, comments, headless CDP QR login & session store
│   │   ├── kuaishou/
│   │   ├── xiaohongshu/     #   Xiaohongshu/RedNote works, comments, headless CDP QR login & session store
│   │   ├── bilibili/
│   │   ├── weibo/
│   │   ├── toutiao/
│   │   ├── pipixia/
│   │   ├── pipigx/
│   │   ├── zuiyou/
│   │   ├── netease/
│   │   ├── doubao/
│   │   ├── jimeng/
│   │   └── twitter/         #   X (Twitter) tweets, comments, timelines/search & pure-Go X-Client-Transaction-ID signer
│   ├── httpx/               # Shared HTTP client wrapper (TLS 1.2+, response bounds)
│   │   └── httpxtest/       # Offline HostRewriteTransport helpers (keeps net/http/httptest out of prod packages)
│   ├── ssrf/                # Public IP validation, dial-time DNS rebinding protection, optional domain whitelist
│   ├── proxy/               # Anti-hotlink streaming proxy (Referer matching, Range/206, HEAD)
│   ├── server/              # REST /api/v1/* routes, middleware chain, config from env, OpenAPI & security regression tests
│   └── webui/               # Embedded Web Studio (/ui): vanilla HTML/CSS/ES modules under static/ (no Node/npm build)
├── docs/                    # Embedded openapi.yaml (via embed.go), USAGE.md, JSON Format 3.0 specs (CN & EN)
├── download_whitelist.txt   # Optional proxy CDN allowlist
├── CONTRIBUTING.md          # Contribution & pre-submit verification policy
├── README.md / README_EN.md # Project overview & layout docs
└── go.mod
```

---

## 3. Build, Run & Verification Commands

Run all pre-submit checks before finishing any code or doc change:

```bash
# Formatting (must output nothing)
gofmt -l .

# Static analysis
go vet ./...

# Full offline test suite (no cache)
go test -count=1 ./...

# Verify compilation
go build ./...
```

Local run & release static builds:

```bash
# Run locally (default :8080, Web Studio at http://127.0.0.1:8080/ui)
go run ./cmd/omniclip

# Cross-compile static binary (example: Linux amd64)
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o dist/omniclip ./cmd/omniclip
```

---

## 4. Architecture & Coding Conventions

### Unified JSON Format 3.0 Contract (`internal/contract`)
- All parse endpoints conform to `docs/视频解析统一JSON格式3.0.md` / `docs/Unified-Video-Parsing-JSON-Format-3.0.md`.
- Business failures must use `contract.AppError` / `contract.Fail` / `contract.FromError` with standard codes (`200`, `400`, `401`, `404`, `429`, `500`, `504`) and always serialize `data` as an empty JSON array `[]`.
- Timestamps use `contract.ShanghaiZone` (`Asia/Shanghai`, `2006-01-02 15:04:05`) without relying on OS `tzdata`.

### Platform Parsers & URL Routing (`internal/platforms/*`, `internal/shareurl`, `internal/server/platforms.go`)
- `internal/shareurl/rules.go` is the single source of truth for allowed hosts, short-link hosts, and credential host boundaries. Do not duplicate host whitelists ad hoc in parsers.
- **Registration order matters**: `douyinhome` must remain registered before `douyin` in both `internal/shareurl/rules.go` and `internal/server/platforms.go` so user profile URLs match `douyinhome` first.
- When adding or modifying a platform, route, or env var, keep these in sync:
  - `internal/shareurl/rules.go` and `internal/server/platforms.go`
  - `docs/openapi.yaml` (checked by `internal/server/openapi_test.go`)
  - `web/src/lib/platforms.ts` (and rebuild `web/` into `internal/webui/static/` if platform metadata/UI hints change)
  - `README.md`, `README_EN.md`, and `docs/USAGE.md`

### Testing Rules
- Every parser, server route, proxy rule, and security fix must have **offline, deterministic** unit tests.
- Use `internal/httpx/httpxtest` (`NewHostRewriteClient` / `HostRewriteTransport`) with local `httptest.Server` fixtures so tests exercise real production hostnames without making external network calls.
- Never import `net/http/httptest` in non-test production files.
- Changes affecting auth, cookies, proxy, headers, or SSRF must keep `internal/server/security_regression_test.go` passing and add targeted regression cases.

### Embedded Web Studio (`internal/webui/`)
- Frontend assets under `internal/webui/static/` are pure HTML, CSS, and native browser ES modules — no bundler or external CDN dependencies.
- Respect the strict CSP in `internal/webui/webui.go` (`script-src 'self'`, `connect-src 'self'`, `object-src 'none'`). Do not introduce inline scripts or external script/font URLs.
- `/ui` is the sole HTML entrypoint (`ServeIndex`); `ServeStaticAsset` intentionally blocks `.html` files and path traversal/dot segments.

---

## 5. Security Boundaries

- **SSRF & DNS Rebinding**: All outbound proxy and controlled redirect fetches must pass through `internal/ssrf` and `internal/shareurl` guards. Do not relax private/loopback IP blocking or TLS verification.
- **Credential Isolation**: Platform cookies (from env, request headers, or QR login sessions) may only be sent to hosts explicitly authorized for that platform in `internal/shareurl`. Never echo cookies, tokens, or API keys in responses, errors, or `slog` output.
- **Browser CDP QR Login (`douyin`, `xiaohongshu`)**: Local headless browser WebSocket connections are strictly restricted to loopback addresses; persisted session files belong only in configured session directories (`.sessions/` by default, gitignored).
- **Request & Rate Limits**: Preserve `MAX_PARSE_BODY_BYTES` (default 4 MiB), per-IP rate limiting (`RATE_LIMIT_RPS` / `RATE_LIMIT_BURST`), QR creation throttling, and `TRUST_PROXY_HEADERS=false` default.

---

## 6. Commit & Pull Request Guidelines

- Use **Chinese Conventional Commit** messages with an emoji prefix (简体中文提交说明).
- Preferred format: `<emoji> <type>(<scope>): <中文简要说明>`
  - Examples:
    - `✨ feat(webui): 新增前端 Commit 更新记录列表`
    - `🐛 fix(douyinhome): 修复主页游标分页遗漏尾部作品问题`
    - `♻️ refactor(auth): 简化平台扫码登录会话流程`
    - `📝 docs(repo): 更新中文提交信息规范`
- Keep `<type>` lowercase (`feat`, `fix`, `refactor`, `style`, `docs`, `perf`, `test`, `build`, `ci`, `chore`, etc.) and keep optional `<scope>` short and lowercase so frontend changelog categorization stays consistent; write the summary and optional multi-line body in concise Simplified Chinese.
- PRs should:
  - Clearly explain the change and motivation.
  - Note any migration or `.env` / environment variable impact (e.g., new or changed vars in `internal/server/config.go` or `docs/USAGE.md`).
  - Link related issues.
  - Include screenshots for UI updates (changes under `internal/webui/static/`).
- If database or schema migrations are introduced in the future, review generated migrations before committing them, and prefer adding a new migration over rewriting migration history that may already have been applied elsewhere.
