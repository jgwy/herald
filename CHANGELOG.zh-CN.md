# 更新日志

[English](CHANGELOG.md) | **简体中文**

本文件记录 Herald 的所有重要变更，译自[英文版](CHANGELOG.md)；两者不一致时以英文版为准。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。1.0 之前，次版本之间可能有不兼容的变更。

## [未发布]

## [0.1.0] - 2026-12-06

首个公开版本。

### 新增

- **内核**（`core/`）：控制服务，带加密的 SQLite 存储；调度器为每个任务启动独立容器；任务生命周期（`awaiting_approval`、`queued`、`scheduled`、`running`、`complete`、`blocked`、`paused`、`cancelled`），服务重启后接着跑未完成的任务。
- **场景**（space）：每个场景有自己的凭据、知识库、会话和工作目录；来源标记阻止内容在场景之间泄漏。
- **Broker**：任务容器对外的每个动作（发消息、知识库、Git、扩展工具）都经过控制服务，按身份、场景和授权检查；容器里没有凭据，只能经只读的出口代理读网页。
- **审批与访问**：有风险或不可撤销的操作要主人审批；主人、成员、访客三种角色；授权在看板和聊天里管理。
- **执行器**（harness）：Claude Code、Codex 和 Antigravity 按顺序排列、可以互换；一个额度用完或出错时，由下一个接手（带着对话和产出）。
- **聊天渠道**：飞书/Lark、QQ、微信连接器，以及 `herald` 命令行（单文件客户端，可自更新，附公开帮助页）。
- **看板**（`web/`）：React 看板；首个管理员用一次性令牌创建，登录用密码 + TOTP，附恢复码；连接执行器和聊天渠道；任务、审批、用量和设置。
- **扩展**：SDK（`core/sdk.ts`、`web/sdk.ts`）可以添加工具、HTTP 路由、看板卡片、命令行命令、提示词钩子和后台任务；加载时检查版本范围；`extensions/example` 是起点。
- **知识与记忆**：每个场景一个资料库、对话回忆、按需读取的技能（skill）、来自 `config/mcp.json` 的 MCP 服务器，以及所有执行器共用的 MCP 工具服务（`mcp/server.mjs`）。
- **配置**：部署设置在 `config/profile.json`（智能体名字、主人、时区、语言、公网地址、启用的扩展）；人设和指南在 `config/`；默认提示词是中性的英文。
- **运维**：worker 镜像（`image/`）、systemd 单元、Caddy 与 HTTPS 设置、出口代理、Git 辅助容器、安装脚本、加密备份和安全重启（`deploy/`）。
- **工具**：`scripts/check`（类型检查、只能经 SDK 引用内核的规则、`.mjs` 语法）、拉取第三方技能的 `scripts/fetch-skills`，以及 `node --test` 测试集。

### 已知限制

- 看板和服务端消息目前是中文，界面文字还没有抽出来做翻译。

[未发布]: https://github.com/jgwy/herald/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/jgwy/herald/releases/tag/v0.1.0
