<div align="center">
  <img src="./internal/webui/static/favicon.svg" width="72" height="72" alt="OmniClip" />
  <h1>OmniClip · 聚影</h1>
  <p><strong>多站聚合的无水印媒体解析服务</strong></p>
  <p>一个链接或一段分享口令，拿到视频、原图、实况、音乐的无水印直链 · 纯 Go 单二进制 · 内置 Web 工作台</p>
  <p>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-GPLv3-blue.svg" alt="GPLv3 License" /></a>
    <a href="https://go.dev/"><img src="https://img.shields.io/badge/Go-1.27%2B-00ADD8?logo=go&logoColor=white" alt="Go 1.27+" /></a>
    <a href="./go.mod"><img src="https://img.shields.io/badge/Dependencies-Stdlib%20Only-brightgreen" alt="Zero Dependencies" /></a>
    <a href="./docs/视频解析统一JSON格式3.0.md"><img src="https://img.shields.io/badge/JSON%20Contract-v3.0-blue" alt="JSON Format 3.0" /></a>
  </p>
  <p>
    <a href="https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FZyphrZero%2Fomniclip&project-name=omniclip&repository-name=omniclip&env=API_KEY&envDescription=%E8%AE%BE%E7%BD%AE%E6%9C%8D%E5%8A%A1%E8%AE%BF%E9%97%AE%E5%AF%86%E9%92%A5%20API_KEY%EF%BC%88%E7%94%A8%E4%BA%8E%E4%BF%9D%E6%8A%A4%E8%A7%A3%E6%9E%90%20API%E3%80%81%E6%B5%81%E5%BC%8F%E4%BB%A3%E7%90%86%E4%B8%8E%20Web%20%E5%B7%A5%E4%BD%9C%E5%8F%B0%EF%BC%9B%E5%A6%82%E9%9C%80%E5%B9%B3%E5%8F%B0%E7%99%BB%E5%BD%95%E6%80%81%EF%BC%8C%E5%8F%AF%E5%9C%A8%E9%83%A8%E7%BD%B2%E5%90%8E%E4%BA%8E%E7%8E%AF%E5%A2%83%E5%8F%98%E9%87%8F%E4%B8%AD%E8%A1%A5%E5%85%85%20BILIBILI_COOKIE%E3%80%81DOUYIN_COOKIE%20%E7%AD%89%EF%BC%89&envLink=https%3A%2F%2Fgithub.com%2FZyphrZero%2Fomniclip%2Fblob%2Fmain%2Fdocs%2FUSAGE.md"><img src="https://vercel.com/button" alt="Deploy with Vercel" /></a>
  </p>
  <p>
    <strong>简体中文</strong> · <a href="./README_EN.md">English</a>
  </p>
</div>

---

## 目录

- [简介](#简介)
- [核心特性](#核心特性)
- [支持平台](#支持平台)
- [快速开始](#快速开始)
  - [一键部署到 Vercel](#一键部署到-vercel)
- [Web 工作台](#web-工作台)
- [配置](#配置)
- [API 速览](#api-速览)
- [项目结构](#项目结构)
- [文档](#文档)
- [贡献规范](#贡献规范)
- [免责声明](#免责声明)
- [许可证与致谢](#许可证与致谢)

## 简介

OmniClip（聚影）把 14 个内容平台的解析能力聚合到同一个服务里。粘贴任意平台的分享口令、短链、网页链接或作品 ID，服务会自动识别平台，返回无水印的视频、原图图集、实况（Live Photo）、AI 生成原画、高音质音乐及评论区媒体，所有平台的结果都使用同一套 [统一 JSON 格式 3.0](./docs/视频解析统一JSON格式3.0.md)。

整个服务只用 Go 标准库编写，编译后是一个独立可执行文件，前端工作台也内嵌其中，下载即可运行。

## 核心特性

- **多站聚合，一个入口**：`/api/v1/parse` 自动从整段分享文案中提取链接并识别平台；也可以用 `/api/v1/parse/{platform}` 指定平台，或用批量接口一次解析多条混排链接。
- **无水印原画优先**：优先获取原画 / 原图，提供多码率备选流（`video_backup`）、实况图静态图与视频配对、网易云 7 档音质与双语歌词。
- **评论区媒体提取**：抖音、小红书、X (Twitter) 支持一并提取评论、二级回复，以及评论区里的无水印图片、视频和实况。
- **Web 扫码登录**：抖音、小红书支持通过本机 Chrome / Edge / Chromium 扫码登录，哔哩哔哩支持免浏览器直连官方接口扫码登录；会话安全持久化并自动复用于主页拉取、评论提取与 B 站高画质解锁，接口不会返回 Cookie 明文。
- **内置 Web 工作台**：访问 `/ui` 即可使用按「媒体解析中心 / B 站下载工作站 / 认证与系统设置」三大功能域组织的九个子工作区（涵盖单作品与批量解析、作者主页采集、先解析选集再配置入队的 B 站分阶段下载及默认偏好与引擎诊断，以及扫码会话与凭证管理），无需另行部署前端。
- **B 站服务端高速下载引擎**：内置多线程 Range 分片断点续传、CDN 镜像回退、双模式混流（检测到 `ffmpeg` 时支持 MP4/MKV/MP3/内嵌封面/章节，无 `ffmpeg` 时自动降级为零依赖纯 Go fMP4 无损混流）及封面/字幕/弹幕/章节/NFO-JSON 附属资源提取。
- **防盗链流式代理**：`/api/v1/proxy` 自动匹配平台 `Referer`，支持 `Range/206` 拖动播放、`HEAD` 探测、DASH 音视频纯 Go 实时混流与 RFC 5987 附件下载。
- **安全加固**：SSRF 防护（公网 IP 校验 + 建连锁定防 DNS 重绑定）、受控短链展开、平台 Cookie 按主域隔离、TLS 1.2+ 严格校验、响应体大小上限、可选 API Key 鉴权与按 IP 限流。
- **零依赖单二进制**：`go.mod` 不含任何第三方库，支持 `CGO_ENABLED=0` 静态编译，可直接放入 `scratch` / `distroless` 容器（只读文件系统容器可设 `BILIBILI_DOWNLOAD_DIR=off` 禁用本地落盘下载）。

## 支持平台

| 平台 | 路由（常用别名） | 可解析内容 | 凭证 |
| --- | --- | --- | --- |
| 抖音 | `douyin`（`dy`、`iesdouyin`） | 视频 / 图集 / 实况、原画直链、多码率、播放量统计、评论与评论媒体 | 免登录；评论可用扫码会话 |
| 抖音主页 | `douyinhome`（`douyin-home`、`dyzy`） | 作者主页作品分页拉取（支持抖音号、主页分享链接、`sec_uid`） | 需扫码会话或 `DOUYIN_COOKIE` |
| 小红书 / RedNote | `xiaohongshu`（`xhs`、`rednote`） | 视频 / 原图 / 实况、多编码备选流、离线 `initial_state` 直解、评论与评论媒体 | 免登录；可选扫码会话 |
| 哔哩哔哩 | `bilibili`（`bili`、`b23`） | UGC 视频/多 P（`?p=N`）、番剧（`ep`/`ss`/`md`）、课堂、UP 空间、收藏夹（`ml`）、合集/系列、高画质 DASH 与多线程高速下载 | 免登录；扫码会话或 Cookie 可解锁 1080P+/4K/8K 与会员音轨 |
| 快手 | `kuaishou`（`ks`） | 视频 / 图集 | 免登录 |
| 微博 | `weibo`（`wb`） | 视频（4K~360P 多画质）/ 图文 / 实况 | 免登录（自动访客握手） |
| 今日头条 | `toutiao` | 视频 / 微头条图集 | 免登录 |
| 豆包 AI | `doubao` | 对话原图、无水印原画视频（`mode=video/duihua`） | 对话免凭证；直接视频分享需凭证 |
| 即梦 AI | `jimeng`（`dreamina`） | AI 生成视频 / 图集 | 免登录 |
| 网易云音乐 | `netease`（`wyy`、`music163`） | 音乐直链、7 档音质 `level`、双语歌词 | 免登录；Cookie 可解锁无损 / 母带 |
| 皮皮虾 | `pipixia`（`ppx`） | 视频 / 图集 | 免登录 |
| 皮皮搞笑 | `pipigx`（`ippzone`） | 视频 / 图文 | 免登录 |
| 最右 | `zuiyou`（`izuiyou`） | 视频 / 图文 / 语音信息 | 免登录 |
| X (Twitter) | `twitter`（`x`、`twitter-home`、`x-home`） | 推文多码率视频 / GIF / 原图图集、混合媒体、NoteTweet 长文、评论与评论媒体、用户主页/亮点/喜欢时间线与标签高级搜索 | 公开单推文免登录；Cookie（`auth_token` + `ct0` 或 `cookies.txt`）解锁受限推文、评论、主页与搜索 |

> 所有可选凭证均通过环境变量、请求头或扫码会话注入，源码中不包含任何硬编码凭证。

## 快速开始

只需要 **Go 1.27+**，无需安装其他依赖或 C 编译器。

```bash
# 运行测试
go vet ./...
go test -count=1 ./...

# 直接运行（默认监听 :8080）
go run ./cmd/omniclip
```

启动后打开 <http://127.0.0.1:8080/ui> 即可使用 Web 工作台。

`internal/webui/static/` 已内置预构建好的前端静态产物；若修改了 `web/` 下的前端源码，可重新检查并构建前端资源（自动编译输出至 `internal/webui/static/`）：

```bash
cd web && npm install && npm run lint && npm run build
```

编译为单个可执行文件（`internal/webui/static/` 通过 `//go:embed` 自动打包进二进制，`go.mod` 保持零第三方 Go 依赖且无 `go.sum`）：

```bash
# Linux amd64
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o dist/omniclip ./cmd/omniclip

# Windows amd64
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o dist/omniclip.exe ./cmd/omniclip

# macOS Apple Silicon
CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -trimpath -ldflags="-s -w" -o dist/omniclip ./cmd/omniclip
```

<details>
<summary>Windows PowerShell 写法</summary>

```powershell
$env:CGO_ENABLED="0"; $env:GOOS="windows"; $env:GOARCH="amd64"
go build -trimpath -ldflags="-s -w" -o dist/omniclip.exe ./cmd/omniclip
```

</details>

服务收到 `SIGINT` / `SIGTERM` 时会立即取消进行中的 HTTP 请求上下文、排空连接，并将 B 站下载分片续传断点冲刷落盘后干净退出。

### 一键部署到 Vercel

点击下方按钮即可将 OmniClip 一键克隆并部署到 Vercel（使用根目录 [`vercel.json`](./vercel.json) 的 Go Framework Preset 与 [`cmd/server/main.go`](./cmd/server/main.go) 入口，自动打包内嵌 Web 工作台 `/ui`）：

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FZyphrZero%2Fomniclip&project-name=omniclip&repository-name=omniclip&env=API_KEY&envDescription=%E8%AE%BE%E7%BD%AE%E6%9C%8D%E5%8A%A1%E8%AE%BF%E9%97%AE%E5%AF%86%E9%92%A5%20API_KEY%EF%BC%88%E7%94%A8%E4%BA%8E%E4%BF%9D%E6%8A%A4%E8%A7%A3%E6%9E%90%20API%E3%80%81%E6%B5%81%E5%BC%8F%E4%BB%A3%E7%90%86%E4%B8%8E%20Web%20%E5%B7%A5%E4%BD%9C%E5%8F%B0%EF%BC%9B%E5%A6%82%E9%9C%80%E5%B9%B3%E5%8F%B0%E7%99%BB%E5%BD%95%E6%80%81%EF%BC%8C%E5%8F%AF%E5%9C%A8%E9%83%A8%E7%BD%B2%E5%90%8E%E4%BA%8E%E7%8E%AF%E5%A2%83%E5%8F%98%E9%87%8F%E4%B8%AD%E8%A1%A5%E5%85%85%20BILIBILI_COOKIE%E3%80%81DOUYIN_COOKIE%20%E7%AD%89%EF%BC%89&envLink=https%3A%2F%2Fgithub.com%2FZyphrZero%2Fomniclip%2Fblob%2Fmain%2Fdocs%2FUSAGE.md)

1. **配置访问密钥（`API_KEY`）**：部署向导会提示填写 `API_KEY` 环境变量，用于保护公开部署后的 `/api/v1/*` 解析与流式代理接口，防止被外部滥用。如需解锁平台高画质或登录态，可在 Vercel 项目 **Settings → Environment Variables** 中按需补充 `BILIBILI_COOKIE`、`DOUYIN_COOKIE`、`XIAOHONGSHU_COOKIE`、`NETEASE_COOKIE` 等变量（参考 [`.env.example`](./.env.example)）。
2. **访问 Web 工作台与 API**：部署完成后在浏览器直接打开根域名 `https://<你的域名>.vercel.app/`（会自动跳转到 `/ui`）并在全屏门禁页中输入 `API_KEY` 即可解锁使用；API 客户端请求 `/` 或 `/api/v1/*` 依然返回标准 JSON，并通过 `X-API-Key` 请求头、`Authorization: Bearer <API_KEY>` 或 `?key=<API_KEY>` 鉴权，健康探针 `/healthz` 与 `/openapi.yaml` 保持免鉴权。
3. **Vercel 环境自动适配与限制**：检测到 Vercel 运行时（`VERCEL=1`）时，服务会自动信任反向代理头（`TRUST_PROXY_HEADERS=true` 以按真实访客 IP 限流）、默认关闭 B 站落盘下载引擎（适配只读文件系统，仍可使用 `/api/v1/proxy` 流式代理下载），并将临时会话目录指向 `/tmp`（Serverless 环境无本机 Chrome，抖音/小红书扫码登录不可用，且 `/tmp` 跨冷启动不持久化，建议直接通过环境变量配置平台 Cookie）。

## Web 工作台

内置工作台入口为 `/ui`，页面本身无需 API Key 即可打开，如果服务端启用了鉴权，可以在页面里输入密钥（仅保存在当前标签页）。前端源码位于 `web/`（React + TypeScript + Vite 8 + Tailwind CSS + oxlint + shadcn/ui），构建产物输出至 `internal/webui/static/` 并通过 `//go:embed` 内嵌至单二进制中，严格遵循 `script-src 'self'` CSP（无内联脚本、无外部 CDN 依赖）。

| 功能域 | 子工作区（路由） | 功能 |
| --- | --- | --- |
| **媒体解析中心**<br>(`?view=parse`) | **单作品解析** (`single`，默认 `/ui`) | 自动识别 14 平台；视频多码率/编码切换、图集全屏预览与批量保存、实况大图播放、音乐双语歌词、评论区媒体及分组高级参数；识别到 B 站链接时支持一键送入 B 站下载工作站选集配置 |
| | **批量混排提取** (`batch`) | 粘贴混排文本，先预提取去重并勾选，再分批并发解析；支持导出 JSON、复制全部直链，以及将 B 站条目送入下载工作站选集（不触发直下） |
| | **作者主页采集** (`author`) | 支持抖音作者主页（抖音号、主页链接、`sec_uid` 或当前登录账号）与 X (Twitter) 用户主页 / 亮点 / 喜欢 / 标签高级搜索双平台游标分页采集；支持 X 账号资料卡片预览、时间范围筛选、勾选与 Shift 连选批量保存 |
| **B 站下载工作站**<br>(`?view=bili`) | **链接解析与选集** (`parser`) | 非直下式分阶段下载工作流：先解析展开分 P / 番剧 / 课堂 / 收藏夹 / 合集 / UP 空间结构化剧集表（支持区间勾选如 `1-12`、关键词检索、分节筛选与合集翻页），再配置画质 / 编码 / 音轨 / 封装 / 弹幕 / 字幕 / 封面 / 元数据与可视化命名模板后显式确认入队 |
| | **正在下载** (`active`) | 集中管理排队、下载、混流、暂停与失败任务；实时追踪阶段进度、速率与警告，支持搜索筛选、暂停 / 恢复 / 重试 / 取消及批量队列控制 |
| | **下载完成** (`completed`) | 已完成任务归档检索，展示封装引擎、编码与体积标签，支持一键保存成品文件及封面 / 字幕 / 弹幕 / 元数据等附属资源，或批量清理 |
| | **默认偏好与引擎** (`defaults`) | 配置 B 站默认流模式 / 封装 / 附属资源偏好、可视化文件名模板构建器（实时预览），以及查看 FFmpeg / 纯 Go fMP4 引擎诊断信息 |
| **认证与系统设置**<br>(`?view=settings`) | **平台扫码登录** (`sessions`) | 抖音、小红书（含站点选择）、哔哩哔哩（免浏览器原生接口）扫码登录，查看脱敏会话状态、清除持久化会话及登录后返回原工作区 |
| | **访问密钥与 Cookie** (`credentials`) | 配置 `X-API-Key` 与临时平台 Cookie / 凭证（严格隔离在当前标签页 `sessionStorage`） |

支持深色 / 浅色主题，可通过 `/ui?view=<parse|bili|settings>&sub=<subview>` 直接打开任意子工作区（如 `/ui?view=bili&sub=parser`、`/ui?view=settings&sub=sessions`），并向下兼容旧版 `?tab=single|batch|douyinhome|downloads|auth` 参数自动映射至对应新工作区。

## 配置

所有配置都通过环境变量完成，均为可选项。本地运行时可将 [`.env.example`](./.env.example) 复制为当前工作目录下的 `.env`，程序启动时会自动加载（**不会覆盖**系统、终端或 Vercel 平台已设置的环境变量；`.env` / `.env.*` 已加入 `.gitignore` 与 `.vercelignore` 防泄露）。

### 服务

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `LISTEN_ADDR`（或 `ADDR`） | `:8080` | 完整监听地址，优先于 `PORT` |
| `PORT` | `8080` | 监听端口 |
| `API_KEY` | 空（不鉴权） | 设置后除 `/healthz`、`/openapi.yaml`、`/api/v1/openapi.yaml` 与 `/ui` 静态外壳外均需通过 `X-API-Key`、`Authorization: Bearer` 或 `?key=` 访问 |
| `PARSE_TIMEOUT_SEC` | `25` | 单次解析超时；开启评论提取时自动放宽至 60 秒 |
| `AUTH_TIMEOUT_SEC` | `30` | 扫码登录相关请求超时 |
| `PROXY_TIMEOUT_SEC` | `300` | 单次代理传输最长时间 |
| `MAX_PARSE_BODY_BYTES` | `4194304` | 解析接口及 B 站下载创建/恢复接口请求体上限（4 MiB） |
| `RATE_LIMIT_RPS` / `RATE_LIMIT_BURST` | `30` / `60` | 按 IP 全局限流，`RATE_LIMIT_RPS=0` 关闭（开启时扫码创建与 B 站下载创建额外受 `0.2 RPS/Burst 3` 与 `1 RPS/Burst 10` 独立限流保护） |
| `TRUST_PROXY_HEADERS` | `false`（Vercel 自动 `true`） | 部署在可信反向代理后时设为 `true`，读取 `X-Forwarded-For`；检测到 Vercel 运行时默认开启（可显式设为 `false` 覆盖） |
| `PROXY_WHITELIST_FILE` | 空 | 代理目标域名白名单文件，例如 `./download_whitelist.txt` |
| `PROXY_ALLOWED_SUFFIXES` | 空 | 逗号分隔的代理允许域名后缀 |
| `LOG_LEVEL` / `LOG_FORMAT` | `info` / `json` | 日志级别与格式（`json` / `text`） |

### 平台凭证

单次请求也可以用请求头 `X-Platform-Cookie`、`X-Rednote-Cookie`、`X-Tt-Token-Supplement` 临时覆盖。Cookie 只会发送给对应平台经过校验的 HTTPS 主域，短链展开阶段不发送。

| 变量 | 平台 | 说明 |
| --- | --- | --- |
| `DOUYIN_COOKIE` | 抖音 / 抖音主页 | 主页拉取与评论提取的备用登录态（优先级：请求 Cookie > 扫码会话 > 此变量） |
| `XIAOHONGSHU_COOKIE` / `REDNOTE_COOKIE` | 小红书 / RedNote | 两个域名的 Cookie 严格隔离 |
| `BILIBILI_COOKIE` | 哔哩哔哩 | 含 `SESSDATA` 时解锁 1080P+（优先级：请求 Cookie > 扫码会话 > 此变量） |
| `NETEASE_COOKIE` | 网易云音乐 | 含 `MUSIC_U` 时解锁无损 / Hi-Res / 母带（优先级：请求 Cookie > 扫码会话 > 此变量） |
| `DOUBAO_COOKIE` / `DOUBAO_TOKEN_SUPPLEMENT` | 豆包 | 直接视频分享二选一；对话分享无需配置 |
| `TWITTER_COOKIE`（或 `X_COOKIE`） | X (Twitter) | 含 `auth_token` 与 `ct0`（亦支持直接填入 Netscape `cookies.txt` 内容）时解锁年龄受限推文、评论提取、用户主页/亮点/喜欢与标签高级搜索 |
| `TWITTER_PROXY`（或 `X_PROXY`） | X (Twitter) | 仅作用于 X 官方主域与 `twimg.com` 的出站代理：默认 `system`（自动读取 `HTTPS_PROXY`/`HTTP_PROXY`），支持 `direct` 强制直连或显式 `http(s)://`/`socks5://` 代理 |
| `WEIBO_COOKIE`、`KUAISHOU_COOKIE`、`TOUTIAO_COOKIE`、`JIMENG_COOKIE` | 对应平台 | 可选备用 Cookie |

### 扫码登录与轻量无头运行时

抖音与小红书扫码登录通过纯标准库 CDP 客户端驱动轻量无头运行时（优先自动探测独立轻量的 `chrome-headless-shell`，也支持通过 `BROWSER_CDP_URL` 直连外部 `chromedp/headless-shell` 等轻量无头容器实现本机零浏览器部署，无需完整桌面版 Chromium、Node.js 或 Playwright）；哔哩哔哩与网易云音乐直连原生官方接口并用纯标准库生成二维码，无需浏览器。普通单作品解析不会启动无头会话。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DOUYIN_SESSION_DIR` | `<UserConfigDir>/omniclip/douyin` | 抖音会话保存目录（目录 `0700`、文件 `0600`） |
| `XHS_SESSION_DIR` | `<UserConfigDir>/omniclip/xiaohongshu` | 小红书会话保存目录 |
| `BILIBILI_SESSION_DIR` | `<UserConfigDir>/omniclip/bilibili` | 哔哩哔哩会话保存目录（原生接口，无需浏览器） |
| `NETEASE_SESSION_DIR` | `<UserConfigDir>/omniclip/netease` | 网易云音乐会话保存目录（原生接口，无需浏览器） |
| `BROWSER_BIN` / `DOUYIN_BROWSER_BIN` / `XHS_BROWSER_BIN` | 自动优先探测 `chrome-headless-shell` | 指定轻量无头壳或浏览器可执行文件路径 |
| `BROWSER_CDP_URL` / `DOUYIN_CDP_URL` / `XHS_CDP_URL` | 空 | 直连外部轻量 CDP 端点（如 `http://127.0.0.1:9222` 或 `http://headless-shell:9222`，本机免装浏览器） |
| `DOUYIN_BROWSER_PROXY` / `XHS_BROWSER_PROXY` | `direct` | 本地无头进程代理：`direct`、`system` 或代理 URL |

### B 站高速下载引擎

内置双模式混流：检测到本机 `ffmpeg` 时启用全功能封装（MP4/MKV、MP3 转码、内嵌封面与章节）；未安装 `ffmpeg` 时自动降级为零外部依赖的纯 Go fMP4 无损封装。优雅停机时自动保存分片断点。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `BILIBILI_DOWNLOAD_DIR` | `.downloads/bilibili`（Vercel 默认关闭） | 服务端下载成品、附属文件与 `.state/` 隔离目录（显式设为 `""` 或 `off`/`false`/`none`/`disabled` 可禁用下载引擎；Vercel 只读环境未显式配置时自动禁用） |
| `BILIBILI_DOWNLOAD_CONCURRENCY` | `2`（`1..8`） | 最大并发下载任务数 |
| `BILIBILI_DOWNLOAD_THREADS` | `4`（`1..10`） | 单文件默认 Range 多线程数 |
| `BILIBILI_DOWNLOAD_CHUNK_MB` | `4`（`1..32`） | Range 分片大小（MiB） |
| `BILIBILI_DOWNLOAD_MERGE_CONCURRENCY` | `1`（`1..4`） | 最大并发混流任务数 |
| `BILIBILI_DOWNLOAD_SPEED_LIMIT_KB` | `0`（不限速） | 默认单任务限速（KB/s） |
| `BILIBILI_DOWNLOAD_FILENAME_TEMPLATE` | 空（默认模板） | 输出文件名模板（留空使用 `{title}<_P{page}_{part}>_{bvid}_{quality}`） |
| `BILIBILI_DOWNLOAD_CDN_MIRROR_FALLBACK` | `true` | 开启第二层官方 UPOS CDN 镜像回退 |
| `FFMPEG_PATH` | 自动从 `PATH` 探测 | 可选指定 `ffmpeg` 可执行文件路径 |

## API 速览

| 接口 | 说明 |
| --- | --- |
| `GET\|POST /api/v1/parse` | 聚合解析，自动识别平台 |
| `GET\|POST /api/v1/parse/{platform}` | 指定平台解析 |
| `POST /api/v1/parse/batch` | 批量解析（单次最多 10 条；`extract_only` 仅提取链接，最多 50 条） |
| `GET /api/v1/platforms` | 已注册平台列表 |
| `GET /api/v1/proxy` | 防盗链流式代理（支持 `audio_url`/`audioproxyurl` 实时混流、`dl=1` 与自定义 `filename`） |
| `GET /api/v1/bilibili/downloads/config` | 查询 B 站高速下载引擎能力（FFmpeg / 纯 Go fMP4）与默认配置 |
| `GET\|POST /api/v1/bilibili/downloads` | 查询任务队列与汇总 / 提交单个或批量 B 站下载任务 |
| `GET\|DELETE /api/v1/bilibili/downloads/{id}` | 查询单个任务进度 / 删除任务及可选清理本地文件 |
| `POST /api/v1/bilibili/downloads/{id}/pause\|resume` | 暂停（保留断点）/ 恢复或重试任务 |
| `GET\|HEAD /api/v1/bilibili/downloads/{id}/file` | 下载成品或 `?asset=` 附属文件（支持 `Range/206`、`?inline=1`、`?key=`） |
| `/api/v1/auth/{platform}/qrcode/create\|image\|status` | 扫码登录流程 |
| `GET /api/v1/auth/{platform}/session`、`POST /api/v1/auth/{platform}/logout` | 查询 / 清除登录会话 |
| `GET /healthz` | 健康检查 |
| `GET /openapi.yaml` | OpenAPI 3.0.3 规范，可导入 Swagger UI / Apifox / Postman |

```bash
# 聚合解析：直接粘贴整段分享文案
curl -X POST "http://127.0.0.1:8080/api/v1/parse" \
  -H "Content-Type: application/json" \
  -d '{"url": "复制打开抖音，看看【作品】https://v.douyin.com/xxxx/"}'

# 批量解析
curl -X POST "http://127.0.0.1:8080/api/v1/parse/batch" \
  -H "Content-Type: application/json" \
  -d '{"urls": ["https://v.douyin.com/xxxx/", "https://b23.tv/BV1xx411c7mD"]}'

# 指定参数：B 站分 P、网易云音质
curl "http://127.0.0.1:8080/api/v1/parse/bilibili?url=https://www.bilibili.com/video/BV1xx411c7mD&p=2"
curl "http://127.0.0.1:8080/api/v1/parse/netease?url=https://music.163.com/song?id=186016&level=lossless"
```

响应示例（节选）：

```json
{
  "code": 200,
  "msg": "解析成功",
  "data": {
    "type": "video",
    "title": "示例视频标题",
    "author": { "name": "示例作者", "id": "author_001", "avatar": "https://example.com/avatar.jpg" },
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

业务失败时 `data` 固定为空数组，例如 `{"code":400,"msg":"请输入有效的链接","data":[]}`。完整字段定义见 [统一 JSON 格式 3.0](./docs/视频解析统一JSON格式3.0.md)。

## 项目结构

```text
omniclip/
├── cmd/
│   ├── omniclip/          # 本地 / 单二进制主入口
│   └── server/            # Vercel Go Framework Preset 标准入口
├── internal/
│   ├── contract/          # 统一 JSON 格式 3.0 契约
│   ├── registry/          # 解析器注册与聚合分发
│   ├── shareurl/          # 平台域名白名单、凭证主域边界、短链展开
│   ├── platforms/         # 14 个平台解析实现（均有离线单元测试）
│   ├── proxy/             # 防盗链流式代理
│   ├── server/            # 中间件与 REST 路由
│   ├── webui/             # 内嵌 Web 工作台（go:embed static/，入口 /ui）
│   ├── ssrf/              # SSRF 防护
│   └── httpx/             # HTTP 客户端封装
├── web/                   # Web 工作台前端源码（React + TypeScript + Vite 8 + oxlint + shadcn/ui，构建输出至 internal/webui/static/）
├── docs/                  # 使用手册、OpenAPI 规范、JSON 3.0 规范
├── vercel.json            # Vercel Go 运行时一键部署配置
├── .env.example           # 环境变量配置示例（含 API_KEY 与平台可选凭证）
└── download_whitelist.txt # 可选的代理 CDN 白名单
```

## 文档

- [使用手册](./docs/USAGE.md)：部署、完整环境变量、全部路由与调用示例
- [OpenAPI 3.0.3 规范](./docs/openapi.yaml)：服务运行后也可通过 `GET /openapi.yaml` 获取
- [统一 JSON 格式 3.0](./docs/视频解析统一JSON格式3.0.md)（[English](./docs/Unified-Video-Parsing-JSON-Format-3.0.md)）

## 贡献规范

欢迎提交 Issue 或 Pull Request 参与共建。提交代码前请先阅读 [CONTRIBUTING.md](./CONTRIBUTING.md) 中的开发约定与提交前检查要求。

## 免责声明

本项目仅供技术研究与学习交流，**不得用于任何违法用途**。

通过本项目解析得到的视频、图片、实况、音乐及 AI 生成内容，其著作权及相关权益归原平台和作品权利人所有。使用者应自行确保已获得必要授权，并在合法合规的范围内使用；因使用本项目产生的任何后果由使用者自行承担。如权利人认为存在侵权，请联系处理。

## 许可证与致谢

本项目采用 **[GNU General Public License v3.0 (GPL-3.0-only)](./LICENSE)** 开源许可证发布（SPDX 标识：`GPL-3.0-only`）。

致谢：本项目基于开源项目 [jiuhunwl/short_videos](https://github.com/jiuhunwl/short_videos) 使用 Go 全面重构，感谢原作者的工作。上游项目的原始 MIT 版权与许可声明完整保留在 [NOTICE](./NOTICE) 中。

---

## 友情链接

- [**LINUX DO**](https://linux.do/) — 新的理想型社区，真诚、友善、团结、专业，欢迎一起交流 Linux、开源项目与开发技术。

