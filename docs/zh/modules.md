[English](../en/modules.md)

# 模块选择

默认安装包含看板和命令行入口。需要精简服务时，将以下内容保存为 `modules.json`，构建和启动时都将 `HERALD_MODULES` 指向该文件的绝对路径。

```json
{
  "dashboard": false,
  "cli": false,
  "channels": [],
  "harnesses": ["codex"],
  "extensions": []
}
```

```sh
export HERALD_MODULES="$PWD/modules.json"
pnpm install --prod --frozen-lockfile
pnpm build
pnpm start
```

执行器和工作容器需要单独配置。这个组合跳过前端构建，保留磁盘上的旧静态资源，停止提供看板页面。认证、健康检查、[HTTP 接口](client.md)、聊天、任务、文档、产物和所选扩展的回调仍可使用。关闭命令行入口会关闭对应的登录、下载和命令接口。继续使用原有反向代理，在关闭看板前完成正常的账户初始化与登录配置。

列表按组件目录名排列，顺序即加载顺序。省略列表时保留原有发现方式，空数组表示关闭该类组件。显式列表优先于实例配置，同时筛选外部路径中的组件。外部路径和替换开关沿用原有方式。显式扩展列表会跳过[旧版安装清单](extensions.md#14-自装扩展)。迁移前请备份并准备好要由管理员部署的扩展目录。名称重复、指定组件缺失时会报告配置错误。将提供服务的扩展排在使用方之前，通过 `requiresSdk` 声明必需的宿主功能，调用服务时检查对应版本。

Vite 和 Node 使用同一份配置。重新启用看板时先安装开发依赖，再执行 `pnpm build`。仅允许受信维护者修改组件配置。同进程扩展具有宿主权限，组件加载与用户数据授权分开处理。

[开发工具包](devkit.md)支持构建外部扩展。受认证服务接入参见[受限连接](connections.md)和[任务事件](task-events.md)。宿主扩展也可从 `@herald/sdk/tasks` 导入任务接口，从 `@herald/sdk/messaging` 导入消息接口。
