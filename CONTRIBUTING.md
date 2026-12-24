# 贡献指南 / Contributing

感谢你对 **OmniClip · 聚影** 的关注与贡献。在提交代码或 Pull Request 前，请阅读并遵守以下规范。

## 许可证说明

提交代码、文档或 Pull Request 即表示你同意所提交的贡献按照本仓库的 [GNU General Public License v3.0 (GPL-3.0-only)](./LICENSE) 协议进行授权。

## 提交前检查

1. 保持零第三方 Go 依赖（`go.mod` 仅使用 Go 标准库，不引入外部模块）。
2. 提交前请确保以下命令在本地全部通过：
   ```bash
   gofmt -l .
   go vet ./...
   go test -count=1 ./...
   go build ./...
   ```
3. 请勿在源码、配置或测试中硬编码任何真实 Cookie、API Key 或其他敏感凭证。

---

# Contributing (English)

Thank you for your interest in contributing to **OmniClip**. Please review and follow the guidelines below before opening a Pull Request.

## License

By submitting code, documentation, or a Pull Request, you agree that your contribution will be licensed under this repository's [GNU General Public License v3.0 (GPL-3.0-only)](./LICENSE).

## Before You Submit

1. Keep zero third-party Go dependencies (`go.mod` must rely only on the Go standard library).
2. Ensure all checks pass locally:
   ```bash
   gofmt -l .
   go vet ./...
   go test -count=1 ./...
   go build ./...
   ```
3. Never commit real cookies, API keys, or other credentials in code, configs, or tests.
