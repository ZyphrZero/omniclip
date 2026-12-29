<div align="center">
  <img src="./internal/webui/static/favicon.svg" width="72" height="72" alt="OmniClip" />
  <h1>OmniClip · 聚影</h1>
  <p><strong>Multi-site, watermark-free media parsing service</strong></p>
  <p>One link or share text in, watermark-free videos, images, live photos and music out · Pure Go single binary · Built-in web studio</p>
  <p>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-GPLv3-blue.svg" alt="GPLv3 License" /></a>
    <a href="https://go.dev/"><img src="https://img.shields.io/badge/Go-1.27%2B-00ADD8?logo=go&logoColor=white" alt="Go 1.27+" /></a>
    <a href="./go.mod"><img src="https://img.shields.io/badge/Dependencies-Stdlib%20Only-brightgreen" alt="Zero Dependencies" /></a>
    <a href="./docs/Unified-Video-Parsing-JSON-Format-3.0.md"><img src="https://img.shields.io/badge/JSON%20Contract-v3.0-blue" alt="JSON Format 3.0" /></a>
  </p>
  <p>
    <a href="https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FZyphrZero%2Fomniclip&project-name=omniclip&repository-name=omniclip&env=API_KEY&envDescription=Access%20key%20%28API_KEY%29%20to%20protect%20parsing%20APIs%2C%20streaming%20proxy%2C%20and%20Web%20Studio.%20Optional%20platform%20cookies%20%28e.g.%20BILIBILI_COOKIE%2C%20DOUYIN_COOKIE%29%20can%20be%20added%20later%20in%20Project%20Settings.&envLink=https%3A%2F%2Fgithub.com%2FZyphrZero%2Fomniclip%2Fblob%2Fmain%2FREADME_EN.md%23configuration"><img src="https://vercel.com/button" alt="Deploy with Vercel" /></a>
  </p>
  <p>
    <a href="./README.md">简体中文</a> · <strong>English</strong>
  </p>
</div>

---

## Contents

- [Overview](#overview)
- [Features](#features)
- [Supported Platforms](#supported-platforms)
- [Quick Start](#quick-start)
  - [One-Click Deploy to Vercel](#one-click-deploy-to-vercel)
- [Web Studio](#web-studio)
- [Configuration](#configuration)
- [API at a Glance](#api-at-a-glance)
- [Project Layout](#project-layout)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [Disclaimer](#disclaimer)
- [License & Acknowledgements](#license--acknowledgements)

## Overview

OmniClip (聚影, "gathering clips") aggregates parsers for 14 content platforms behind a single service. Paste a share text, short link, web URL or work ID from any supported platform and the service detects the platform automatically, returning watermark-free videos, original-quality image galleries, live photos, AI-generated originals, high-quality music and comment-section media. Every platform responds in the same [Unified JSON Format 3.0](./docs/Unified-Video-Parsing-JSON-Format-3.0.md).

The whole service is written with the Go standard library only and compiles into one self-contained executable, with the web studio embedded inside it.

## Features

- **Many sites, one entry point**: `/api/v1/parse` extracts the link from a whole share text and detects the platform; `/api/v1/parse/{platform}` targets a platform explicitly, and the batch endpoint parses many mixed links at once.
- **Original quality first**: original videos and images are preferred, with multi-bitrate fallback streams (`video_backup`), paired still image + video for live photos, and 7 NetEase quality levels with bilingual lyrics.
- **Comment-section media**: for Douyin, Xiaohongshu and X (Twitter), comments, replies and the watermark-free images / videos / live photos posted in comments can be extracted too.
- **Web QR login**: log in to Douyin and Xiaohongshu via local Chrome / Edge / Chromium CDP, or to Bilibili directly via its native Passport API without any browser. Sessions are persisted securely and reused for profile fetching, comment extraction, and Bilibili high-bitrate unlocking; raw cookies are never returned by the API.
- **Built-in web studio**: open `/ui` for a two-tier workspace organized into 3 functional domains and 9 sub-workspaces—Media Parse Hub, a parse-first Bilibili Download Workstation (including download defaults & engine diagnostics), and Auth & System Settings—with no separate frontend deployment.
- **Bilibili server-side high-speed downloader**: multi-threaded Range chunked downloads with resume across restarts, CDN mirror fallback, dual-mode muxing (full-featured `ffmpeg` when available, automatic zero-dependency pure-Go fMP4 lossless fallback otherwise), and companion asset extraction (cover, subtitles, danmaku, chapters, NFO/JSON metadata).
- **Anti-hotlink streaming proxy**: `/api/v1/proxy` sets the right platform `Referer` automatically and supports `Range/206` seeking, `HEAD` probing, on-the-fly pure-Go DASH audio/video muxing, and RFC 5987 attachment downloads.
- **Hardened by default**: SSRF protection (public-IP validation, IP pinning at dial time against DNS rebinding), controlled short-link expansion, per-domain cookie isolation, strict TLS 1.2+, response size limits, optional API key auth and per-IP rate limiting.
- **Zero-dependency single binary**: no third-party modules in `go.mod`; builds statically with `CGO_ENABLED=0` and runs in `scratch` / `distroless` containers (set `BILIBILI_DOWNLOAD_DIR=off` on read-only container filesystems to disable disk downloads).

## Supported Platforms

| Platform | Route (common aliases) | Content | Credentials |
| --- | --- | --- | --- |
| Douyin | `douyin` (`dy`, `iesdouyin`) | Video / gallery / live photo, original-quality link, multi-bitrate, play counts, comments & comment media | None; comments can use a QR session |
| Douyin profile | `douyinhome` (`douyin-home`, `dyzy`) | Paginated author works (Douyin ID, profile share link or `sec_uid`) | QR session or `DOUYIN_COOKIE` |
| Xiaohongshu / RedNote | `xiaohongshu` (`xhs`, `rednote`) | Video / original images / live photo, multi-codec streams, offline `initial_state` parsing, comments & comment media | None; optional QR session |
| Bilibili | `bilibili` (`bili`, `b23`) | UGC video/multi-part (`?p=N`), Bangumi (`ep`/`ss`/`md`), Cheese courses, UP space, favlist (`ml`), collections/series, DASH streams & high-speed downloader | None; QR session or cookie unlocks 1080P+/4K/8K & VIP audio |
| Kuaishou | `kuaishou` (`ks`) | Video / gallery | None |
| Weibo | `weibo` (`wb`) | Video (4K–360P) / images / live photo | None (automatic visitor handshake) |
| Toutiao | `toutiao` | Video / image posts | None |
| Doubao AI | `doubao` | Chat images, watermark-free original video (`mode=video/duihua`) | None for chat shares; direct video shares need credentials |
| Jimeng AI | `jimeng` (`dreamina`) | AI-generated video / images | None |
| NetEase Cloud Music | `netease` (`wyy`, `music163`) | Audio link, 7 quality `level`s, bilingual lyrics | None; cookie unlocks lossless / master |
| Pipixia | `pipixia` (`ppx`) | Video / gallery | None |
| Pipigx | `pipigx` (`ippzone`) | Video / image posts | None |
| Zuiyou | `zuiyou` (`izuiyou`) | Video / image posts / voice metadata | None |
| X (Twitter) | `twitter` (`x`, `twitter-home`, `x-home`) | Multi-bitrate MP4 / GIF / `:orig` galleries, mixed media, NoteTweet long text, comments & comment media, user timelines / highlights / likes, and hashtag / advanced search | None for public single tweets; cookie (`auth_token` + `ct0` or `cookies.txt`) unlocks gated tweets, comments, timelines & search |

> All optional credentials are injected via environment variables, request headers or QR sessions; nothing is hard-coded in the source.

## Quick Start

Only **Go 1.27+** is required: no other dependencies and no C compiler.

```bash
# Run the tests
go vet ./...
go test -count=1 ./...

# Run directly (listens on :8080 by default)
go run ./cmd/omniclip
```

Then open <http://127.0.0.1:8080/ui> to use the web studio.

Pre-built frontend assets are already checked into `internal/webui/static/`. If you modify the Web Studio source under `web/`, lint and rebuild the static bundle directly into `internal/webui/static/`:

```bash
cd web && npm install && npm run lint && npm run build
```

Build a single static executable (`internal/webui/static/` is bundled via `//go:embed`, keeping zero third-party Go dependencies in `go.mod` and no `go.sum`):

```bash
# Linux amd64
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o dist/omniclip ./cmd/omniclip

# Windows amd64
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o dist/omniclip.exe ./cmd/omniclip

# macOS Apple Silicon
CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -trimpath -ldflags="-s -w" -o dist/omniclip ./cmd/omniclip
```

<details>
<summary>Windows PowerShell</summary>

```powershell
$env:CGO_ENABLED="0"; $env:GOOS="windows"; $env:GOARCH="amd64"
go build -trimpath -ldflags="-s -w" -o dist/omniclip.exe ./cmd/omniclip
```

</details>

On `SIGINT` / `SIGTERM` the server cancels in-flight HTTP request contexts, drains active connections, flushes Bilibili download chunk offsets to disk, and exits cleanly.

### One-Click Deploy to Vercel

Click the button below to clone and deploy OmniClip to Vercel using the Go Framework Preset ([`vercel.json`](./vercel.json) + [`cmd/server/main.go`](./cmd/server/main.go), with the `/ui` Web Studio embedded inside the binary):

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FZyphrZero%2Fomniclip&project-name=omniclip&repository-name=omniclip&env=API_KEY&envDescription=Access%20key%20%28API_KEY%29%20to%20protect%20parsing%20APIs%2C%20streaming%20proxy%2C%20and%20Web%20Studio.%20Optional%20platform%20cookies%20%28e.g.%20BILIBILI_COOKIE%2C%20DOUYIN_COOKIE%29%20can%20be%20added%20later%20in%20Project%20Settings.&envLink=https%3A%2F%2Fgithub.com%2FZyphrZero%2Fomniclip%2Fblob%2Fmain%2FREADME_EN.md%23configuration)

1. **Configure your access secret (`API_KEY`)**: The Vercel deploy wizard prompts for `API_KEY` so your public deployment is protected from unauthorized API and proxy abuse. Optional platform credentials (`BILIBILI_COOKIE`, `DOUYIN_COOKIE`, `XIAOHONGSHU_COOKIE`, `NETEASE_COOKIE`, etc.) can be added anytime under **Project Settings → Environment Variables** (see [`.env.example`](./.env.example)).
2. **Open Web Studio or call the API**: After deployment, open `https://<your-project>.vercel.app/` in a browser (Vercel automatically redirects HTML browser requests to `/ui`) and enter your `API_KEY` on the unlock gate screen. API callers hitting `/` or `/api/v1/*` still receive JSON and authenticate via `X-API-Key`, `Authorization: Bearer <API_KEY>`, or `?key=<API_KEY>`; `/healthz` and `/openapi.yaml` stay public.
3. **Automatic Vercel adaptation & limits**: When `VERCEL=1` is present, OmniClip automatically enables `TRUST_PROXY_HEADERS=true` (so per-IP rate limiting uses Vercel's real client IP headers), disables the disk-backed Bilibili download engine by default (for Vercel's read-only deployment filesystem; `/api/v1/proxy` streaming downloads still work), and points temporary session directories to `/tmp`. Because Vercel serverless instances have no local Chrome and `/tmp` is ephemeral across cold starts, Douyin/Xiaohongshu CDP QR login is unavailable on Vercel—configure platform cookies via Vercel environment variables instead.

## Web Studio

The built-in studio lives at `/ui`. The page itself opens without an API key; if server-side auth is enabled, enter the key in the page (it is kept only in the current browser tab). Its source lives in `web/` (React + TypeScript + Vite 8 + Tailwind CSS + oxlint + shadcn/ui) and compiles directly into `internal/webui/static/` for `//go:embed`, enforcing a strict `script-src 'self'` CSP with no inline scripts or external CDN requests.

| Functional Domain | Sub-Workspace (Route) | What it does |
| --- | --- | --- |
| **Media Parse Hub**<br>(`?view=parse`) | **Single Parse** (`single`, default `/ui`) | Automatic 14-platform detection; online stream/codec switching, full-screen gallery with bulk save, live photo playback, bilingual lyrics, comment media, and grouped advanced options; hands Bilibili links off to the Bilibili Workstation for episode picking |
| | **Batch Extract & Parse** (`batch`) | Paste mixed text, pre-extract and de-duplicate links, pick items, and parse in concurrent chunks; export JSON, copy direct links, or stage Bilibili items into the Bilibili Workstation (without auto-downloading) |
| | **Author Profile Collector** (`author`) | Dual-platform cursor pagination for Douyin creator profiles and X (Twitter) user timelines, highlights, likes, and hashtag/advanced search; includes X profile banner cards, date-range filters, Shift-range selection, and bulk save |
| **Bilibili Download Workstation**<br>(`?view=bili`) | **Link Parser & Episode Picker** (`parser`) | Non-direct, staged download workflow: parse first to expand multi-part UGC, Bangumi, Cheese courses, favlists, collections, or UP-space works into an episode table (with range selection like `1-12`, section filters, search, and pagination), then configure quality, codec, audio track, container, danmaku/subtitles/cover/metadata sidecars, and filename template before explicitly enqueueing |
| | **Active Queue** (`active`) | Manage queued, active, muxing, paused, and failed tasks with live stage progress, speed, warnings, search, pause/resume/retry/cancel, and batch queue controls |
| | **Completed Archive** (`completed`) | Search finished tasks with muxer/codec/size badges, save main output files and cover/subtitle/danmaku/metadata companion assets, or run batch cleanup |
| | **Defaults & Engine** (`defaults`) | Configure default Bilibili stream/container/sidecar preferences, build filename templates visually with live preview, and inspect FFmpeg / pure-Go fMP4 engine diagnostics |
| **Auth & System Settings**<br>(`?view=settings`) | **Platform QR Login** (`sessions`) | Douyin, Xiaohongshu (with site selector), and Bilibili (browserless native Passport API) QR login; inspect redacted sessions, log out, and return directly to the originating workspace |
| | **API Key & Cookies** (`credentials`) | Manage `X-API-Key` and temporary platform cookies/tokens isolated strictly to the current browser tab's `sessionStorage` |

Dark and light themes are supported. Deep-link to any sub-workspace via `/ui?view=<parse|bili|settings>&sub=<subview>` (e.g. `/ui?view=bili&sub=parser` or `/ui?view=settings&sub=sessions`); legacy `?tab=single|batch|douyinhome|downloads|auth` URLs remain backward-compatible and automatically normalize to the matching workspace.

## Configuration

Everything is configured through environment variables, and all of them are optional. For local runs, copy [`.env.example`](./.env.example) to `.env` in the working directory—OmniClip automatically loads `.env` at startup without overriding already-set OS, shell, or Vercel environment variables (`.env` / `.env.*` are excluded in `.gitignore` and `.vercelignore`).

### Server

| Variable | Default | Description |
| --- | --- | --- |
| `LISTEN_ADDR` (or `ADDR`) | `:8080` | Full listen address; takes precedence over `PORT` |
| `PORT` | `8080` | Listen port |
| `API_KEY` | empty (no auth) | When set, all endpoints except `/healthz`, `/openapi.yaml`, `/api/v1/openapi.yaml`, and the `/ui` static shell require `X-API-Key`, `Authorization: Bearer` or `?key=` |
| `PARSE_TIMEOUT_SEC` | `25` | Per-parse timeout; raised to 60 s automatically when comment extraction is on |
| `AUTH_TIMEOUT_SEC` | `30` | Timeout for QR login requests |
| `PROXY_TIMEOUT_SEC` | `300` | Maximum duration of one proxied transfer |
| `MAX_PARSE_BODY_BYTES` | `4194304` | Request body limit for parse and Bilibili download create/resume endpoints (4 MiB) |
| `RATE_LIMIT_RPS` / `RATE_LIMIT_BURST` | `30` / `60` | Per-IP global rate limit; `RATE_LIMIT_RPS=0` disables it (when enabled, QR creation and Bilibili download creation also enforce dedicated `0.2 RPS/burst 3` and `1 RPS/burst 10` limiters) |
| `TRUST_PROXY_HEADERS` | `false` (`true` on Vercel) | Set to `true` behind a trusted reverse proxy to honor `X-Forwarded-For`; defaults to `true` automatically on Vercel (override with `false` if needed) |
| `PROXY_WHITELIST_FILE` | empty | Proxy target domain whitelist file, e.g. `./download_whitelist.txt` |
| `PROXY_ALLOWED_SUFFIXES` | empty | Comma-separated allowed proxy domain suffixes |
| `LOG_LEVEL` / `LOG_FORMAT` | `info` / `json` | Log level and format (`json` / `text`) |

### Platform credentials

A single request can override these with the `X-Platform-Cookie`, `X-Rednote-Cookie` or `X-Tt-Token-Supplement` headers. Cookies are only sent to the matching platform's verified HTTPS main domains, never during short-link expansion.

| Variable | Platform | Description |
| --- | --- | --- |
| `DOUYIN_COOKIE` | Douyin / Douyin profile | Fallback login for profile fetching and comments (priority: request cookie > QR session > this variable) |
| `XIAOHONGSHU_COOKIE` / `REDNOTE_COOKIE` | Xiaohongshu / RedNote | Strictly isolated per domain |
| `BILIBILI_COOKIE` | Bilibili | With `SESSDATA`, unlocks 1080P+ (priority: request cookie > QR session > this variable) |
| `NETEASE_COOKIE` | NetEase Cloud Music | With `MUSIC_U`, unlocks lossless / Hi-Res / master (priority: request cookie > QR session > this variable) |
| `DOUBAO_COOKIE` / `DOUBAO_TOKEN_SUPPLEMENT` | Doubao | Either one for direct video shares; not needed for chat shares |
| `TWITTER_COOKIE` (or `X_COOKIE`) | X (Twitter) | With `auth_token` + `ct0` (or Netscape `cookies.txt` content), unlocks age-restricted tweets, comments, user timelines/highlights/likes, and hashtag/advanced search |
| `TWITTER_PROXY` (or `X_PROXY`) | X (Twitter) | Host-scoped outbound proxy strictly for X domains & `twimg.com`: `system` (default, honors `HTTPS_PROXY`/`HTTP_PROXY`), `direct`, or explicit `http(s)://` / `socks5://` URL |
| `WEIBO_COOKIE`, `KUAISHOU_COOKIE`, `TOUTIAO_COOKIE`, `JIMENG_COOKIE` | Respective platform | Optional fallback cookies |

### QR login & lightweight headless runtime

Douyin and Xiaohongshu QR login uses a pure-stdlib CDP client that prioritizes standalone lightweight `chrome-headless-shell` binaries or connects directly to an external lightweight CDP service via `BROWSER_CDP_URL` (e.g. `chromedp/headless-shell` with zero local browser binary, full desktop Chromium, Node.js, or Playwright required); Bilibili and NetEase Cloud Music use native official APIs with a pure-stdlib QR PNG generator and need no browser at all. Regular single-item parsing never starts a headless session.

| Variable | Default | Description |
| --- | --- | --- |
| `DOUYIN_SESSION_DIR` | `<UserConfigDir>/omniclip/douyin` | Douyin session directory (directory `0700`, files `0600`) |
| `XHS_SESSION_DIR` | `<UserConfigDir>/omniclip/xiaohongshu` | Xiaohongshu session directory |
| `BILIBILI_SESSION_DIR` | `<UserConfigDir>/omniclip/bilibili` | Bilibili session directory (native API, no browser required) |
| `NETEASE_SESSION_DIR` | `<UserConfigDir>/omniclip/netease` | NetEase Cloud Music session directory (native API, no browser required) |
| `BROWSER_BIN` / `DOUYIN_BROWSER_BIN` / `XHS_BROWSER_BIN` | auto-detects `chrome-headless-shell` first | Path to lightweight `chrome-headless-shell` or browser binary |
| `BROWSER_CDP_URL` / `DOUYIN_CDP_URL` / `XHS_CDP_URL` | empty | External lightweight CDP endpoint (e.g. `http://127.0.0.1:9222` or `http://headless-shell:9222`) |
| `DOUYIN_BROWSER_PROXY` / `XHS_BROWSER_PROXY` | `direct` | Local headless proxy: `direct`, `system` or a proxy URL |

### Bilibili high-speed download engine

Supports dual-mode muxing: when `ffmpeg` is available it enables full-featured MP4/MKV muxing, MP3 transcoding, embedded covers and chapters; without `ffmpeg` it automatically falls back to the zero-dependency pure-Go fMP4 lossless muxer. Graceful shutdown flushes active chunk offsets cleanly to disk.

| Variable | Default | Description |
| --- | --- | --- |
| `BILIBILI_DOWNLOAD_DIR` | `.downloads/bilibili` (disabled on Vercel) | Jailed directory for downloaded media, companion assets and `.state/` metadata (set explicitly to `""` or `off`/`false`/`none`/`disabled` to disable; automatically disabled on Vercel unless explicitly set) |
| `BILIBILI_DOWNLOAD_CONCURRENCY` | `2` (`1..8`) | Maximum concurrent active download tasks |
| `BILIBILI_DOWNLOAD_THREADS` | `4` (`1..10`) | Default Range download worker threads per file |
| `BILIBILI_DOWNLOAD_CHUNK_MB` | `4` (`1..32`) | Range chunk size in MiB |
| `BILIBILI_DOWNLOAD_MERGE_CONCURRENCY` | `1` (`1..4`) | Maximum concurrent FFmpeg / fMP4 mux jobs |
| `BILIBILI_DOWNLOAD_SPEED_LIMIT_KB` | `0` (unlimited) | Default per-task speed limit in KB/s |
| `BILIBILI_DOWNLOAD_FILENAME_TEMPLATE` | empty (default template) | Output filename template (empty uses `{title}<_P{page}_{part}>_{bvid}_{quality}`) |
| `BILIBILI_DOWNLOAD_CDN_MIRROR_FALLBACK` | `true` | Enable Layer 2 official UPOS CDN mirror fallback |
| `FFMPEG_PATH` | auto-detected from `PATH` | Optional explicit path to the `ffmpeg` binary |

## API at a Glance

| Endpoint | Description |
| --- | --- |
| `GET\|POST /api/v1/parse` | Aggregated parsing with automatic platform detection |
| `GET\|POST /api/v1/parse/{platform}` | Parse with a specific platform |
| `POST /api/v1/parse/batch` | Batch parsing (up to 10 per call; `extract_only` extracts up to 50 links) |
| `GET /api/v1/platforms` | Registered platforms |
| `GET /api/v1/proxy` | Anti-hotlink streaming proxy (`audio_url`/`audioproxyurl` live DASH muxing, `dl=1`, optional `filename`) |
| `GET /api/v1/bilibili/downloads/config` | Inspect Bilibili download engine capability (FFmpeg vs pure-Go fMP4) and defaults |
| `GET\|POST /api/v1/bilibili/downloads` | List tasks & summary / enqueue single or batch Bilibili download tasks |
| `GET\|DELETE /api/v1/bilibili/downloads/{id}` | Inspect task progress / delete task and optionally remove files |
| `POST /api/v1/bilibili/downloads/{id}/pause\|resume` | Pause (preserving chunk offsets) / resume or retry a task |
| `GET\|HEAD /api/v1/bilibili/downloads/{id}/file` | Download output or `?asset=` file (`Range/206`, `?inline=1`, `?key=`) |
| `/api/v1/auth/{platform}/qrcode/create\|image\|status` | QR login flow |
| `GET /api/v1/auth/{platform}/session`, `POST /api/v1/auth/{platform}/logout` | Inspect / clear the login session |
| `GET /healthz` | Health check |
| `GET /openapi.yaml` | OpenAPI 3.0.3 spec, importable into Swagger UI / Apifox / Postman |

```bash
# Aggregated parsing: paste the whole share text
curl -X POST "http://127.0.0.1:8080/api/v1/parse" \
  -H "Content-Type: application/json" \
  -d '{"url": "Open Douyin to watch https://v.douyin.com/xxxx/"}'

# Batch parsing
curl -X POST "http://127.0.0.1:8080/api/v1/parse/batch" \
  -H "Content-Type: application/json" \
  -d '{"urls": ["https://v.douyin.com/xxxx/", "https://b23.tv/BV1xx411c7mD"]}'

# Extra parameters: Bilibili part, NetEase quality
curl "http://127.0.0.1:8080/api/v1/parse/bilibili?url=https://www.bilibili.com/video/BV1xx411c7mD&p=2"
curl "http://127.0.0.1:8080/api/v1/parse/netease?url=https://music.163.com/song?id=186016&level=lossless"
```

Example response (trimmed):

```json
{
  "code": 200,
  "msg": "解析成功",
  "data": {
    "type": "video",
    "title": "Sample video title",
    "author": { "name": "Sample author", "id": "author_001", "avatar": "https://example.com/avatar.jpg" },
    "cover": "https://example.com/cover.jpg",
    "url": "https://example.com/original_video.mp4",
    "quality": "original",
    "duration": 15.25,
    "images": [],
    "live_photo": [],
    "video_backup": [{ "label": "1080p", "url": "https://example.com/video_1080p.mp4", "codec": "h265" }],
    "extra": { "statistics": { "play_count": 125800, "digg_count": 3200 } }
  }
}
```

On business errors `data` is always an empty array, e.g. `{"code":400,"msg":"请输入有效的链接","data":[]}`. See [Unified JSON Format 3.0](./docs/Unified-Video-Parsing-JSON-Format-3.0.md) for the full field reference.

## Project Layout

```text
omniclip/
├── cmd/
│   ├── omniclip/          # Local / single-binary entrypoint
│   └── server/            # Vercel Go Framework Preset entrypoint
├── internal/
│   ├── contract/          # Unified JSON Format 3.0 contract
│   ├── registry/          # Parser registry and aggregated dispatch
│   ├── shareurl/          # Platform host whitelist, credential domain boundaries, short-link expansion
│   ├── platforms/         # 14 platform parsers (all with offline unit tests)
│   ├── proxy/             # Anti-hotlink streaming proxy
│   ├── server/            # Middleware and REST routes
│   ├── webui/             # Embedded web studio (go:embed static/, served at /ui)
│   ├── ssrf/              # SSRF protection
│   └── httpx/             # HTTP client helpers
├── web/                   # Web Studio frontend source (React + TypeScript + Vite 8 + oxlint + shadcn/ui -> internal/webui/static/)
├── docs/                  # Usage guide, OpenAPI spec, JSON 3.0 spec
├── vercel.json            # Vercel Go runtime deployment config
├── .env.example           # Example environment variables (API_KEY & optional platform cookies)
└── download_whitelist.txt # Optional proxy CDN whitelist
```

## Documentation

- [Usage guide](./docs/USAGE.md) (Chinese): deployment, every environment variable, all routes and examples
- [OpenAPI 3.0.3 spec](./docs/openapi.yaml): also served at `GET /openapi.yaml` while running
- [Unified JSON Format 3.0](./docs/Unified-Video-Parsing-JSON-Format-3.0.md) ([中文](./docs/视频解析统一JSON格式3.0.md))

## Contributing

Issues and Pull Requests are welcome. Please review [CONTRIBUTING.md](./CONTRIBUTING.md) for coding conventions and local pre-submit checks before opening a PR.

## Disclaimer

This project is for technical research and learning only and **must not be used for any unlawful purpose**.

Copyright and related rights in any videos, images, live photos, music or AI-generated content obtained through this project belong to the original platforms and rights holders. Users are responsible for obtaining any necessary authorization and for using such content lawfully; any consequences of using this project are borne by the user. Rights holders who believe their rights are infringed are welcome to get in touch.

## License & Acknowledgements

Released under the **[GNU General Public License v3.0 (GPL-3.0-only)](./LICENSE)** (SPDX: `GPL-3.0-only`).

Acknowledgements: OmniClip is a full Go rewrite of the open-source project [jiuhunwl/short_videos](https://github.com/jiuhunwl/short_videos). Thanks to the original author for their work. The upstream MIT copyright and permission notice is preserved in [NOTICE](./NOTICE).
