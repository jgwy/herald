# 参与 Herald 开发

[English](CONTRIBUTING.md) | **简体中文**

感谢你对 Herald 的关注。欢迎提交问题报告、修复、文档，以及新的聊天渠道、执行器和扩展。参与本项目即表示你同意遵守[行为准则](CODE_OF_CONDUCT.md)。

## 开发环境

需要 Node.js `>= 26.13.0`（见 `package.json` 的 `engines`；`.nvmrc` 固定了主版本）、pnpm 和 git。只有真正运行任务时才需要 Docker。

```sh
git clone https://github.com/jgwy/herald.git && cd herald
pnpm install --frozen-lockfile
scripts/check          # 依赖 node_modules；输出 "check: OK" 或问题列表
pnpm test              # = node --test tests/*.test.mjs
```

Node 直接运行 TypeScript 源码（`node core/main.ts`），服务端没有构建步骤；`pnpm build` 只构建看板。

本地运行、不连真实聊天平台：

```sh
VITE_MOCK=1 pnpm exec vite                     # 看板用假数据运行
head -c 32 /dev/urandom > /tmp/herald-dev.key
HERALD_DATA=/tmp/herald-dev HERALD_KEY=/tmp/herald-dev.key HERALD_BROKER_HOST=127.0.0.1 node core/main.ts
```

服务读取的环境变量见 [.env.example](.env.example)，内核开发规范见 [docs/zh/development.md](docs/zh/development.md)。

## `scripts/check` 检查什么

- 类型检查：`core/`、`channels/`、各执行器的 `harness.ts`、各扩展的每个 `.ts` 文件（`extensions/*/*.ts`）、看板以及每个组件的看板部件。
- 对每个 `.mjs` 文件运行 `node --check`。
- **只经 SDK**：扩展、执行器和通道只通过 `core/sdk.ts` 引用内核（在自己进程里运行的脚本用 `core/sdk-base.ts`）；它们的看板部件（`web/index.tsx`）只引用 `web/sdk.ts`，服务端代码不引用 `web/`。`channels/cli` 是内核自己的命令行服务，不受此限。组件需要 SDK 没有提供的东西时，请单独提一个修改 SDK 的 PR，而不是直接引用内核内部模块。

PR 必须通过 `scripts/check` 和 `pnpm test`，CI 会运行这两项。

## 保持内核通用

`core/`、`prompts/`、`mcp/` 和随附的组件要适用于任何部署。不要把某个组织的名称、人名、内部平台、域名、标志或格式写进去。部署自己的东西放在：

- `config/profile.json`、`config/persona.md`、`config/library/<id>.md`、`config/skills/<id>/SKILL.md`、`config/mcp.json`（不提交进仓库），或者
- `extensions/<id>/` 里的扩展（也可以放在独立仓库，用 `HERALD_EXTENSIONS` 加载）。

默认提示词保持精简、中性。代码注释写规则，不写某个部署的经历。

另外：代码、测试、文档、示例里都不能有真实的密钥、令牌或账号 id；域名用 `example.com`。凭据经 SDK 的凭据存储存取，永远不进任务容器。

## 提交信息

- 一个提交只做一件事；首行用平实的英文说明改了什么（不要求固定前缀），约 72 个字符以内。
- 正文说明原因，以及用户或部署者会注意到的行为变化。
- 有关联 issue 时注明（`Fixes #123`）。

## Pull Request 流程

1. 较大的改动（新子系统、SDK 或数据库结构变更）请先开 issue，商定设计。
2. 从 `main` 建分支，PR 保持聚焦；行为变化时同步更新文档（`docs/en/`，能写的话也更新 `docs/zh/`）和 `CHANGELOG.md`（写在 *Unreleased* 下）。
3. 为改动的行为添加或更新 `tests/` 里的测试。
4. 推送前运行 `scripts/check` 和 `pnpm test`，并填写 PR 模板。
5. 由维护者审阅；审阅期间请用追加提交回应意见，不要强制推送。

## 签署（可选）

可以在提交中加 `Signed-off-by:` 行（`git commit -s`），表示认可 [Developer Certificate of Origin](https://developercertificate.org/)。欢迎但不强制。

## 贡献的许可证

Herald 以 `AGPL-3.0-only` 授权。提交贡献即表示你同意以相同条款授权，并确认你有权提交这些内容。版权归各自作者所有（Zhengming Zhang 与 Herald 贡献者）。不要提交从许可证与 AGPL 不兼容的来源复制的代码。

## 报告安全问题

不要发在公开 issue 里，见 [SECURITY.md](SECURITY.md)。
