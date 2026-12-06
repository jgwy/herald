# Herald

[English](README.md) | **简体中文**

Herald 是一套自托管的智能体平台：一个内核把飞书 / QQ / 微信、命令行和网页看板接到同一个调度器上，每个任务在独立容器里由可插拔的执行器（harness：Claude Code、Codex、Antigravity）完成。任务在容器之外的每个动作都要经过服务端的代理层（broker）检查；扩展可以添加工具、HTTP 路由和聊天渠道，不必改动内核。

部署里一切「属于你」的东西都放在内核之外：`config/profile.json`、自己的人设与指南、技能、MCP 服务和扩展。智能体的名字可以配置（`agent.name`，默认 "Herald"）。

## 功能

- **多个入口，一个智能体**：飞书、QQ、微信渠道，单文件命令行客户端（`channels/cli/herald.mjs`）和 React 看板，都接到同一个调度器。
- **每个任务一个容器**：任务在隔离的执行容器里运行，没有直接外网；读网页经只读的出口代理，容器本身不持有凭据。
- **可插拔的执行器**：Claude Code、Codex、Antigravity 平级，在看板里排序；主执行器额度用完、被误拦或模型服务故障时，按顺序交给下一个，并交接对话和产物。
- **所有对外动作经 broker**：发消息、知识库、Git、扩展工具都通过 HTTP 交给控制服务，按身份、场景和授权放行或拒绝。
- **场景（space）**：一家公司、一个私人空间或访客区，各自有凭据、知识库、会话和工作目录。读过的资料给任务打上来源标记，服务端据此拦截跨场景泄露。
- **审批**：高风险或不可逆的操作等主人批准；任务本身也可以从 `awaiting_approval` 开始。
- **扩展**：工具、HTTP 路由、看板卡片、命令行命令、提示词钩子和后台任务，全部经同一个 SDK（`core/sdk.ts`）。
- **记忆与知识库**：按场景的知识库、历史对话回忆，以及智能体按需阅读的技能。
- **静态加密**：看板里填写的凭据用与数据分开存放的主密钥加密入库；仓库里不含任何凭据。

## 架构

```
 channels/  飞书 · QQ · 微信  ─┐                                   ┌─ 任务容器（每个任务一个）
 channels/cli  命令行         ─┼─→ core/ 内核 ──→ 调度器 ───────────┤   harnesses/<id>：Claude Code / Codex / Antigravity
 web/  看板                   ─┘   存储 · 权限 · 会话               └─ mcp/server.mjs：所有执行器共用的工具
                                   知识库 · extensions/<id>                  │
                                      ↑                                      │  HTTP（任务令牌）
                                      └──────── broker（core/broker）←───────┘
                                                     │
                                外部世界：聊天平台、Git、扩展接入的服务
                                （任务容器只能经 deploy/egress 访问网页）
```

- **任务状态**：`awaiting_approval → queued / scheduled → running → complete | blocked | paused | cancelled`。服务重启时，运行中的执行器会被重新接管。
- **目录**：`core/` 内核，`channels/<id>/` 聊天渠道与命令行，`harnesses/<id>/` 执行器，`extensions/<id>/` 扩展（`extensions/example` 是最小示例），`prompts/` 中性的默认提示词，`mcp/` 共用的 MCP 工具服务，`image/` 执行镜像，`web/` 看板，`config/` 部署配置示例，`deploy/` systemd、Caddy、出口代理和安装脚本，`skills/` 第三方技能清单。

## 快速开始

需要一台装有 Docker、Node.js 26（`>= 26.13.0`）、pnpm 和 git 的 Linux 服务器。完整步骤（执行镜像、网络、HTTPS、首次登录）见 **[docs/zh/getting-started.md](docs/zh/getting-started.md)**。

```sh
git clone https://github.com/jgwy/herald.git && cd herald
pnpm install --frozen-lockfile
cp config/profile.example.json config/profile.json   # 主人、时区、语言、公网地址等
scripts/fetch-skills                                  # 拉取第三方技能到 skills/（各自的许可证随附）
pnpm build                                            # 构建看板到 dist/
docker build -t herald-worker:0.1.0 -f image/Dockerfile .
docker build -t herald-git:1 deploy/git
pnpm start                                            # = node core/main.ts；看板在 http://127.0.0.1:18760
```

首次启动时，服务把一次性的初始化令牌写到 `<HERALD_DATA>/control/setup-token`，并打印到日志。打开看板、输入令牌、创建管理员账号、绑定动态验证码（TOTP）并保存恢复码，然后连接执行器和聊天渠道。

不连服务器、只看看板：`VITE_MOCK=1 pnpm exec vite`。

## 文档

| 主题 | English | 中文 |
|---|---|---|
| 总览 | [docs/en/README.md](docs/en/README.md) | [docs/zh/README.md](docs/zh/README.md) |
| 快速开始 | [docs/en/getting-started.md](docs/en/getting-started.md) | [docs/zh/getting-started.md](docs/zh/getting-started.md) |
| 概念 | [docs/en/concepts.md](docs/en/concepts.md) | [docs/zh/concepts.md](docs/zh/concepts.md) |
| 配置 | [docs/en/configuration.md](docs/en/configuration.md) | [docs/zh/configuration.md](docs/zh/configuration.md) |
| 运维 | [docs/en/operations.md](docs/en/operations.md) | [docs/zh/operations.md](docs/zh/operations.md) |
| 命令行 | [docs/en/cli.md](docs/en/cli.md) | [docs/zh/cli.md](docs/zh/cli.md) |
| 扩展 | [docs/en/extensions.md](docs/en/extensions.md) | [docs/zh/extensions.md](docs/zh/extensions.md) |
| 聊天渠道 | [docs/en/channels.md](docs/en/channels.md) | [docs/zh/channels.md](docs/zh/channels.md) |
| 执行器 | [docs/en/harnesses.md](docs/en/harnesses.md) | [docs/zh/harnesses.md](docs/zh/harnesses.md) |
| 权限 | [docs/en/permissions.md](docs/en/permissions.md) | [docs/zh/permissions.md](docs/zh/permissions.md) |
| 外部集成 | [docs/en/integrations.md](docs/en/integrations.md) | [docs/zh/integrations.md](docs/zh/integrations.md) |
| 开发 | [docs/en/development.md](docs/en/development.md) | [docs/zh/development.md](docs/zh/development.md) |

参与贡献：[CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)。变更记录：[CHANGELOG.md](CHANGELOG.md)。

## 状态

Herald **0.1.0** 是第一个公开版本，仍处于早期：接口、SDK 和数据库结构在小版本之间可能变化。看板和服务端自己的提示信息目前是中文，界面文字还没有抽取出来做翻译。默认提示词是英文，智能体的答复语言取 `config/profile.json` 里的 `language`。

## 安全

请不要在公开 issue 里报告漏洞。私下报告的方式见 [SECURITY.md](SECURITY.md)。

## 作者

Herald 由东南大学的 **Zhengming Zhang**（[montyzhang.com](https://montyzhang.com)）创建并维护。联系方式：[zmzhang@astrollect.com](mailto:zmzhang@astrollect.com)。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告，不要先发邮件。

## 引用

如果 Herald 对你的研究或产品有帮助，欢迎引用。GitHub 仓库页的 **Cite this repository** 按钮（读取 [CITATION.cff](CITATION.cff)）提供同一条目的 APA 和 BibTeX 格式。

```bibtex
@software{zhang2026herald,
  author  = {Zhang, Zhengming},
  title   = {Herald: A Self-Hosted AI Agent Platform},
  year    = {2026},
  version = {0.1.0},
  url     = {https://github.com/jgwy/herald},
  license = {AGPL-3.0-only}
}
```

> Zhang, Z. (2026). *Herald: A self-hosted AI agent platform* (Version 0.1.0) [Computer software]. https://github.com/jgwy/herald

## 许可证

Copyright (C) 2026 Zhengming Zhang and the Herald contributors

Herald 是自由软件，以 [GNU Affero General Public License v3.0 only](LICENSE)（`AGPL-3.0-only`）发布。通过网络向他人提供修改后的版本时，AGPL 要求你向这些用户提供对应的源码。

`scripts/fetch-skills` 拉取的第三方技能不属于本仓库，各自遵循其来源的许可证。
