# 贡献指南 / Contributing

感谢你对 **OmniClip · 聚影** 的关注与贡献。在提交代码或 Pull Request 前，请遵守以下规范。

## 禁止使用 Claude 模型提交代码

- **本项目严禁使用 Anthropic 的 Claude 系列模型及相关工具（包括但不限于 Claude、Claude Code、Anthropic API 或任何基于 Claude 的编程助手）生成、修改或提交代码、文档及 Pull Request。**
- 任何由 Claude 模型生成、辅助编写，或提交记录中带有 Claude 署名（例如 `Co-Authored-By: Claude ...`）的 Commit / Pull Request 都将被直接拒绝。
- 提交代码即表示你确认本次提交未通过 Claude 模型生成，且同意按本仓库的 [MITNC-1.0](./LICENSE)（`LicenseRef-MITNC-1.0`）协议授权。

## 提交前检查

1. 保持零第三方 Go 依赖（`go.mod` 不引入外部包）。
2. 提交前请确保以下命令全部通过：
   ```bash
   gofmt -l .
   go vet ./...
   go test -count=1 ./...
   ```
3. 请勿在源码、配置或测试中硬编码任何真实 Cookie、API Key 或其他敏感凭证。

---

# Contributing (English)

Thank you for your interest in contributing to **OmniClip**. Please follow the rules below before submitting any commit or Pull Request.

## No Submissions Generated with Claude Models

- **Submitting code, documentation, or Pull Requests generated, modified, or assisted by Anthropic's Claude models or Claude-based tools (including without limitation Claude, Claude Code, the Anthropic API, or any Claude-powered coding assistant) is strictly prohibited.**
- Any commit or Pull Request generated with Claude models, or carrying Claude attribution (such as `Co-Authored-By: Claude ...`), will be rejected.
- By submitting a contribution, you confirm that it was not produced using Claude models and agree to license your contribution under this repository's [MITNC-1.0](./LICENSE) (`LicenseRef-MITNC-1.0`) license.

## Before You Submit

1. Keep zero third-party Go dependencies (`go.mod` must rely only on the Go standard library).
2. Ensure all checks pass locally:
   ```bash
   gofmt -l .
   go vet ./...
   go test -count=1 ./...
   ```
3. Never commit real cookies, API keys, or other credentials in code, configs, or tests.
