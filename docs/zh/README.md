[English](../en/README.md)

# Herald 文档

Herald 是一套自托管的智能体平台：聊天渠道（飞书、QQ、微信）、命令行和网页看板接到同一个调度器上，每个任务在独立容器里由可插拔的执行器（Claude Code、Codex、Antigravity）完成；所有对外动作都经服务端的 broker 检查；扩展可以增加工具、路由和渠道。

## 部署与运行

| 页面 | 内容 |
|---|---|
| [快速开始](getting-started.md) | 准备、安装、首次登录管理员、第一个渠道和任务、本地开发。 |
| [概念](concepts.md) | 架构、场景、任务、执行器与接替、broker、出口代理、知识库与记忆、审批、名词表。 |
| [配置](configuration.md) | [界面与回复语言](configuration.md#界面与回复语言)、`config/profile.json` 的各项设置、环境变量、`config/mcp.json`、人设、指南和技能。 |
| [运维](operations.md) | 升级与安全重启、备份与恢复、健康检查、请求日志、事件、长期唤醒、排查。 |
| [命令行](cli.md) | `herald` 命令：安装、登录、账号级别、命令、公开页 `/cli` 与更新记录。 |

## 接入与扩展

| 页面 | 内容 |
|---|---|
| [渠道](channels.md) | 接入飞书、QQ 和微信；编写新的渠道。 |
| [执行器](harnesses.md) | Claude Code、Codex 和 Antigravity；排序与接替；编写新的执行器。 |
| [权限](permissions.md) | 谁能做什么：受众、能力表、审批、预先授权、命令行围栏。 |
| [扩展](extensions.md) | 通过 SDK 增加工具、路由、看板卡片、命令行命令、提示词钩子和后台任务。 |
| [集成](integrations.md) | GitHub、GitLab、MCP 服务，以及用扩展接入 Acme 这类外部服务。 |
| [开发](development.md) | 仓库结构、内核规范、检查与测试、贡献代码。 |

第一次接触？先读[概念](concepts.md)，再照着[快速开始](getting-started.md)部署。

## 应用开发

- [产品里程碑](development.md#产品里程碑) · [部署与升级独立产品](devkit.md#部署与升级)
- [模块选择](modules.md)
- [开发工具包](devkit.md)
- [HTTP 客户端](client.md)
- [受限连接](connections.md)
- [任务事件](task-events.md)

## 项目

- [参与贡献](../CONTRIBUTING.zh-CN.md)
- [更新日志](../CHANGELOG.zh-CN.md)
- [安全策略](../SECURITY.md)
- [行为准则](../CODE_OF_CONDUCT.md)
