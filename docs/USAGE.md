# OmniClip 聚影 · 架构与使用手册

> **运行时要求**：Go `1.27+`（**零第三方外部依赖**，仅依赖 Go 标准库，单二进制跨平台开箱即用）  
> **数据契约**：严格遵循 [视频解析统一 JSON 格式 3.0](./视频解析统一JSON格式3.0.md)  
> **OpenAPI 规范**：[openapi.yaml](./openapi.yaml)（在线端点 `GET /openapi.yaml`、`GET /api/v1/openapi.yaml`，支持直接导入 Swagger UI / Apifox / Postman）  

---

## 一、核心特性与架构概览

1. **零依赖单二进制部署**：采用纯 Go 1.27 标准库将 14 个平台解析与防盗链流式代理统一收敛为单个原生可执行文件，无需 PHP-FPM、Nginx Rewrite、Composer 或 Python C 扩展。
2. **进程内聚合路由与单一域名规则源**：`internal/shareurl` 统一维护 14 平台精确主机白名单（无裸关键词子串匹配、拒绝媒体 CDN 误路由）与凭据主域边界；`internal/registry` 直接在内存完成分享口令 URL 提取、聚合精确识别及单平台入口前置校验（未知域或跨平台域零出站请求直接返回 `400`），彻底消除跨进程自回环 HTTP 请求开销与 `Host` 头 SSRF 风险。
3. **纯现代 RESTful API 与 OpenAPI 3.0.3 规范**：统一暴露 20 个现代 Go 接口（`/`、`/healthz`、`/openapi.yaml`、`/api/v1/openapi.yaml` 及 `/api/v1/*` 解析/批量/代理/Web 扫码认证/B 站高速下载路由），内置 `docs/openapi.yaml` 嵌入下发，可直接对接下游 API 网关与 Swagger UI / Apifox / Postman。
4. **纵深安全防护与凭据隔离**：
   - 上游请求全面启用 **TLS 1.2+ 严格证书校验**、**32 KiB 响应头上限** 与 `io.LimitReader` 响应体上限（防 OOM 与 Gzip 解压炸弹）；带 `ssrf.Guard` 的默认 `httpx` 客户端与 `proxy` 均显式设置 `Proxy: nil`，禁用隐式 `HTTP_PROXY` 环境变量以防绕过 SSRF Guard；
   - `internal/ssrf` 校验 URL 长度（`<= 8192`）、空白/控制字符/反斜杠、默认 `http:80`/`https:443` scheme-port 一致性及 `net/netip` IPv4/IPv6/IPv4-mapped IPv6 公网单播地址（拦截回环、私网、链路本地、CGNAT、阿里云/AWS 云元数据及八进制/十六进制/十进制混淆地址），并在 `DialContext` 层**逐跳锁定已验证公网 IP** 彻底防御 DNS Rebinding 与 302 跳转 SSRF；
   - `internal/shareurl.Resolve` 统一受控展开已登记短链（3～4 跳上限、独立 5 秒预算、环路检测、逐跳同平台与拆包二次校验、仅认 `301/302/303/307/308` 且拒绝多 `Location` 头、短链阶段零业务 Cookie 发送）；非短链无合法作品路径零网络请求拒绝；业务 Cookie 仅在命中 `shareurl.AllowsCredentials` 的 HTTPS 平台主域时发送（绝不发往 `v.kuaishou.com`、`v.m.chenzhongtech.com`、`xhslink.*`、`xhs.com` 等非主域）；
   - 内置可选常量时间 `X-API-Key` 鉴权、按 IP 令牌桶限流（自动清理过期桶防内存泄漏）、CORS `OPTIONS -> 204` 预检、Panic 自动恢复与 `log/slog` 结构化日志。
5. **零缓冲 403 流式防盗链代理与 B 站服务端高速下载引擎**：`internal/proxy` 支持明文 `url` 与 Base64 `proxyurl`、可选 DASH `audio_url`/`audioproxyurl` 纯 Go fMP4 无损混流、`filename` RFC 5987 安全下载命名、`type=auto` 多平台自动匹配 `Referer`、`Range`/`206` 拖动播放与 `HEAD` 探测；`internal/platforms/bilibili` 内置多线程 Range 分片断点续传下载队列（双模式：`ffmpeg` 全功能封装 / 零外部依赖纯 Go fMP4 无损降级）与附属资源（封面/字幕/弹幕/章节/NFO-JSON 元数据）提取。
6. **现代化双层架构内嵌 Web 工作台（`/ui`）**：`web/` 目录采用 React + TypeScript + Vite 8 + Tailwind CSS + oxlint + shadcn/ui 构建三大功能域与九个子工作区（兼容旧版 `?tab=` 深链自动映射）：
   - **媒体解析中心（`?view=parse`）**：包含 `单作品解析 (single)`、`批量混排提取 (batch)` 与 `作者主页采集 (author)`；
   - **B 站下载工作站（`?view=bili`）**：非直下式分阶段下载工作流，涵盖 `链接解析与选集 (parser)`（先解析展开分 P / 番剧 / 课堂 / 收藏夹 / 合集 / UP 空间剧集表，支持区间勾选与分节筛选，再配置画质 / 编码 / 音轨 / 弹幕 / 字幕 / 封面 / 命名模板后显式入队）、`正在下载 (active)`、`下载完成 (completed)` 与 `默认偏好与引擎 (defaults)`；
   - **认证与系统设置（`?view=settings`）**：包含 `平台扫码登录 (sessions)` 与 `访问密钥与 Cookie (credentials)`（`sessionStorage` 标签页级隔离）；
   前端编译产物直接输出至 `internal/webui/static/`（`base: '/ui/'`，严格遵循 `script-src 'self'` CSP，零内联脚本、零外部 CDN 依赖），由 `internal/webui` 通过 `//go:embed static` 内嵌至单二进制中，`go.mod` 始终保持零第三方 Go 依赖且无 `go.sum`。

### 项目包结构

```text
omniclip/
├── cmd/
│   ├── omniclip/              # 单二进制主程序入口（装配 14 平台、代理与优雅停机服务）
│   └── server/                # Vercel Go Framework Preset 标准入口（监听 PORT）
├── internal/
│   ├── contract/              # 3.0 JSON 契约（16 固定基础字段、失败 data:[]、东八区时间、文件大小格式化）
│   ├── ssrf/                  # net/netip 公网地址校验、scheme-port 绑定、非法字符/混淆 IP 拦截、IP 锁定 DialContext
│   ├── httpx/                 # Keep-Alive 连接池、严格 TLS、32KiB 响应头上限、默认禁隐式 Proxy、单 Location 重定向与 URL 提取
│   │   └── httpxtest/         #   离线测试域名透明重写辅助包（不引入生产二进制）
│   ├── shareurl/              # 14 平台精确主机白名单、凭据主域边界（AllowsCredentials）与受控短链展开单一规则源
│   ├── registry/              # 统一 Parser / Matcher 接口、无裸词聚合分发与单平台前置域名校验闸门
│   ├── proxy/                 # 零缓冲流式 403 防盗链代理（支持 Range/206、HEAD、auto Referer）
│   ├── server/                # HTTP 中间件链、现代 /api/v1/* REST 路由与 OpenAPI 规范端点
│   ├── webui/                 # 内嵌 Web 工作台（//go:embed static，严格 CSP，唯一 HTML 入口 /ui）
│   └── platforms/             # 14 大平台独立解析包（均配备离线 httptest 单元测试）
│       ├── douyin/            #   抖音（免 Cookie 视频/图集/实况 + 原画 302 + 多码率备份 + Web 扫码登录 + 评论普通图/实况提取）
│       ├── douyinhome/        #   抖音主页批量作品解析
│       ├── doubao/            #   豆包 AI（单视频 + 对话无水印图文/视频提取）
│       ├── jimeng/            #   即梦 AI（无水印视频 + 图集）
│       ├── kuaishou/          #   快手（视频 + 图集）
│       ├── xiaohongshu/       #   小红书（视频 + 原图图集 + Live Photo 实况 + Web 扫码登录 + 评论图片/实况提取）
│       ├── bilibili/          #   哔哩哔哩（UGC/番剧/课堂/空间/收藏夹/合集 + WBI/bili_ticket + 扫码登录 + 多线程断点续传高速下载引擎）
│       ├── weibo/             #   微博（多画质组件接口 + 自动访客 Visitor 降级 + 图文/实况）
│       ├── toutiao/           #   今日头条（多画质视频 + 微头条图集）
│       ├── pipixia/           #   皮皮虾（无水印原视频 + 图集）
│       ├── pipigx/            #   皮皮搞笑（视频 + 图文）
│       ├── zuiyou/            #   最右（视频 + 图文 + 语音元数据）
│       ├── netease/           #   网易云音乐（纯标准库 AES-ECB/MD5 eapi + 3 路并发详情/歌词/音质）
│       └── twitter/           #   X (Twitter)（公开推文免登录 Syndication + GraphQL + 纯 Go X-Client-Transaction-ID 签名 + 评论/主页/亮点/喜欢/标签高级搜索）
├── web/                       # Web 工作台前端源码（React + TypeScript + Vite 8 + oxlint + shadcn/ui，构建输出至 internal/webui/static/）
│   ├── public/                #   静态图标资源（favicon.svg）
│   ├── src/                   #   React 三大功能域 / 九子工作区组件、shadcn/ui 基础库与 3.0 API SDK
│   ├── package.json           #   前端脚本（dev / lint / typecheck / build）
│   └── vite.config.ts         #   Vite 8 配置（base: '/ui/'，outDir: '../internal/webui/static'）
├── docs/
│   ├── openapi.yaml
│   ├── embed.go
│   ├── USAGE.md
│   └── 视频解析统一JSON格式3.0.md
├── vercel.json                # Vercel Go 运行时配置（framework: go）
└── .env.example               # 环境变量模板（含 API_KEY 与平台可选凭证）
```

---

## 二、编译、测试与运行

### 1. 运行静态检查与离线单元测试

```bash
go vet ./...
go test -v ./...
```

### 2. 本地直接运行

```bash
go run ./cmd/omniclip
```

服务默认监听 `:8080`（可通过 `PORT` 或 `LISTEN_ADDR` 修改），收到 `SIGINT`（Ctrl+C）或 `SIGTERM` 时自动取消进行中的 HTTP 请求上下文、在 15 秒窗口内排空连接，并冲刷 B 站下载分片续传断点与关闭浏览器/解析器资源后退出。

### 3. 编译生产单二进制

```bash
# Linux amd64（推荐静态无 CGO 编译，可直接放入 scratch / distroless / alpine 镜像；只读根文件系统容器可设 BILIBILI_DOWNLOAD_DIR=off 禁用落盘下载）
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o dist/omniclip ./cmd/omniclip

# Windows amd64
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o dist/omniclip.exe ./cmd/omniclip

# macOS Apple Silicon (arm64)
CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -trimpath -ldflags="-s -w" -o dist/omniclip ./cmd/omniclip
```

### 4. 构建与嵌入 Web 工作台前端（修改 `web/` 源码时）

仓库 `internal/webui/static/` 已包含预构建静态产物，仅编译或运行 Go 服务端时无需安装 Node.js。当修改 `web/` 下的前端源码（React + TypeScript + Vite 8 + oxlint + shadcn/ui）后，执行以下命令完成静态检查、类型校验并将静态包直接输出至 `internal/webui/static/`：

```bash
cd web && npm install && npm run lint && npm run build
```

- `npm run lint` 运行 `oxlint` 校验前端代码；`npm run build` 依次执行 `tsc --noEmit` 与 `vite build`，将产物输出到 `internal/webui/static/`（清空旧静态资源并生成 `/ui/assets/*`、`index.html` 与 `favicon.svg`）。
- 本地前端热更新联调可先启动 Go 后端（默认 `:8080`），再在 `web/` 下执行 `npm run dev`（默认 `http://127.0.0.1:5173/ui/`，自动代理 `/api` 与 `/healthz` 至 `http://127.0.0.1:8080`）。
- 前端构建完成后，`internal/webui` 继续通过 `//go:embed static` 将静态资源内嵌到单二进制中，执行 `CGO_ENABLED=0 go build` 即可产出零第三方 Go 依赖（`go.mod` 不变、无 `go.sum`）的独立可执行文件。

### 5. 一键部署到 Vercel（通过环境变量配置 `API_KEY` 密钥）

仓库根目录已提供 [`vercel.json`](../vercel.json)（声明 `"framework": "go"`）与 Vercel Go Framework Preset 标准入口 [`cmd/server/main.go`](../cmd/server/main.go)（自动读取 `PORT` 并内嵌 `/ui` 前端工作台与 `docs/openapi.yaml`），可通过下方按钮一键克隆并部署：

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FZyphrZero%2Fomniclip&project-name=omniclip&repository-name=omniclip&env=API_KEY&envDescription=%E8%AE%BE%E7%BD%AE%E6%9C%8D%E5%8A%A1%E8%AE%BF%E9%97%AE%E5%AF%86%E9%92%A5%20API_KEY%EF%BC%88%E7%94%A8%E4%BA%8E%E4%BF%9D%E6%8A%A4%E8%A7%A3%E6%9E%90%20API%E3%80%81%E6%B5%81%E5%BC%8F%E4%BB%A3%E7%90%86%E4%B8%8E%20Web%20%E5%B7%A5%E4%BD%9C%E5%8F%B0%EF%BC%9B%E5%A6%82%E9%9C%80%E5%B9%B3%E5%8F%B0%E7%99%BB%E5%BD%95%E6%80%81%EF%BC%8C%E5%8F%AF%E5%9C%A8%E9%83%A8%E7%BD%B2%E5%90%8E%E4%BA%8E%E7%8E%AF%E5%A2%83%E5%8F%98%E9%87%8F%E4%B8%AD%E8%A1%A5%E5%85%85%20BILIBILI_COOKIE%E3%80%81DOUYIN_COOKIE%20%E7%AD%89%EF%BC%89&envLink=https%3A%2F%2Fgithub.com%2FZyphrZero%2Fomniclip%2Fblob%2Fmain%2Fdocs%2FUSAGE.md)

- **配置访问密钥**：一键部署向导会引导填写 `API_KEY` 环境变量（也可在 Vercel 控制台 **Settings → Environment Variables** 随时修改并重新部署）。部署完成后：
  - 浏览器直接访问 `https://<你的域名>.vercel.app/` 会由 Vercel 边缘自动跳转至 `/ui` 进入全屏门禁页，输入 `API_KEY` 验证通过后即可解锁全部解析与代理能力；
  - API 客户端请求 `/` 与 `/api/v1/*` 保持原有 JSON 契约，通过 `X-API-Key: <API_KEY>`、`Authorization: Bearer <API_KEY>` 或 `?key=<API_KEY>` 鉴权；`/healthz` 与 `/openapi.yaml` 保持免鉴权。
- **配置可选平台凭证与代理白名单**：如需在 Vercel 上使用登录态能力（B 站 1080P+/4K、抖音主页/评论、网易云无损、豆包直接视频分享等），可在项目环境变量中直接添加 `BILIBILI_COOKIE`、`DOUYIN_COOKIE`、`XIAOHONGSHU_COOKIE`、`REDNOTE_COOKIE`、`NETEASE_COOKIE`、`DOUBAO_COOKIE` / `DOUBAO_TOKEN_SUPPLEMENT` 等（模板见 [`.env.example`](../.env.example)）。如需限制代理目标域名，建议使用 `PROXY_ALLOWED_SUFFIXES` 环境变量。
- **Vercel 运行时自动适配说明（`VERCEL=1`）**：
  - `TRUST_PROXY_HEADERS` 默认切换为 `true`（读取 Vercel 边缘覆写的 `X-Forwarded-For` / `X-Real-IP` 以按真实访客 IP 限流，显式设为 `false` 可覆盖）；
  - `BILIBILI_DOWNLOAD_DIR` 默认关闭（避免在只读部署目录创建 `.downloads/bilibili` 导致冷启动失败；仍可通过 `/api/v1/proxy` 流式代理与纯 Go DASH 混流下载）；
  - 扫码会话默认目录自动回落至 `<TempDir>/omniclip_sessions/<platform>`（Vercel 无本机 Chrome，不支持抖音/小红书 CDP 扫码；`/tmp` 跨实例冷启动不持久化，建议优先使用环境变量 Cookie）。

---

## 三、环境变量配置清单

> **安全准则**：严禁在代码或配置文件中硬编码真实 Cookie 或密钥，所有凭证均通过环境变量或请求头动态注入。本地运行可直接复制 [`.env.example`](../.env.example) 为当前工作目录的 `.env`，服务启动时会自动读取且**不会覆盖**已设置的系统 / 终端 / Vercel 环境变量（`.env`、`.env.*` 已纳入 `.gitignore` 与 `.vercelignore`）。

### 1. 服务与中间件配置

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8080` | 监听端口（当 `LISTEN_ADDR` / `ADDR` 未设置时生效） |
| `LISTEN_ADDR` / `ADDR` | `:8080` | 完整监听地址，例如 `127.0.0.1:8080` 或 `0.0.0.0:9000` |
| `API_KEY` | 空（不启用鉴权） | 设置后开启访问鉴权（`/healthz`、`/openapi.yaml`、`/api/v1/openapi.yaml` 及内置 Web 工作台静态外壳 `/ui`、`/ui/*` 免鉴权）；客户端需在 `X-API-Key` 请求头（推荐）、`Authorization: Bearer <KEY>` 或 `?key=` 中携带密钥，校验失败返回 `{"code":401,"msg":"...","data":[]}` |
| `PARSE_TIMEOUT_SEC` | `25` | 单次解析请求上下文超时时间（秒）；当开启在线 `include_comments=1`（未传离线 `comments_data`）且配置值在 `[15s, 60s)` 区间内时，服务端会自动将有效超时扩容至 `60s`（`<15s` 短超时与 `>=60s` 长超时原样保留） |
| `AUTH_TIMEOUT_SEC` | `30` | 单次 Web 扫码创建二维码或状态轮询请求超时时间（秒） |
| `PROXY_TIMEOUT_SEC` | `300` | 单次媒体流式代理最大传输时间（秒） |
| `MAX_PARSE_BODY_BYTES` | `4194304`（4 MiB） | 解析端点以及 B 站下载任务创建/恢复端点（`POST /api/v1/bilibili/downloads`、`POST /api/v1/bilibili/downloads/{id}/resume`）请求体字节上限（兼容客户端预提取的 `initial_state` 与多页离线 `comments_data` JSON；超限时返回 400 并提示通过该环境变量调整） |
| `RATE_LIMIT_RPS` | `30` | 单客户端 IP 每秒令牌补充速率（设为 `0` 关闭限流；开启时 `/api/v1/auth/*/qrcode/create` 额外施加独立的 `0.2 RPS / Burst 3` 限流，`POST /api/v1/bilibili/downloads` 额外施加独立的 `1 RPS / Burst 10` 限流） |
| `RATE_LIMIT_BURST` | `60` | 单客户端 IP 突发令牌桶容量；超限返回 `{"code":429,"msg":"...","data":[]}` |
| `TRUST_PROXY_HEADERS` | `false`（Vercel 默认 `true`） | 部署在受信任反向代理（Nginx/Cloudflare）后时设为 `true`，才信任 `X-Forwarded-For` / `X-Real-IP` 提取真实客户端 IP；在 Vercel 运行时（`VERCEL=1`）下默认开启，显式设为 `false` 可覆盖 |
| `PROXY_WHITELIST_FILE` | 空（允许所有公网 80/443 域名） | 可选代理目标白名单文件路径（可直接指向仓库自带的 `download_whitelist.txt`） |
| `PROXY_ALLOWED_SUFFIXES` | 空 | 可选逗号分隔的代理允许域名后缀，例如 `douyinvod.com,douyinpic.com,byteimg.com,ibytedtos.com,zjcdn.com,weibocdn.com,sinaimg.cn,bilivideo.com,xhscdn.com,rednotecdn.com` |
| `LOG_LEVEL` | `info` | 结构化日志级别：`debug` / `info` / `warn` / `error` |
| `LOG_FORMAT` | `json` | 日志输出格式：`json`（默认）或 `text` |

### 2. 平台可选 / 增强 Cookie 环境变量

除 **`douyinhome`（抖音主页批量接口）** 因上游风控必须具备登录态（可通过请求 Cookie、抖音 Web 扫码持久化会话或 `DOUYIN_COOKIE` 提供）以及 **豆包直接视频分享**（无内嵌 `fallback_api` 需调用 `get_video_model` 时需二选一提供 `DOUBAO_COOKIE` / `DOUBAO_TOKEN_SUPPLEMENT`，对话分享免凭证）外，其余平台默认均免 Cookie 开箱即用；提供可选 Cookie 仅用于解锁更高画质、评论分页或会员无损音质。此外，单次请求也可通过请求头 `X-Platform-Cookie`（或 `X-Rednote-Cookie`、`X-Tt-Token-Supplement`）或参数 `cookie` 临时覆盖。所有业务 Cookie 均由 `internal/shareurl.AllowsCredentials` 严格隔离，短链展开阶段绝不发送业务 Cookie，仅向经校验的 HTTPS 平台主域附带（例如快手仅限 `kuaishou.com`/`www.kuaishou.com`/`m.kuaishou.com`，绝不发往 `v.kuaishou.com` 或 `v.m.chenzhongtech.com`；小红书主域与 `rednote.com` 凭据按域隔离，绝不发往 `xhslink.*` 或 `xhs.com`）。

| 环境变量 | 适用平台 | 是否必填 | 用途说明 |
| --- | --- | :---: | --- |
| `DOUYIN_COOKIE` | `douyinhome` / `douyin`（可选） | 主页需登录态（可复用扫码会话）/ 单作品免填 | 抖音主页作品 feed 批量拉取与单作品 `include_comments=1` 的备用登录 Cookie；两者均按 `请求 Cookie > 抖音 Web 扫码持久化会话 > DOUYIN_COOKIE` 优先级自动选用；单作品未开评论时 100% 免 Cookie / 免浏览器 |
| `BILIBILI_COOKIE` | `bilibili` | 可选 | 填入含 `SESSDATA` 的备用 Cookie 可通过 WBI 签名 DASH 解锁 1080P / 1080P+ / 1080P60 / 4K 高画质视频流与配套音频流（优先级：`请求 Cookie > B站 Web 扫码持久化会话 > BILIBILI_COOKIE`；未登录时走免登录 720P MP4 流程，亦支持 `format=mp4` / `codec=h264|h265|av1`；代理下载自动无损混流为完整有声 MP4） |
| `NETEASE_COOKIE` | `netease` | 可选 | 填入含 `MUSIC_U` 的 Cookie 可解锁无损 `lossless` / `hires` / `jymaster` 高音质 |
| `WEIBO_COOKIE` | `weibo` | 可选 | 微博自定义 Cookie（不填自动执行新浪 Visitor 访客握手获取临时凭证） |
| `KUAISHOU_COOKIE` | `kuaishou` | 可选 | 快手高风控场景备用 Cookie |
| `XIAOHONGSHU_COOKIE` | `xiaohongshu` | 可选 | 小红书主域（`xiaohongshu.com`）备用 Cookie |
| `REDNOTE_COOKIE` | `xiaohongshu`（`rednote`） | 可选 | RedNote 国际域（`rednote.com` / `www.rednote.com` / `m.rednote.com`）独立 Cookie，与 `XIAOHONGSHU_COOKIE` 严格隔离，亦支持通过请求头 `X-Rednote-Cookie` 传入 |
| `TOUTIAO_COOKIE` | `toutiao` | 可选 | 今日头条备用 Cookie |
| `DOUBAO_COOKIE` | `doubao` | 对话免填 / 视频分享二选一 | 豆包直接视频分享（无 `fallback_api` 需调 `get_video_model` 时）登录 Cookie，与 `DOUBAO_TOKEN_SUPPLEMENT` 二选一 |
| `DOUBAO_TOKEN_SUPPLEMENT` | `doubao` | 对话免填 / 视频分享二选一 | 豆包 `x-tt-token-supplement` 凭证值（等价于 `DOUBAO_COOKIE`，单次请求也可通过请求头 `X-Tt-Token-Supplement` 传入） |
| `JIMENG_COOKIE` | `jimeng` | 可选 | 即梦 AI 备用 Cookie |
| `TWITTER_COOKIE` / `X_COOKIE` | `twitter` | 公开单推文免填 / 进阶功能必填 | X (Twitter) 登录 Cookie（需含 `auth_token` 与 `ct0`，兼容 `auth_token=...; ct0=...` 字符串及直接传入 Netscape `cookies.txt` 文本）；配置后通过纯 Go `X-Client-Transaction-ID` 签名引擎解锁年龄敏感推文、`include_comments=1` 推文回复与配图/视频提取、用户主页时间线（`media` / `retweet` / `highlights` / `likes`）、用户资料（`profile`）与标签高级搜索（`search` / `media_latest`）。凭据严格限制在 `x.com` / `twitter.com` / `api.x.com` / `api.twitter.com`，绝不发往 `t.co` 或 `*.twimg.com` |
| `TWITTER_PROXY` / `X_PROXY` | `twitter` | 可选（默认 `system`） | 严格限定在 X 官方域名（`x.com`、`twitter.com`、`t.co`、`twimg.com`）的出站代理：`system`（默认自动读取 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`，未设置时自动直连）、`direct`/`off`（强制直连）或显式 `http(s)://`/`socks5://` 代理地址（其余平台与非 X 代理流量保持 `Proxy: nil` + SSRF IP 锁定） |

### 3. Web 扫码登录与轻量无头 CDP 配置（抖音 / 小红书 / 哔哩哔哩 / 网易云音乐）

> **轻量无头 & 零本地浏览器双支持**：抖音与小红书 Web 扫码登录及同源签名抓取通过纯 Go 标准库 RFC 6455 CDP 客户端运行，**无需安装数百 MB 的完整桌面版 Chromium/Chrome**——支持自动优先探测独立轻量的 **`chrome-headless-shell`** 二进制（自动切换 `--headless` 参数并注入基础环境特征），也支持通过 **`BROWSER_CDP_URL`** 直连外部常驻轻量无头服务（如 `chromedp/headless-shell` 容器，使用 `BrowserContext` 无痕隔离且结束后自动销毁上下文，OmniClip 本机零浏览器文件）。**哔哩哔哩与网易云音乐直接对接官方原生二维码接口并由纯 Go 标准库渲染 PNG，无需任何无头运行时**。默认单作品解析**不启动浏览器**；持久化会话文件均以 `0700` 目录 + `0600` 原子替换保存。

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `BROWSER_BIN` | 自动优先探测轻量 `chrome-headless-shell`，回退 Chrome / Edge | 全局无头浏览器可执行文件路径（被平台级 `DOUYIN_BROWSER_BIN` / `XHS_BROWSER_BIN` 覆盖） |
| `BROWSER_CDP_URL` | 空（使用本机无头二进制） | 全局外部轻量 CDP 端点（如 `http://127.0.0.1:9222`、Docker 内网 `http://headless-shell:9222` 或加密 `wss://...`；明文 `http`/`ws` 严格限制在回环或 RFC1918/ULA 私网 IP） |
| `BROWSER_NO_SANDBOX` | Linux `uid=0` 自动开启，其余关闭 | 显式控制本地无头子进程是否附加 `--no-sandbox`（`true`/`false`） |
| `DOUYIN_SESSION_DIR` | `<UserConfigDir>/omniclip/douyin` | 抖音 Web 扫码登录会话（`web_session.json`）本地持久化目录（回退至 `<TempDir>/omniclip_sessions/douyin`） |
| `DOUYIN_BROWSER_BIN` | 继承 `BROWSER_BIN` 或自动探测 | 单独指定抖音使用的轻量 `chrome-headless-shell` / 浏览器路径 |
| `DOUYIN_CDP_URL` | 继承 `BROWSER_CDP_URL` | 单独指定抖音连接的外部轻量 CDP 端点 URL |
| `DOUYIN_BROWSER_PROXY` | 空 / `direct`（默认 `--no-proxy-server` 直连） | 抖音本地无头进程代理模式：`""`/`direct`（剥离代理环境变量直连）、`system`（跟随系统代理）或显式代理 URL |
| `XHS_SESSION_DIR` | `<UserConfigDir>/omniclip/xiaohongshu` | 小红书 Web 扫码登录会话本地持久化目录 |
| `XHS_BROWSER_BIN` | 继承 `BROWSER_BIN` 或自动探测 | 单独指定小红书使用的轻量 `chrome-headless-shell` / 浏览器路径 |
| `XHS_CDP_URL` | 继承 `BROWSER_CDP_URL` | 单独指定小红书连接的外部轻量 CDP 端点 URL |
| `XHS_BROWSER_PROXY` | 空 / `direct`（默认 `--no-proxy-server` 直连） | 小红书本地无头进程代理模式：`""`/`direct`、`system` 或显式代理 URL |
| `BILIBILI_SESSION_DIR` | `<UserConfigDir>/omniclip/bilibili` | 哔哩哔哩 Web 扫码登录会话（`web_session.json`）本地持久化目录（原生官方接口，无需配置浏览器） |
| `NETEASE_SESSION_DIR` | `<UserConfigDir>/omniclip/netease` | 网易云音乐扫码登录会话（`web_session.json`）本地持久化目录（原生 EAPI 接口，无需配置浏览器） |

### 4. B 站服务端高速下载引擎配置（双模式：FFmpeg + 纯 Go fMP4 降级）

> **双模式无损封装**：服务端检测到 `ffmpeg` 时支持 MP4/MKV 混流、MP3 转码、内嵌封面与章节元数据；未安装 `ffmpeg` 时自动降级为内置零外部依赖的**纯 Go fMP4 无损混流引擎**（支持 H.264/H.265/AV1 + AAC 输出标准 MP4；对 MKV / FLAC / Dolby / 内嵌封面等自动降级并附带任务警告）。服务端优雅停机时会自动冲刷分片续传偏移量并落盘 `.state/tasks.json`，重启后可无损续传。

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `BILIBILI_DOWNLOAD_DIR` | `.downloads/bilibili`（Vercel 默认关闭） | 服务端 B 站下载产物、附属资源与 `.state/` 隔离目录（严格防路径穿越与符号链接逃逸，已加入 `.gitignore`；显式设为空串 `""` 或 `off`/`false`/`none`/`disabled` 可完全禁用服务端落盘下载，适合只读容器环境；Vercel 运行时未显式设置时自动禁用） |
| `BILIBILI_DOWNLOAD_CONCURRENCY` | `2`（范围 `1..8`） | 同时活跃下载任务并发上限 |
| `BILIBILI_DOWNLOAD_THREADS` | `4`（范围 `1..10`） | 单文件默认多线程 Range 分片并发数 |
| `BILIBILI_DOWNLOAD_CHUNK_MB` | `4`（范围 `1..32`） | Range 分片块大小（MiB） |
| `BILIBILI_DOWNLOAD_MERGE_CONCURRENCY` | `1`（范围 `1..4`） | 同时执行的 FFmpeg / fMP4 混流任务上限 |
| `BILIBILI_DOWNLOAD_SPEED_LIMIT_KB` | `0`（不限速） | 默认单任务下载限速（KB/s，`0` 为不限速） |
| `BILIBILI_DOWNLOAD_FILENAME_TEMPLATE` | 空（默认 `{title}<_P{page}_{part}>_{bvid}_{quality}`） | 默认输出文件名模板（支持 `<...>` 条件片段） |
| `BILIBILI_DOWNLOAD_CDN_MIRROR_FALLBACK` | `true` | 是否开启第二层官方 UPOS CDN 镜像回退（自动剔除 PCDN/MCDN 并具备节点熔断） |
| `FFMPEG_PATH` | 空（自动从 `PATH` 探测） | 可选显式指定本机 `ffmpeg` 可执行文件路径 |

---

## 四、现代 REST API 路由完整清单

### 1. 系统、解析、认证、代理、下载与 Web 工作台路由（20 个 OpenAPI REST 端点 + `/ui` 前端工作台）

| 功能说明 | REST 路由 | 支持方法 |
| --- | --- | --- |
| 服务元信息与端点清单 | `/` | `GET`, `HEAD` |
| 内嵌 Web 工作台界面与静态资源（免 `API_KEY` 鉴权） | `/ui`、`/ui/*` | `GET`, `HEAD` |
| 健康探针（免鉴权/免限流） | `/healthz` | `GET`, `HEAD` |
| OpenAPI 3.0.3 规范文档（免鉴权，支持 Swagger / Apifox / Postman 直接导入） | `/openapi.yaml`、`/api/v1/openapi.yaml` | `GET`, `HEAD` |
| 已注册平台能力发现 | `/api/v1/platforms` | `GET`, `HEAD` |
| **聚合自动识别平台解析** | `/api/v1/parse` | `GET`, `POST`, `OPTIONS` |
| **批量多链接并发解析 / 提取** | `/api/v1/parse/batch` | `POST`, `OPTIONS` |
| **指定平台解析** | `/api/v1/parse/{platform}` | `GET`, `POST`, `OPTIONS` |
| **生成 Web 登录二维码** | `/api/v1/auth/{platform}/qrcode/create` | `GET`, `POST`, `OPTIONS` |
| **获取二维码 PNG 图片流** | `/api/v1/auth/{platform}/qrcode/image` | `GET`, `HEAD`, `OPTIONS` |
| **轮询扫码状态并持久化会话** | `/api/v1/auth/{platform}/qrcode/status` | `GET`, `POST`, `OPTIONS` |
| **查看当前脱敏登录会话摘要** | `/api/v1/auth/{platform}/session` | `GET`, `HEAD`, `OPTIONS` |
| **退出并清除本地持久化会话** | `/api/v1/auth/{platform}/logout` | `POST`, `DELETE`, `OPTIONS` |
| **查询 B 站高速下载引擎能力与默认配置** | `/api/v1/bilibili/downloads/config` | `GET`, `OPTIONS` |
| **查询任务队列 / 提交单个或批量 B 站下载任务** | `/api/v1/bilibili/downloads` | `GET`, `POST`, `OPTIONS` |
| **查询单个下载任务详情 / 删除任务与文件** | `/api/v1/bilibili/downloads/{id}` | `GET`, `DELETE`, `OPTIONS` |
| **暂停任务（保留分片续传断点）** | `/api/v1/bilibili/downloads/{id}/pause` | `POST`, `OPTIONS` |
| **恢复暂停或重试失败任务** | `/api/v1/bilibili/downloads/{id}/resume` | `POST`, `OPTIONS` |
| **下载成品或附属资源（支持 Range/206、HEAD、RFC 5987）** | `/api/v1/bilibili/downloads/{id}/file` | `GET`, `HEAD`, `OPTIONS` |
| **403 防盗链流式媒体代理** | `/api/v1/proxy` | `GET`, `HEAD`, `POST`, `OPTIONS` |

### 2. 14 大平台单平台路由与别名清单

| 序号 | 平台名称 | Canonical `{platform}`（支持别名） | REST 路由 |
| :---: | --- | --- | --- |
| 1 | 抖音（视频/图集/实况） | `douyin`（`dy`, `iesdouyin`） | `/api/v1/parse/douyin` |
| 2 | 抖音主页批量解析 | `douyinhome`（`douyin-home`, `dyzy`） | `/api/v1/parse/douyinhome` |
| 3 | 快手 | `kuaishou`（`ks`, `ksjx`） | `/api/v1/parse/kuaishou` |
| 4 | 小红书 / RedNote | `xiaohongshu`（`xhs`, `xhsjx`, `rednote`） | `/api/v1/parse/xiaohongshu` |
| 5 | 哔哩哔哩 | `bilibili`（`bili`, `b23`, `bili2233`） | `/api/v1/parse/bilibili` |
| 6 | 微博 | `weibo`（`wb`, `weibo_v`） | `/api/v1/parse/weibo` |
| 7 | 今日头条 | `toutiao` | `/api/v1/parse/toutiao` |
| 8 | 皮皮虾 | `pipixia`（`ppxia`, `ppx`） | `/api/v1/parse/pipixia` |
| 9 | 皮皮搞笑 | `pipigx`（`ippzone`） | `/api/v1/parse/pipigx` |
| 10 | 最右 | `zuiyou`（`izuiyou`） | `/api/v1/parse/zuiyou` |
| 11 | 网易云音乐 | `netease`（`wyy`, `music163`） | `/api/v1/parse/netease` |
| 12 | 豆包 AI（对话原图 + 无水印原画视频） | `doubao`（`doubao-video`, `doubao-duihua`，支持 `mode=video`/`duihua`） | `/api/v1/parse/doubao` |
| 13 | 即梦 AI | `jimeng`（`jimengai`, `dreamina`） | `/api/v1/parse/jimeng` |
| 14 | X (Twitter)（推文 / 评论 / 主页 / 搜索） | `twitter`（`x`, `twitter-home`, `x-home`） | `/api/v1/parse/twitter` |

---

## 五、API 调用示例

### 1. 聚合解析（自动识别整段分享文案）

**GET 请求**：
```bash
curl "http://127.0.0.1:8080/api/v1/parse?url=https%3A%2F%2Fv.douyin.com%2Fxxxx%2F"
```

**POST JSON 请求（推荐，天然避免嵌套 URL 转义问题，并支持 19 位长数字字符串 ID）**：
```bash
curl -X POST "http://127.0.0.1:8080/api/v1/parse" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-optional-api-key" \
  -d '{"url": "7.79 复制打开抖音，看看【作品】https://v.douyin.com/xxxx/ 快来看！"}'
```

**POST 纯文本分享口令**：
```bash
curl -X POST "http://127.0.0.1:8080/api/v1/parse" \
  -H "Content-Type: text/plain; charset=utf-8" \
  -d "小红书分享 https://www.xiaohongshu.com/explore/65a1b2c3?xsec_token=abc，复制打开App"
```

### 2. 平台专属可选参数示例

- **哔哩哔哩多内容类型解析（UGC 视频/多 P、`?p=N`、番剧 `ep`/`ss`/`md`、课堂 `cheese`、UP 空间、收藏夹 `ml`、合集/系列）与画质/编码/流模式控制（`quality`/`qn`、`codec=h264|h265|av1`、`format=auto|dash|mp4`）**：
  ```bash
  curl "http://127.0.0.1:8080/api/v1/parse/bilibili?url=https://www.bilibili.com/video/BV1xx411c7mD&p=2&codec=h264&format=dash"
  ```
- **网易云音乐指定音质（`level` 或 `quality`：`standard` / `exhigh` / `lossless` / `hires` / `sky` / `jyeffect` / `jymaster`）**：
  ```bash
  curl "http://127.0.0.1:8080/api/v1/parse/netease?url=https://music.163.com/song?id=186016&level=exhigh"
  ```
- **抖音显式指定画质（`quality`：`original` / `1080p` / `720p` / `540p`）**：
  ```bash
  curl "http://127.0.0.1:8080/api/v1/parse/douyin?url=https%3A%2F%2Fwww.douyin.com%2Fvideo%2F7350000000000000001&quality=720p"
  ```
- **抖音主页批量解析（指定数量 `count` 并通过请求头传入 Cookie）**：
  ```bash
  curl "http://127.0.0.1:8080/api/v1/parse/douyinhome?url=https://www.douyin.com/user/MS4wLjABAAAA...&count=18" \
    -H "X-Platform-Cookie: <YOUR_DOUYIN_COOKIE>"
  ```
- **豆包 AI 对话原图与无水印原画视频（支持分享链接或直接传 `share_id`，直接视频分享支持 `X-Tt-Token-Supplement` 或 Cookie 二选一）**：
  ```bash
  # 对话分享（自带 fallback_api，免任何凭证提取原图或解密 qAAB 原画视频）
  curl -X POST "http://127.0.0.1:8080/api/v1/parse/doubao" \
    -H "Content-Type: application/json" \
    -d '{"share_id": "a27174e7c9908"}'

  # 直接视频分享链接（需配置 DOUBAO_COOKIE / DOUBAO_TOKEN_SUPPLEMENT 或通过请求头传入）
  curl "http://127.0.0.1:8080/api/v1/parse/doubao?url=https%3A%2F%2Fwww.doubao.com%2Fvideo-sharing%3Fshare_id%3D57216634472798210%26video_id%3Dv0269cg10004..." \
    -H "X-Tt-Token-Supplement: <YOUR_TOKEN_SUPPLEMENT>"
  ```
- **X (Twitter) 单条推文免登录直解、评论提取、用户主页游标分页与标签高级搜索**：
  ```bash
  # 1. 公开单条推文（免任何 Cookie，自动提取多码率 MP4 与 :orig 无损原图；兼容 x.com / twitter.com / t.co / fxtwitter / vxtwitter）
  curl -X POST "http://127.0.0.1:8080/api/v1/parse/twitter" \
    -H "Content-Type: application/json" \
    -d '{"url": "https://x.com/NASA/status/1800000000000000000", "image_format": "orig"}'

  # 2. 提取单条推文及评论区回复与配图（需含 auth_token 与 ct0 的 Cookie）
  curl -X POST "http://127.0.0.1:8080/api/v1/parse/twitter" \
    -H "Content-Type: application/json" \
    -H "X-Platform-Cookie: auth_token=<AUTH_TOKEN>; ct0=<CT0>" \
    -d '{"url": "https://x.com/NASA/status/1800000000000000000", "include_comments": true, "comment_max_pages": 2}'

  # 3. 用户主页时间线游标分页（mode 支持 media / retweet / highlights / likes / profile，支持 time_range="YYYY-MM-DD:YYYY-MM-DD"）
  curl -X POST "http://127.0.0.1:8080/api/v1/parse/twitter" \
    -H "Content-Type: application/json" \
    -H "X-Platform-Cookie: auth_token=<AUTH_TOKEN>; ct0=<CT0>" \
    -d '{"screen_name": "NASA", "mode": "media", "count": 20, "time_range": "2026-01-01:2026-12-31"}'

  # 4. #话题标签与高级搜索（mode 支持 search 热门媒体 / media_latest 最新推文，filter 传入附加高级语法）
  curl -X POST "http://127.0.0.1:8080/api/v1/parse/twitter" \
    -H "Content-Type: application/json" \
    -H "X-Platform-Cookie: auth_token=<AUTH_TOKEN>; ct0=<CT0>" \
    -d '{"query": "#SpaceX", "filter": "min_faves:100 -filter:replies", "mode": "search", "count": 20}'
  ```

### 3. 403 防盗链流式代理（`/api/v1/proxy`）

支持参数：
- `url`：明文 `http(s)` 媒体直链（或 Base64）；
- `proxyurl`：Base64 编码直链（兼容 URL 标准 Base64 及 `+` 转空格，亦兼容明文直链）；
- `type`：`auto`（默认，按目标 CDN 域名自动匹配平台 `Referer`）或显式指定 `douyin` / `weibo` / `bilibili`（`bili`） / `xiaohongshu`（`xhs`） / `rednote` / `kuaishou`（`ks`） / `toutiao` / `pipixia` / `zuiyou` / `netease`（`wyy`） / `doubao` / `jimeng` / `twitter`（`x`）；
- `mediatype`：可选媒体类型提示（`image` / `video` / `audio`），用于向下游设置精准 `Accept` 请求头并在上游缺少 `Content-Type` 或 `HEAD` 探测时辅助判断媒体类别；
- `dl`（或 `download`）：传 `1` / `true` 时添加 `Content-Disposition: attachment` 触发浏览器下载；可配合可选 `filename` 参数指定经安全净化后的下载文件名（输出 ASCII 回退与 RFC 5987 `filename*=UTF-8''...`）；
- `audio_url`（或 Base64 `audioproxyurl`）：可选 DASH 配套音频流直链，提供时自动以纯 Go 标准库无损流式混流为完整双轨有声 `video/mp4`（响应携带 `X-Proxy: <preset>-video-mux-proxy` 与 `Accept-Ranges: none`；允许 HTML5 `<video>` 首帧 `Range: bytes=0-` 请求并返回 `200 OK`，非零偏移的 `Range` 请求返回 HTTP `416`）。

```bash
# 1. 自动识别平台 Referer 并支持 Range 分段流式播放
curl -H "Range: bytes=0-1048575" -o part.mp4 \
  "http://127.0.0.1:8080/api/v1/proxy?url=https%3A%2F%2Fv26-web.douyinvod.com%2Fxxx%2Fvideo.mp4&type=auto"

# 2. 使用 Base64 proxyurl 参数并触发文件下载
curl -OJ "http://127.0.0.1:8080/api/v1/proxy?proxyurl=aHR0cHM6Ly9mLnZpZGVvLndlaWJvY2RuLmNvbS94eHgu...&type=weibo&dl=1"
```

### 4. Web 扫码登录与持久化会话管理（抖音 `douyin`/`dy`/`iesdouyin`、小红书 `xiaohongshu`/`xhs`/`xhsjx`/`rednote`、哔哩哔哩 `bilibili`/`bili`/`b23`/`bili2233` & 网易云音乐 `netease`/`wyy`/`music163`）

所有 `/api/v1/auth/{platform}/*` 端点均自动添加 `Cache-Control: no-store` 头，并遵循全局 `X-API-Key` 鉴权与 IP 限流规则；此外，`/qrcode/create` 在开启限流时额外受独立 per-IP 防滥用限流（`0.2 RPS / Burst 3`）保护，且未配置 `API_KEY` 时所有 `/api/v1/auth/*` 端点**不下发** `Access-Control-Allow-Origin: *` 并以 HTTP `403` 拒绝携带 `Sec-Fetch-Site: cross-site` 或异源/跨端口/空 `Origin` 的跨站请求。其中哔哩哔哩（`/api/v1/auth/bilibili/*`，别名 `bili`/`b23`/`bili2233`）与网易云音乐（`/api/v1/auth/netease/*`，别名 `wyy`/`music163`）均走原生官方 HTTP 接口并由纯标准库生成标准 QR PNG，**无需本机浏览器**，默认有效期 `180` 秒，登录成功后自动持久化至各自 `*_SESSION_DIR/web_session.json` 并复用于高画质/无损解析。以下以抖音（`/api/v1/auth/douyin/*`，亦可使用别名 `/api/v1/auth/dy/*`、`/api/v1/auth/iesdouyin/*`）为例：

1. **创建扫码会话并获取二维码（`GET|POST /api/v1/auth/douyin/qrcode/create`）**：
   ```bash
   curl -X POST "http://127.0.0.1:8080/api/v1/auth/douyin/qrcode/create"
   ```
   返回 `session_id`（如 `dy_qr_...`）、带纯白静区的 Base64 Data URI `qr_image`、可直接嵌入 `<img>` 的相对地址 `image_url` 及有效期 `expires_in`（抖音单码待扫码默认约 `65` 秒，对齐抖音 ~60s 换码周期，进入 `scanned` 后自动续期 `60` 秒供手机确认）。

2. **直接获取二维码 PNG 二进制图像（`GET /api/v1/auth/douyin/qrcode/image`）**：
   ```bash
   curl -o douyin_qr.png "http://127.0.0.1:8080/api/v1/auth/douyin/qrcode/image?session_id=dy_qr_xxxx"
   ```
   成功返回 `HTTP 200`（`Content-Type: image/png`）；会话不存在或已过期时返回对应 HTTP 状态码（如 `404`）与 3.0 失败 JSON。

3. **轮询扫码状态（`GET|POST /api/v1/auth/douyin/qrcode/status`）**：
   ```bash
   curl "http://127.0.0.1:8080/api/v1/auth/douyin/qrcode/status?session_id=dy_qr_xxxx"
   ```
   `data.status` 状态枚举：
   - `waiting`：等待使用抖音 App 扫码；
   - `scanned`：已扫码，请在手机端确认登录；
   - `confirmed`：登录成功，已自动提取账号摘要并以 `0600` 权限持久化至 `DOUYIN_SESSION_DIR/web_session.json`，同时立即关闭无头浏览器实例；持久化会话将自动被抖音单作品 `include_comments=1` 与 `douyinhome` 用户主页解析共享复用；
   - `expired`：二维码已过期、被拒登或页面触发自动换码（需重新调用 `create`）；
   - `verification_required`：上游要求额外安全验证（服务端严格遵守安全准则，绝不自动点击或绕过任何验证码）。

4. **查询当前脱敏会话状态（`GET /api/v1/auth/douyin/session`）与退出登录（`POST|DELETE /api/v1/auth/douyin/logout`）**：
   ```bash
   # 查询登录状态（仅返回 logged_in、primary_scope、cookie_names、user 昵称/头像、persisted、browser_available，绝不返回 Cookie 明文）
   curl "http://127.0.0.1:8080/api/v1/auth/douyin/session"

   # 退出登录并清除内存与磁盘 web_session.json
   curl -X POST "http://127.0.0.1:8080/api/v1/auth/douyin/logout"
   ```

### 5. 抖音评论、评论区普通图与评论 Live Photo 提取

抖音单作品解析默认（未开启 `include_comments` 且未传 `comments_data`）**完全不启动浏览器、不请求评论接口**，保持毫秒级免 Cookie 解析。当需要连同评论、二级回复、评论区无水印静态原图（`comment_image`）及评论区实况照片（`comment_live_photo`）一并提取时，支持在 `/api/v1/parse`、`/api/v1/parse/douyin` 或 `/api/v1/parse/batch` 中传入以下参数：

| 参数名 | 类型 / 取值 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `include_comments` | `bool`（`1`/`true`/`yes`/`on`） | `false` | 开启评论、二级子回复及评论区图片/实况提取 |
| `comment_max_pages` | 正整数 | `30`（上限 `60`） | 一级评论最大翻页数（每页最多 50 条） |
| `comment_all` / `paginate_comments` | `bool`（`1`/`true` 或 `0`/`false`） | 开启 `include_comments` 时默认自动翻页 | 抖音传 `0` / `false` 时仅拉取首屏一级评论（不继续翻页 L1），但仍会展开该首屏一级评论对应的 L2 二级子回复（注：小红书传 `0` / `false` 时会直接跳过浏览器分页） |
| `comments_data` | JSON 数组/对象或 JSON 字符串 | 空 | 客户端预提取的评论原始数据（支持 `[...]`、`{"comments":[...]}` 或 `{"pages":[...],"replies":{...}}`）；使用 `POST application/json` 时可直接传入原生 JSON 对象或数组（默认请求体上限 `4 MiB`，可通过 `MAX_PARSE_BODY_BYTES` 调整），传入后自动离线解析，零额外评论网络请求 |

**调用示例**：
```bash
curl -X POST "http://127.0.0.1:8080/api/v1/parse" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "1.28 复制打开抖音，看看【图文作品】https://v.douyin.com/DEzYDgAQbh8/",
    "include_comments": true,
    "comment_max_pages": 4,
    "comment_all": true
  }'
```

**3.0 数据边界与 `data.extra` 结构说明**：
- **严守 3.0 顶层纯净契约**：评论图片与评论实况**绝不混入**顶层 `data.images`、`data.live_photo`，也绝不改变主作品的 `data.type`；所有评论媒体经过 6 重安全过滤（非空校验、抖音授信 CDN 白名单、表情包/贴纸剔除、宽高非负钳制、跨一二级评论去重、200 项上限）。
- **`data.extra.media_items`（`[]UnifiedMediaItem`）**：按顺序统一收纳主作品媒体（`kind`: `video` / `image` / `live_photo` / `cover`，`id`: `<aweme_id>_<vid|img|live|cov>_<idx>`）与评论区媒体：
  - `kind: "comment_image"`：评论区普通图片，`image_candidates` 首项优先为去水印无损原图（`original: true`），附带 `preview_url`、`original_url`、`width`、`height` 及 `comment_meta`（`{comment_id, user_id, user_name, content}`）；
  - `kind: "comment_live_photo"`：评论区实况照片，同时提供静态帧 `image_candidates` 与实况视频流 `video_candidates`（含 `https://` 直链、`backup_urls`、`duration_ms` 毫秒时长、`size`、`size_label`、`quality`、`original: true, watermarked: false`）及 `comment_meta`。
- **`data.extra.comments`（`[]CommentItem`）**：结构化评论树，含 `comment_id`、`user_id`、`user_name`、`avatar`（`https://`）、`content`、`like_count`、`create_time`、`publish_time`（东八区）、`ip_location`、`reply_to_id`（二级回复所回复目标评论 ID）、`media_ids`（关联 `media_items[i].id`）及二级回复 `sub_comments`。
- **`data.extra.comment_status`（`CommentStatus`）**：汇总提取状态 `{requested, loaded, has_more, picture_count, live_photo_count, comment_count, source, error_reason?}`（`source` 为 `"web_comment_api"`、`"comments_data"`，或无浏览器环境自动降级的 `"iesdouyin_v2_fallback"`；正常完成时省略 `error_reason`，仅在失败或风控截断时输出具体原因，如 `"login_required"`、`"captcha_required"`、`"timeout"`、`"browser_error"`、`"invalid_response"`）。

### 6. B 站服务端多线程高速下载队列（`/api/v1/bilibili/downloads/*`）

支持 UGC 视频/多 P、番剧（`ep`/`ss`/`md`）、课堂（`cheese`）、UP 空间、收藏夹（`ml`）与合集/系列；内置 Range 多线程分片、3 级容错重试与 CDN 镜像回退、ETag/MD5 校验、断点续传、可选附属资源（封面、SRT/ASS/JSON 字幕、XML/ASS 弹幕、章节、NFO/JSON 元数据）以及 Web 工作台「B 站下载工作站」（`/ui?view=bili&sub=parser` 先解析展开选集表并配置流/附属资源/命名模板后显式入队，`/ui?view=bili&sub=active` 与 `sub=completed` 分别管理活跃队列与已完成归档，向下兼容旧版 `/ui?tab=downloads`）。开启限流时 `POST /api/v1/bilibili/downloads` 受独立按 IP `1 RPS / Burst 10` 限流保护；未配置 `API_KEY` 时写操作受跨站 `Origin` / `Sec-Fetch-Site` 保护，且 Cookie 仅存内存绝不落盘或回显。

```bash
# 1. 查询引擎能力（FFmpeg vs 纯 Go fMP4 模式）与默认配置
curl "http://127.0.0.1:8080/api/v1/bilibili/downloads/config"

# 2. 提交下载任务（支持单条 url 或批量 urls，最多 50 条）
curl -X POST "http://127.0.0.1:8080/api/v1/bilibili/downloads" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://www.bilibili.com/video/BV1xx411c7mD",
    "quality": "1080p",
    "codec": "h264",
    "mode": "video_audio",
    "container": "mp4",
    "threads": 4,
    "extras": {"cover": true, "subtitles": true, "subtitle_format": "srt", "metadata": true, "metadata_format": "nfo"}
  }'

# 3. 查询任务队列（支持 ?status=all|active|queued|resolving|downloading|merging|assets|paused|completed|failed）
curl "http://127.0.0.1:8080/api/v1/bilibili/downloads?status=active"

# 4. 暂停、恢复（可空 body 或附带新 Cookie）与删除（?delete_files=true|false，默认 true）
curl -X POST "http://127.0.0.1:8080/api/v1/bilibili/downloads/<TASK_ID>/pause"
curl -X POST "http://127.0.0.1:8080/api/v1/bilibili/downloads/<TASK_ID>/resume"
curl -X DELETE "http://127.0.0.1:8080/api/v1/bilibili/downloads/<TASK_ID>?delete_files=true"

# 5. 下载成品或附属资源（支持 Range/206、HEAD、?inline=1、?asset=<name> 及 ?key=<API_KEY>）
curl -OJ "http://127.0.0.1:8080/api/v1/bilibili/downloads/<TASK_ID>/file"
curl -OJ "http://127.0.0.1:8080/api/v1/bilibili/downloads/<TASK_ID>/file?asset=<ASSET_NAME>"
```

### 7. 标准响应结构（3.0 规范）

- **业务成功**：HTTP `200`，`{"code": 200, "msg": "解析成功", "data": { ...16 个标准基础字段 + 可选 video_backup... }}`
- **业务失败**：HTTP `200`（代理非法请求返回 HTTP `400`），`data` **严格固定为空数组 `[]`**：
  ```json
  {"code": 400, "msg": "请输入有效的链接", "data": []}
  ```
- **CORS 预检**：`OPTIONS` 请求固定返回无正文 HTTP `204 No Content`。
