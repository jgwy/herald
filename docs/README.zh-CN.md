# Herald

[English](../README.md) | **简体中文**

Herald 是一套自托管的智能体平台：一个内核把飞书 / QQ / 微信、命令行和网页看板接到同一个调度器上，每个任务在独立容器里由可插拔的执行器（Claude Code、Codex、Antigravity、OpenCode、Pi 或 ACP）完成。任务在容器之外的每个动作都要经过服务端的代理层（broker）检查；扩展可以添加工具、HTTP 路由和聊天渠道，不必改动内核。

部署里一切「属于你」的东西都放在内核之外：`config/profile.json`、自己的人设与指南、技能、MCP 服务和扩展。智能体的名字可以配置（`agent.name`，默认 "Herald"）。

## 功能

- **多个入口，一个智能体**：飞书、QQ、微信渠道，单文件命令行客户端（`channels/cli/herald.mjs`）和 React 看板，都接到同一个调度器。
- **中英文界面**。每个账号都能单独选择简体中文、繁体中文（香港、台湾）或英文。智能体的回复语言可以另外设置，支持[空间默认值和会话偏好](zh/configuration.md#界面与回复语言)。
- **每个任务一个容器**：任务在隔离的执行容器里运行，没有直接外网；读网页经只读的出口代理，容器本身不持有凭据。
- **共享对话**。邀请成员加入工作空间。成员可在共享对话中阅读已发布的消息，各自使用独立的执行会话。
- **模型路由**。在看板里设置执行器顺序，通过执行档案为不同角色和工作空间指定服务商与模型。扩展可以从符合条件的档案中选择，并观察用量和缓存命中情况。
- **所有对外动作经 broker**：发消息、知识库、Git、扩展工具都通过 HTTP 交给控制服务，按身份、场景和授权放行或拒绝。
- **场景（space）**：一家公司、一个私人空间或访客区，各自有凭据、知识库、会话和工作目录。读过的资料给任务打上来源标记，服务端据此拦截跨场景泄露。
- **审批**：高风险或不可逆的操作等主人批准；任务本身也可以从 `awaiting_approval` 开始。
- **扩展**：工具、HTTP 路由、看板卡片、命令行命令、提示词钩子和后台任务，通过公开 SDK（`@herald/sdk`）接入。
- **记忆与知识库**：用 `recall` 查历史任务，`knowledge` 搜索知识页，`remember` 保存允许记录的内容。宿主按空间和受众检查访问权限。
- **静态加密**：看板里填写的凭据用与数据分开存放的主密钥加密入库；仓库里不含任何凭据。

## 架构

```
 channels/  飞书 · QQ · 微信  ─┐                                   ┌─ 任务容器（每个任务一个）
 channels/cli  命令行         ─┼─→ core/ 内核 ──→ 调度器 ───────────┤   harnesses/<id>：Claude Code / Codex / Antigravity
 web/  看板                   ─┘   存储 · 权限 · 会话               └─ core/mcp/server.mjs：所有执行器共用的工具
                                   知识库 · extensions/<id>                  │
                                      ↑                                      │  HTTP（任务令牌）
                                      └──────── broker（core/broker）←───────┘
                                                     │
                                外部世界：聊天平台、Git、扩展接入的服务
                                （任务容器只能经 deploy/egress 访问网页）
```

- **任务状态**：`awaiting_approval → queued / scheduled → running → complete | blocked | paused | cancelled`。服务重启时，运行中的执行器会被重新接管。
- **目录**：`core/` 内核（含 `core/mcp/`），`channels/<id>/` 聊天渠道与命令行，`harnesses/<id>/` 执行器，`examples/` 参考扩展（`examples/example` 是最小示例），`prompts/` 中性的默认提示词，`web/` 看板，`deploy/` 执行镜像（`deploy/worker/`）、配置与环境示例（`profile.example.json`、`skills-manifest.example.json`、`.env.example`）、systemd、Caddy、出口代理和安装脚本，`docs/` 双语文档和更新日志，`scripts/` 工具脚本，`tests/` 测试。运行目录（`config/`、`extensions/`、`skills/`）由 `npm run init` 和 `scripts/fetch-skills` 在本地生成。

## 快速开始

以下步骤以 root 身份在使用 systemd 的 Linux 服务器上运行。需要 Docker、sqlite3、Node.js 26（`>= 26.15.1`）、pnpm 和 git。完整步骤（执行镜像、网络、HTTPS、首次登录）见 **[docs/zh/getting-started.md](zh/getting-started.md)**。

```sh
git clone https://github.com/jgwy/herald.git /opt/herald/app && cd /opt/herald/app
pnpm install --frozen-lockfile
npm run init                                          # 生成 config/profile.json、skills/manifest.json 与 extensions/
# 编辑 config/profile.json
scripts/fetch-skills                                  # 拉取第三方技能到 skills/（各自的许可证随附）
pnpm build                                            # 构建看板到 dist/
docker build -t herald-worker:0.1.0 -f deploy/worker/Dockerfile .
docker build -t herald-git:1 deploy/git
deploy/install.sh
deploy/egress/run.sh
touch /srv/herald/control/worker-ready
```

首次启动时，服务把一次性的初始化令牌写到 `<HERALD_DATA>/control/setup-token`。打开看板、输入令牌、创建管理员账号、绑定动态验证码（TOTP）并保存恢复码，然后连接执行器和聊天渠道。

不连服务器、只看看板：`VITE_MOCK=1 pnpm dev`。

## 独立扩展开发

我们的[产品里程碑](zh/development.md#产品里程碑)是让首次接触 Herald 的开发者独立完成部署，用公开 SDK 构建智能体产品，并在兼容范围内[升级 Herald 而无需改动业务代码](zh/devkit.md#部署与升级)。

在 Herald 仓库根目录运行以下命令，在独立目录里创建、检查、测试和构建产品。

```sh
node scripts/sdk.mjs init ../team-portal
node scripts/sdk.mjs check ../team-portal
node scripts/sdk.mjs test ../team-portal
node scripts/sdk.mjs build ../team-portal
```

管理员审核并部署 `../team-portal/dist/team-portal` 成品目录，为服务和看板构建设置相同的 `HERALD_EXTENSIONS`。按[部署与升级](zh/devkit.md#部署与升级)启用扩展并核对访问权限。旧版用户请参阅[迁移已批准的扩展](zh/extensions.md#14-自装扩展)。

运行 `node scripts/sdk.mjs features` 查看宿主提供的接口。在 `extension.json` 的 `requiresSdk` 中声明扩展所需的能力。独立渠道可用 `node scripts/sdk.mjs check-channel <目录>` 检查，再通过 `HERALD_CHANNELS` 加载。[技能评审](../examples/example-skill-review/README.md)和[实例协作](../examples/example-fleet/README.md)是按需启用的独立扩展。

## 文档

完整文档索引：**[中文](zh/README.md)** · **[English](en/README.md)**。

建议先读[概念](zh/concepts.md)和[快速开始](zh/getting-started.md)，再看[配置](zh/configuration.md)与[扩展](zh/extensions.md)。

项目指南：[贡献者](../CONTRIBUTORS.md) · [参与贡献](CONTRIBUTING.zh-CN.md) · [更新日志](CHANGELOG.zh-CN.md) · [安全策略](SECURITY.md) · [行为准则](CODE_OF_CONDUCT.md)。

## 状态

Herald **0.2.4** 仍处于早期，接口、SDK 和数据库结构可能在次版本升级时发生变化。

## 安全

请不要在公开 issue 里报告漏洞。私下报告的方式见 [SECURITY.md](SECURITY.md)。

## 作者

Herald 由 **Zhengming Zhang** 和社区共同维护。安全问题请按[安全策略](SECURITY.md)私下报告。

## 引用

如果 Herald 对你的研究或产品有帮助，欢迎引用。GitHub 仓库页的 **Cite this repository** 按钮（读取 [CITATION.cff](../CITATION.cff)）提供同一条目的 APA 和 BibTeX 格式。

```bibtex
@software{zhang2026herald,
  author  = {Zhang, Zhengming},
  title   = {Herald: A Self-Hosted AI Agent Platform},
  year    = {2026},
  version = {0.2.4},
  url     = {https://github.com/jgwy/herald},
  license = {AGPL-3.0-only}
}
```

> Zhang, Z. (2026). *Herald: A self-hosted AI agent platform* (Version 0.2.4) [Computer software]. https://github.com/jgwy/herald

## 许可证

Copyright (C) 2026 Zhengming Zhang and the Herald contributors

Herald 是自由软件，以 [GNU Affero General Public License v3.0 only](../LICENSE)（`AGPL-3.0-only`）发布。通过网络向他人提供修改后的版本时，AGPL 要求你向这些用户提供对应的源码。

`scripts/fetch-skills` 拉取的第三方技能不属于本仓库，各自遵循其来源的许可证。
