# 参与 Herald 开发

[English](CONTRIBUTING.md) | **简体中文**

感谢你对 Herald 的关注。欢迎提交问题报告、修复、文档，以及新的聊天渠道、执行器和扩展。参与本项目即表示你同意遵守[行为准则](CODE_OF_CONDUCT.md)。

## 本地环境与检查

需要 Node.js `>= 26.15.1`（见 `.nvmrc`）、pnpm 和 git。只有真正运行任务容器时才需要 Docker。

```sh
git clone https://github.com/jgwy/herald.git && cd herald
pnpm install --frozen-lockfile
scripts/check          # 输出 "check: OK" 或问题列表
```

本地运行看板与服务、环境变量（[deploy/.env.example](../deploy/.env.example)）、测试写法、检查分组（`scripts/check --list`、`scripts/check --full`）和仓库结构，见 **[开发指南](zh/development.md)** 与[检查说明](zh/development.md#scriptscheck)。

## 保持内核通用

`core/`（含 `core/mcp/`）、`prompts/` 和随附的组件要适用于任何部署。不要把某个组织的名称、人名、内部平台、域名、标志或格式写进去；部署自己的配置放在 `config/` 或扩展里。代码、测试、文档、示例里都不能有真实的密钥、令牌或账号 id，域名请用 `example.com`。完整规则见[组件规范](zh/development.md#规矩)。

## 提交信息

- 一个提交只做一件事；首行用平实的英文说明改了什么（不要求固定前缀），约 72 个字符以内。
- 正文说明原因，以及用户或部署者会注意到的行为变化。
- 有关联 issue 时注明（`Fixes #123`）。

## Pull Request 流程

1. 较大的改动（新子系统、SDK 或数据库结构变更）请先开 issue，商定设计。
2. 从 `main` 建分支，PR 保持聚焦；行为变化时同步更新文档（`docs/en/`，能写的话也更新 `docs/zh/`）和 [docs/CHANGELOG.md](CHANGELOG.md)（写在 *Unreleased* 下）。
3. 为改动的行为添加或更新 `tests/` 里的测试。
4. 推送前运行 `scripts/check`，并填写 PR 模板。
5. 由维护者审阅；审阅期间请用追加提交回应意见，不要强制推送。

## 签署（可选）

可以在提交中加 `Signed-off-by:` 行（`git commit -s`），表示认可 [Developer Certificate of Origin](https://developercertificate.org/)。欢迎但不强制。

## 贡献的许可证

Herald 以 `AGPL-3.0-only` 授权。提交贡献即表示你同意以相同条款授权，并确认你有权提交这些内容。版权归各自作者所有（Zhengming Zhang 与 Herald 贡献者）。不要提交从许可证与 AGPL 不兼容的来源复制的代码。

## 报告安全问题

不要发在公开 issue 里，见 [SECURITY.md](SECURITY.md)。
