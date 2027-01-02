[English](../en/devkit.md)

# 开发工具包

**@herald/dev** 归档包含命令行工具、测试夹具和配套 SDK 类型。使用 Node.js 26.15.1 或更高版本，即可在空工作区开发和构建扩展。Herald 加载扩展时提供运行时实现。启动宿主请参考[开发文档](development.md)。

## 从安装到构建

使用对应版本的发布归档，或在已安装依赖的 Herald 源码目录运行 `node scripts/sdk.mjs pack /path/to/output` 生成两个包。首次 npm 安装会解析工具依赖，之后示例的各个命令都可离线执行。

```sh
mkdir workspace && cd workspace
npm init -y
npm install --save-dev ../herald-dev-0.2.4.tgz
npx --no-install herald-dev doctor
npx --no-install herald-dev init team-portal
npx --no-install herald-dev check team-portal
npx --no-install herald-dev test team-portal
npx --no-install herald-dev build team-portal
```

在新生成的扩展目录执行 `pnpm install` 可开启编辑器类型支持。扩展的 `vendor/` 包含 **@herald/sdk** 类型包。从 `@herald/sdk` 导入服务端定义，从 `@herald/sdk/tasks` 导入任务与决策接口，从 `@herald/sdk/messaging` 导入渠道与卡片接口。看板组件使用 `@herald/sdk/web`，宿主驱动使用 `@herald/sdk/driver`。打包时保持 SDK 与 React 为外部依赖。

## 命令

- `doctor` 显示本地版本和安装方式。`features` 列出当前 SDK 版本的能力。与部署宿主的 `node scripts/sdk.mjs features` 输出对照，在[清单](extensions.md)中用 `requiresSdk` 声明必需能力。
- `check`、`check-channel`、`check-harness` 接受组件目录或多个同级组件所在的父目录，检查清单、兼容性、语法和类型。检查期间不会激活扩展。批量检查复用类型声明，每个组件使用独立的 TypeScript 工程。JavaScript 入口执行语法检查。设置 `HERALD_LANG=zh-CN` 使用中文提示。
- `test` 在组件目录通过 Node 测试运行器执行可信的 `tests/**/*.test.*` 文件，提供临时用户目录、配置、数据路径和密钥。夹具仅隔离测试数据，代码仍拥有调用者的操作系统权限。将宿主导入集中在适配层，业务逻辑可单独测试。
- `build` 检查扩展并输出 `dist/<name>/extension.json`、`index.mjs` 和可选的 `web/index.mjs`。每个入口应生成单独一个 ESM 模块。已有输出会阻止覆盖，重新构建前请移走旧目录。非相对路径依赖保持外置，第三方依赖需安装在成品能正确解析的位置。代码拆分和独立 CSS 等场景可使用项目自己的构建工具。

## 运行时文件

构建时自动包含 `library/*.md` 公开指南与 `skills/<name>/SKILL.md` 技能说明。未公开资料应放在这些目录之外。在 `extension.json` 中逐项声明其他运行时文件。构建保留相对路径，方便通过 `import.meta.url` 定位资源。

```json
{
  "assets": ["companion/helper.py", "skills/guide/references/example.md", "assets/icon.svg", "cli.mjs"]
}
```

可声明 `assets/`、`companion/`、`library/`、`locales/`、`skills/` 下的普通文件或 `skills-manifest.json`。支持 Markdown、JSON、文本、Python、JS/MJS、CSS、HTML、SVG、PNG、WebP、JPEG 和 WOFF2。检查会拒绝越界路径、链接、隐藏文件、测试夹具和凭据文件名。发布前请复核所有资源内容，并保留成品入口所需的外部依赖。

如需分发[命令行部件](extensions.md)，请在 `assets` 中逐个列出扩展根目录的脚本。`check` 和 `build` 按函数体检查已声明脚本的语法，检查期间不会执行脚本。构建会原样复制文件。宿主向所有者下发 `cli.mjs`，设置 `"cliTier": "friend"` 后也会向成员下发。`cli.owner.mjs` 仅向所有者下发。能读取构建目录的人可以查看两种脚本，共享构建时请勿列入私有脚本。

## 测试与启用

```js
import {fixtureActor, withTestInstance} from '@herald/dev/testing';
import assert from 'node:assert/strict';

const reader = fixtureActor({spaces: ['library'], locale: 'zh-CN'});
assert.equal(reader.isOwner, false);
await withTestInstance(async env => {
  // 用同一套 env 连续启动两次，验证重启恢复。
  assert.equal(env.HERALD_TEST, '1');
}, 'zh-CN');
```

模拟身份只提供测试输入。权限和真实请求处理应使用隔离宿主验证。启动服务和构建看板时，将 `HERALD_EXTENSIONS` 指向 `dist/<name>` 的绝对路径。覆盖未登录请求、已授权成员及撤权场景，升级后在两种语言下重跑。

宿主目录中的 `node scripts/sdk.mjs` 支持同样的命令。发布宿主变更时请配套重新构建类型包和开发工具包。

## 部署与升级

示例是一个团队门户。`summary.ts` 写业务规则，`index.ts` 获取当前登录身份并提供 API，`web/index.tsx` 渲染页面。这三个文件放在自己的仓库。按[快速开始](getting-started.md)安装 Herald 后，把整个 `team-portal/dist/team-portal` 目录复制到服务器的 `/opt/products/team-portal`，确认能看到 `/opt/products/team-portal/extension.json`。

默认 systemd 服务从 `/etc/herald/env` 读取配置。在其中增加 `HERALD_EXTENSIONS=/opt/products/team-portal`，保留已有配置。Linux 上多个扩展路径用冒号分隔。服务读不到当前终端的环境变量和用户主目录下的文件。请为看板构建与服务进程设置相同的扩展路径。若启用了模块白名单，也要把 `team-portal` 加进去。

```sh
export HERALD_EXTENSIONS=/opt/products/team-portal
cd /opt/herald/app
node scripts/sdk.mjs check "$HERALD_EXTENSIONS"
pnpm build
deploy/restart-safe.sh
```

登录后打开 `/#/team-portal`。页面显示的空间数应与该账号访问 `GET /api/team-portal/summary` 的结果一致，未登录请求应返回 401。只有页面缺失时检查构建环境。登录后接口也返回 404 时，检查服务环境和 `journalctl -u herald` 中的扩展加载错误。

升级前保留备份和旧部署。在预发布环境安装候选宿主的依赖，指向**同一份扩展成品**再执行上面的命令。还要针对原来的 TypeScript 源码运行 `node scripts/sdk.mjs check /path/to/team-portal`，因为对构建后 JavaScript 的检查只覆盖语法和清单。核对原有记录、成员权限和撤权效果后再切换流量。若宿主版本超出清单范围或缺少必需能力，先保留旧宿主并查阅[更新说明](../CHANGELOG.zh-CN.md)。备份与重启见[运维](operations.md)。
