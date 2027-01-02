[English](../en/extensions.md)

# 扩展（Extension）

配对设备和外部服务的接入方式见[受限外部连接](connections.md)。

扩展是一个 TypeScript 文件夹，在不改内核的前提下给 Herald 加上部署自己的能力：给智能体的工具、MCP 服务、HTTP 路由（看板、命令行、broker、签名 webhook）、看板卡片、命令行命令、提示词和指南、技能、设置项、后台任务。一个部署 = 原样发布的内核 + 它的 `extensions/` + 它的 `config/`；扩展通过清单声明支持的宿主版本和所需能力。

这一页既是开发指南，也是精确的接口规范。英文版同时作为智能体自己的 `extension-spec` 指南，所以写成不依赖其他页面也能读懂。本页与代码不一致时以代码为准：接口定义是 `core/extensions.ts` 里的 `HeraldExtension`，SDK 是 `core/sdk.ts`。

相关页面：[permissions.md](permissions.md)（能力、批准、围栏）、[integrations.md](integrations.md)（MCP 服务、webhook、完整示例）、[channels.md](channels.md)、[harnesses.md](harnesses.md)、[development.md](development.md)（仓库结构、检查、测试）、[configuration.md](configuration.md)（`config/profile.json`）、[concepts.md](concepts.md)（名词）。

## 1. 代码在哪里运行

```
                 控制服务（主机：node core/main.ts）
 聊天平台   ──▶ channels/<id>
 herald 命令行 ──▶ /api/cli/*          ◀── extension.cliRoutes
 外部服务   ──▶ /api/hooks/<name>/*  ◀── extension.hooks（路由自己验签）
 浏览器     ──▶ /api/*               ◀── extension.routes（看板登录）
                    core/（存储、权限、调度、会话、知识库）
                      ▲ 扩展只经 core/sdk.ts 使用内核
                    broker :18761        ◀── extension.tools、extension.brokerRoutes
                      ▲ 任务令牌（HTTP）
 任务容器（每个任务一个）：执行器、core/mcp/server.mjs（Herald 工具，含扩展工具）、
                          config/mcp.json 与 extension.mcpServers 的服务、/opt/worker/skills
```

- 扩展的服务端代码（`index.ts` 及它引用的文件）**运行在主机上的控制服务进程里**，拥有服务的全部权限，并没有和内核隔离开。
- 进入任务容器的只有：扩展的 `skills/`，以及 `container` 钩子加的挂载、环境变量和 PATH。
- 容器里没有任何凭据。需要密钥的事写成扩展工具，在服务器上执行，智能体经 broker 调用。

## 2. 用 `examples/example` 快速上手

`examples/example/` 是内核自带的一个完整的最小扩展：一个工具（`example_clock`）、一个设置项、一份指南、一个技能、一张看板卡片、一条命令行路由和一个命令行命令。它标了 `optIn: true`，只有被点名时才加载。

### 2.1 在本机跑起来（不需要 Docker 和聊天平台）

```sh
git clone <内核仓库> herald && cd herald
pnpm install --frozen-lockfile
export HERALD_EXTENSIONS="$PWD/examples/example"
pnpm build

T=$(mktemp -d)
head -c 32 /dev/urandom > $T/master.key
cat > $T/profile.json <<'EOF'
{"agent":{"name":"Herald"},"owner":{"name":"Alex"},"timezone":{"id":"UTC","label":"UTC"},"extensions":[]}
EOF
HERALD_DATA=$T/data HERALD_KEY=$T/master.key HERALD_CONFIG=$T/profile.json HERALD_BROKER_HOST=127.0.0.1 node core/main.ts
```

- 要在内核目录里启动：加载器和看板静态文件都按当前目录查找。
- `HERALD_BROKER_HOST=127.0.0.1`：broker 默认监听 Docker 任务网络的网关，笔记本上没有这个网络。
- 在构建和启动时设置相同的 `HERALD_EXTENSIONS`，直接从示例目录加载扩展。这里的 `"extensions": []` 关闭工作区内扩展的自动加载。

日志里会有 `[channels] …`、`[extensions] example`、`[harnesses] …`。坏掉的扩展打印 `[extension <名字>] <原因>` 后被跳过，服务照常启动。

### 2.2 以任务的身份调用工具

正式环境里，智能体经 `core/mcp/server.mjs` 调工具，它带着任务令牌向 broker 发 `POST /tool`。本机没有容器，就直接在**临时**数据库里造一个运行中的测试任务和它的令牌（绝不要对真实部署这么做）：

```js
// fake-task.mjs — node --no-warnings fake-task.mjs <HERALD_DATA>   打印一个 broker 令牌
import {DatabaseSync} from 'node:sqlite';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
const db = new DatabaseSync(`${process.argv[2]}/control/herald.sqlite`);
const id = randomUUID(), token = randomBytes(24).toString('base64url'), t = new Date().toISOString();
// 本人在看板上发起的任务（受众 owner）；test: true 表示不写进知识库。
db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,approved)
 VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id, 'private', 'local test', 'local test', 'running', 'work',
 JSON.stringify({platform: 'dashboard', test: true}), t, t, t);
db.prepare('INSERT INTO worker_tokens VALUES(?,?,?,?)')
 .run(createHash('sha256').update(token).digest('hex'), id, 'private', Date.now() + 3600e3);
console.log(token);
```

```sh
TOKEN=$(node --no-warnings fake-task.mjs $T/data)
curl -s 127.0.0.1:18761/tools -H "Authorization: Bearer $TOKEN"          # 这个任务能调哪些工具
curl -s -X POST 127.0.0.1:18761/tool -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"tool":"example_clock","text":"hi"}'
# {"greeting":"你好","text":"hi","now":"UTC 2026-12-06 09:30","space":"private"}
curl -s -X POST 127.0.0.1:18761/tool -H "Authorization: Bearer wrong" -H 'content-type: application/json' -d '{}'
# {"error":"无效执行授权"}   （401：令牌无效）
```

broker 只存令牌的 SHA-256（`worker_tokens` 表），据此找到任务，再由任务的场景和 `origin` 得出受众。`private` 场景里 `origin.platform` 既不是 `dashboard`、`hook`，也不是已配置聊天连接的任务，会被拒绝（403）。

### 2.3 做自己的扩展

1. 把 `examples/example/` 复制成 `extensions/<名字>/`（小写字母、数字、连字符）。改 `extension.json` 和 `index.ts` 里的 `name`，以及工具、设置项、连接卡片、指南的 id。
2. 要默认加载就去掉 `optIn: true`，或者把 `<名字>` 加进 `profile.extensions`。
3. 跑 `scripts/check`（必须输出 `check: OK`），重启服务。有 `web/` 部件时再跑 `pnpm build`。

### 2.4 在内核目录之外开发

独立仓库可以直接开发全栈扩展。使用 Node 26，在已经安装依赖的 Herald 根目录执行以下命令。

```sh
node scripts/sdk.mjs init ../team-portal
node scripts/sdk.mjs check ../team-portal
export HERALD_EXTENSIONS="$(cd ../team-portal && pwd)"
pnpm build
pnpm start
```

生成的项目提供一个团队门户页面、`GET /api/team-portal/summary` 和名为 `summary` 的服务。登录后访问 `/#/team-portal`，页面只统计当前账号能读的空间。例子会随模块启动，适合在独立开发实例试用。服务端使用 `@herald/sdk`，网页使用 `@herald/sdk/web`。运行时和 Vite 解析到当前宿主，同一个进程只有一套数据库、角色和扩展注册表。保留旧的 `#herald/sdk`、`@herald/web-sdk` 和仓库内相对路径。

`check` 在宿主上校验清单、版本范围、入口语法和 TypeScript。它不执行扩展。若在独立仓库使用编辑器或单独做类型检查，到自动生成的扩展目录执行 `pnpm install`。生成的依赖指向本地压缩包。包内只有类型声明和包元数据，运行时由宿主提供。已有项目先运行 `node scripts/sdk.mjs pack ../team-portal/vendor` 生成本地声明包，再到扩展目录用 `pnpm add -D ./vendor/herald-sdk-0.2.4.tgz`。升级宿主后重新打包和检查。编译扩展时将 SDK 和 React 标记为外部依赖。

`HERALD_EXTENSIONS` 接受扩展目录或只包含可信扩展的父目录，同一个值用于构建和启动。服务端按 `index.ts`、`index.mjs`、`index.js` 的顺序寻找入口。前端支持 `web/index.tsx`、`.jsx`、`.mjs` 和 `.js`。修改前端需要重新构建。扩展与控制服务同进程运行，只加载受信代码。

**扩展的职责与权限**

1. 将品牌、侧栏、导航、设置、登录页和业务页面放进 `defineWebExtension`。通过 `useExtensionState<T>(name)` 获取当前用户的状态，服务端在 `stateForActor(actor)` 中按权限过滤。全局 `state()` 仅供拥有完整空间权限的管理角色使用。
2. 通过 `requireRole`、`requireSpaceAccess`、`requireTaskAccess` 守住接口，通过 `taskVisibility(actor, alias)` 筛选任务列表。模型角色由 `routeTask` 和 `selectHarness` 决定，权限由 `taskAuthority`、`can` 和 `must` 判断。用 `delegatedTask(task)` 判断当前任务是否为委托工作。
3. 用 `onTaskEvent` 处理状态变更，用 `start({signal})` 绑定可取消资源。迁移方法必须同步，失败时该版本事务回滚。登录扩展先自行校验上游身份，再用 `startIdentitySession` 登录已绑定的本地账号。绑定由所有者在已登录的 POST 请求里完成，身份按提供方和租户区分。
4. 将团队特有的技能评审或目录服务留在自己的扩展中。提供方通过 `services` 暴露有版本的契约，消费方按需查找并传入已验证身份。业务模块可独立升级，缺失或版本不兼容时 `getService` 返回 undefined，`requireService` 返回 503 错误。接口类型由两个扩展共享。

```ts
import {requireService, type Actor} from '@herald/sdk';

interface Summary { summary(actor: Actor): {spaces: number} }
export function visibleCount(actor: Actor) {
  return requireService<Summary>('team-portal', 'summary', '^1.0.0').summary(actor).spaces;
}
```

完整的跨仓库加载、接口权限和 Vite 构建示例见 `tests/external-sdk.test.mjs`。生命周期、身份和热替换用例见 `tests/sdk-backend.test.mjs`。

### 2.5 扩展的中英文文案

在 `extension.json` 中声明 `"requiresSdk": ["i18n"]`。`@herald/sdk` 和 `@herald/sdk/web` 都提供 `Locale` 类型（`'en' | 'zh-CN'`）、`getLocale()`、`t`、`translate` 和 `createTranslator`。每组文案按英文、简体中文排列，两个版本使用相同的具名占位符。在请求处理或页面渲染时取文案，便可跟随当前用户的语言。

```ts
import {createTranslator, localeForTask, withLocale} from '@herald/sdk';

const tr = createTranslator({
  ready: ['Report ready for {name}', '{name} 的报告已就绪'],
} as const);

export function reportNotice(task: Parameters<typeof localeForTask>[0], name: string) {
  return withLocale(localeForTask(task), () => tr('ready', {name}));
}
```

单条消息可写作 `t('Hello, {name}', '你好，{name}', {name})`，显式指定语言时使用 `translate('en', 'Saved', '已保存')`。服务端的 `withLocale(locale, fn)` 在回调及其异步操作内使用指定语言。按接收对象选择 `localeForUser(userId)`、`localeForSpace(spaceId)`、`localeForOrigin(origin, spaceId)` 或 `localeForTask(task)`。核实调用者身份后，可用 `webChat.updateThread(actor, id, {replyLocale: 'en'})` 设置网页会话的回复语言，传入 `null` 恢复继承。

`defineExtension` 与 `defineWebExtension` 都接受 `locales`，在需要文案的各个入口分别注册。可以用 `extensionText('team-portal', 'pending', {count: 3})` 按扩展名查找文案。在 React 组件里，`useLocale()` 返回当前语言，`useExtensionText(name)` 会跟随语言切换更新文案。

```tsx
import {defineWebExtension, useExtensionText} from '@herald/sdk/web';

function Status() {
  const text = useExtensionText('team-portal');
  return <p>{text('pending', {count: 3})}</p>;
}

export default defineWebExtension({
  locales: {
    en: {pending: 'Pending reviews: {count}'},
    'zh-CN': {pending: '待审核 {count} 项'},
  },
  sidebarWidgets: [Status],
});
```

查找时使用扩展清单中的名称。缺少中文文案时显示英文，英文词典中也缺失时显示键名。保留用户内容、标识符和接口值的原文。

## 3. 目录结构

```
extensions/<name>/
  extension.json            清单（必需）
  index.ts                  服务端入口（必需）：export default defineExtension({...})
  library/*.md              指南正文，在 index.ts 的 guides 里登记
  skills/<skill>/SKILL.md   技能，只读挂到每个任务容器的 /opt/worker/skills/<skill>/
  skills-manifest.json      可选：{"sources": {"<skill>": {"label", "version"|"commit"}}}，显示在技能目录里
  web/index.tsx             可选：看板部件（外部目录需在构建时设置 HERALD_EXTENSIONS）
  cli.mjs                   可选：命令行命令（本人；cliTier 为 "friend" 时成员也有）
  cli.owner.mjs             可选：只给本人的命令行命令
  package.json、node_modules/   可选：自带依赖（15.3 节）
  deploy/                   其他东西（部署脚本等），内核不读
```

文件夹名就是扩展在各处的名字：工具清单、`state.extensions[<name>]`、webhook 前缀 `/api/hooks/<name>/`，以及和看板部件的对应。

## 4. `extension.json`

```json
{
 "name": "acme",
 "version": "0.1.0",
 "description": "Reads Acme reports and receives Acme's signed webhooks.",
 "herald": ">=0.1 <1",
 "license": "AGPL-3.0-only",
 "cliTier": "friend"
}
```

| 字段 | 必需 | 加载器怎么处理 |
|---|---|---|
| `name` | 是 | 必须等于文件夹名，否则不加载。 |
| `version` | 是 | 必须以 `x.y.z` 开头（正则 `^\d+\.\d+\.\d+`），否则不加载。 |
| `description` | 是 | 不能为空，否则不加载。 |
| `herald` | 建议 | 这个扩展适配的内核版本范围，和内核版本（`package.json` 的 `version`，SDK 导出为 `HERALD_VERSION`）比较。不在范围内或写法无法解析：不加载。没写：照常加载，日志里提醒一句。 |
| `license` | 否 | 只保存，不检查。 |
| `cliTier` | 否 | `"friend"`：`cli.mjs` 也下发给成员账号。省略（或 `"owner"`）：`cli.mjs` 只给本人。 |

其他字段一律忽略。

**范围写法**（`core/version.ts`，npm semver 的一个子集）：比较式 `>=0.7`、`>0.6`、`<1`、`<=0.9`、`=0.7.2`；`^0.7`（`>=0.7.0 <0.8.0`）、`^1.2`（`>=1.2.0 <2.0.0`）；`~0.7.1`（`>=0.7.1 <0.8.0`）；x 范围 `0.7.x`、`0.7`、`*`；裸版本 `0.7.2`（精确匹配）。空格分隔表示同时满足（`>=0.7 <1`），`||` 表示任一（`^0.7 || ^1`）。缺的部分按 0 算，预发布标签忽略。从你验证过的最低版本写起，上限到下一个大版本。内核 1.0 之前，小版本之间也可能不兼容，升级前看更新说明。

服务环境里设 `HERALD_ALLOW_INCOMPATIBLE=1` 时，范围不符的组件也照常加载，只打印警告。用来在新内核上试扩展，不要用在生产上。

`channel.json`、`harness.json` 里的 `herald` 按同样规则检查。

## 5. 加载

`core/main.ts` 在注册任何路由之前，依次加载：通道（`loadChannels`）、扩展（`loadExtensions`）、执行器（`loadHarnesses`）。通道 id 先被占用，所以扩展的卡片不能和它重名。

### 5.1 加载哪些文件夹

1. 先是 `HERALD_EXTENSIONS` 里的每个目录（逗号或冒号分隔），都算**点名**。
2. 依次检查应用目录和数据目录下的 `extensions/*`。
   - 跳过以 `.` 或 `_` 开头的文件夹；
   - 跳过符号链接（`readdirSync(..., {withFileTypes: true})` 把它们报告成非目录）；
   - `profile.extensions` 是列表时只加载列出的，并算点名；没设置时全部加载（不算点名）；`[]` 表示这个目录下一个都不加载。
3. 最后检查旧版已批准的扩展（第 14 节），仅加载仍启用且指纹一致的版本。[模块配置](modules.md)中显式列出 `extensions` 时会跳过这份旧清单。
4. 同一目录只加载一次。入口可以是 `index.ts`、`index.mjs` 或 `index.js`。

`optIn: true` 而没被点名的扩展，静默跳过。

### 5.2 每个扩展

1. 读 `extension.json` 并校验（第 4 节），包括 `herald` 范围。
2. 导入服务端入口，默认导出必须是对象。import 期间用 `defineCapabilities` 定义的能力行记在这个扩展名下。
3. 对象里写了 `name` 的，必须等于文件夹名。
4. 名字检查。任何一项不通过，**整个扩展都不加载**：
   - 工具名和别名：匹配 `^[A-Za-z0-9_-]{1,64}$`；不以 `my_` 开头（兼容旧版的保留前缀）；不是内核保留名；不与别的扩展的工具、别名、MCP 入口重名；扩展内部不重复。保留名：`lark`、`git`、`gitlab`、`github`、`ops`、`guide`、`knowledge-search`、`knowledge-read`、`history`、`company`、`inbox`、`skills`、`knowledge`、`request`、`send`、`schedule`、`question`、`help`、`bash`、`view_image`、`company_context`、`read_guide`、`recall`、`task_history`、`list_skills`、`send_message`、`schedule_wake`、`remember`、`request_work`、`herald_ops`、`git_remote`、`owner_config`、`usage`、`read_skill`、`web_search`、`web_fetch`。
   - 工具的 `inputSchema.properties` 里不能有 `tool`（这个键用来把工具名带给 broker）。
   - `mcpTools` 的名字按工具名规则检查，不能和本扩展的工具同名，每项都要有 `forward` 或 `dispatch`。
   - `ownerActions` 不能用内核的 action：`member_work`、`rule_add`、`rule_remove`、`list`、`approve`、`pending`、`task`、`answer`、`friend`、`executor`、`extension`、`secret`、`op`、`grant`、`settings`、`wakes`，也不能和别的扩展重名。
   - `connectors` 的 id 不能是 `gitlab`、`feishu_login`、某个通道 id，也不能和别的扩展、执行器的卡片重名。
   - `cliUserOps` 不能用 `list`、`approve`、`revoke`、`role`、`daily`、`rename`、`link`、`issue`，也不能和别的扩展重名。
   - `sections`：`context` 不能用 `spaces`、`documents`、`tasks`、`messages`；`history` 不能用 `checkpoints`、`operations`；`ops` 不能用 `help`、`health`、`tasks`、`task`、`events`、`logs`、`sql`；都不能和别的扩展重名。
   - `uploadTargets` 的名字匹配 `^[a-z][a-z0-9-]{0,30}$`，不能是 `path`、`offset`、`total`，也不能和别的扩展重名。
   - `dataDirs` 的每项是数据根目录下的相对路径（不能有空段、`.`、`..`，不能以 `-` 开头）。
   - 同名扩展还没加载过。
5. 登记：工具、MCP 入口、连接卡片、数据目录。

全部加载完，日志打印 `[extensions] a, b, c`；每个失败打印 `[extension <名字>] <原因>`。

## 6. `HeraldExtension` 参考

```ts
import {defineExtension} from '../../core/sdk.ts';
export default defineExtension({ /* 下面的字段全部可选 */ });
```

`defineExtension(e)` 原样返回参数，只为类型检查。类型都从 SDK 引用：`import type {HeraldExtension, ExtensionTool, McpTool, Worker, PromptTask, Setting, BrokerContext, CliContext, OwnerAction, CliUserOp, UploadTarget} from '../../core/sdk.ts'`。

`Worker` 是 broker 对调用者的描述：`{task_id, space_id, task, ...}`，其中 `w.task` 是 `tasks` 表的整行（`id`、`space_id`、`mode`、`approved`、JSON 字符串形式的 `origin`、`executor`、`session_key`、`taint` 等）。

### 任务路由、事件与团队权限

在扩展入口注册工作类型，并为它指定默认思考强度。调度器会把选定的类型传给执行器和模型选择逻辑。用户指定的执行器和已有路由优先。旁听轮、历史知识整理轮和访客命令行保留内置分类。

```ts
import {defineExtension, registerTaskRole} from '../../core/sdk.ts';

registerTaskRole('triage', {label: '分诊', defaultEffort: 'low'});
export default defineExtension({
  routeTask: task => task.title?.startsWith('[triage]') ? {role: 'triage'} : null,
  selectHarness: (_task, role, candidates) =>
    role === 'triage' && candidates.includes('local') ? 'local' : null,
  authorize: (actor, action) =>
    actor.role === 'guest' && action === 'usage.read' ? false : null,
  onEvent(ev) {
    if (ev.type === 'task.completed') console.info(ev.type, ev.taskId);
  },
});
```

- `selectHarness` 在初选与故障接手时只收到当前可用且允许该类型的候选项，返回 `null` 表示沿用默认顺序。
- `onEvent` 可订阅 `task.queued`、`task.running`、`task.completed`、`task.scheduled` 和 `task.blocked` 等状态。通知含 `taskId`、`spaceId`、`ts` 和任务状态摘要。通知在进程内分发，重启后不会重放。扩展也能用 `emitCoreEvent` 发布自定义事件。
- 使用 `onTaskEvent` 接收宿主产生的生命周期回调。[任务事件](task-events.md)支持按权限读取、游标续订、历史补收、操作结果、技能读取及显式反馈。
- `authorize(actor, action, resource)` 是同步检查。内核权限始终生效。任一扩展返回 `false` 或抛错都会拒绝请求，返回 `null` 表示交给其余规则。看板检查包括 `role.check`、`space.read`、`space.write`，任务检查使用 `can` 或 `must` 收到的能力名。扩展自己的任务接口应调用 `requireTaskAccess(req, task, 'read')` 或 `'write'`。
- 全局 `state()` 仅供可见全部空间的 owner 和 admin 使用。通过 `stateForActor(actor)` 显式开放给其他用户，包括被授权规则限制空间的管理员。查询时按 `actor.spaces` 过滤，并按需再限制任务归属。未实现该方法时，受限用户的 `state.extensions` 会省略这个扩展。
- 登录页使用服务端启用的扩展。配置 `authProviders` 后，至少一个提供者的 `enabled()` 返回真才显示该扩展的登录组件。仅提供登录界面的扩展可在服务端声明 `loginUi: true`。

### 6.1 身份

| 字段 | 类型 | 含义 |
|---|---|---|
| `name` | `string` | 等于文件夹名，可省略。 |
| `optIn` | `boolean` | 只在被点名时加载（`profile.extensions` 列出，或在 `HERALD_EXTENSIONS` 里）。示例和可选组件用。 |

### 6.2 面向智能体

| 字段 | 签名 | 何时用到 |
|---|---|---|
| `tools` | `Record<string, ExtensionTool>` | 每个执行器的 Herald MCP 服务在任务开始时（`GET /tools`）列出，经 `POST /tool` 调用。见第 7 节。 |
| `mcpTools` | `Record<string, McpTool>` | 只出现在 MCP 清单里、转给扩展工具的入口。见 7.6 节。 |
| `webSearch` | `(w: Worker, args: {query: string, num: number}) => Promise<any>` | 给没有自带搜索的执行器提供 `web_search` 工具的后端（运行器在 MCP 配置里打开 `webSearch`）。第一个提供它的扩展负责 `POST /web-search`。`num` 为 1–10，`query` 最多 400 字。 |
| `mcpServers` | `(task: any) => ExtensionMcpServer[] \| undefined` | 每个任务开始时调用。返回和 `config/mcp.json` 条目同形、再加一个名字的服务：`{name, url?, headers?, command?, args?, env?, audience?}`（受众默认只有本人）。名字不合法、是 `herald`、已在 `config/mcp.json` 里或已被前面的扩展用掉的，跳过。抛异常时记日志并当作没有。见 [integrations.md](integrations.md)。 |
| `ownerActions` | `Record<string, OwnerAction>` | 新的 `owner_config action=<名字>`。`OwnerAction = {description, params?, memberValues?, run(w, body)}`。`params` 是 JSON Schema 属性，并入 `owner_config` 的参数。调用 `run` 前 broker 检查 `config.change`：本人自己的任务，或 `memberValues.allowed(body)` 为真时的主工作区成员（`memberValues = {label, allowed}`，`label` 是提示词里对这部分的叫法）。带 `statusCode` 的错误按该状态码返回 `{error}`，其他按 400。 |
| `cliUserOps` | `Record<string, CliUserOp>` | 新的 `owner_config action=friend op=<名字>`。`CliUserOp = {description, params?, memberValue?, run(w, body, user)}`；`user` 是 `cli_users` 行；`memberValue: true` 表示主工作区成员也能用。 |
| `cliUserFields` | `string[]` | 扩展自己加到 `cli_users` 的列，显示在 `friend op=list`。命令行管理列表使用 `cliUserInfo`。 |
| `sections` | `{context?, history?, ops?, taskDetail?}` | 内核读工具里由扩展提供的分区：`company_context section=<名>`（`{description, run(w, args)}`）、`task_history section=<名>`（`{description, run(taskId, limit)}`）、`herald_ops action=<名>`（`{description, run(args)}`）；`taskDetail(taskId)` 给 `herald_ops action=task` 加字段。 |
| `settings` | `Record<string, Setting>` | `owner_config action=settings` 能读写的键。`Setting = {desc, check(v), get(), set(v)}`：`check` 返回规范化后的值，不合法就抛（用 `statusCode: 400`）。和内核同名的键被忽略。键名写成 `<扩展名>.<什么>`。 |

### 6.3 HTTP

| 字段 | 签名 | 挂在哪 |
|---|---|---|
| `routes` | `(app: FastifyInstance) => void` | 看板服务 `127.0.0.1:18760`，要看板登录。见第 8 节。 |
| `cliRoutes` | `(app, ctx: CliContext) => void` | 同一服务，路径在 `/api/cli/` 下；`ctx = {cliUser(req), ownerOnly(user)}`。 |
| `hooks` | `(app) => void` | 同一服务，前缀 `/api/hooks/<name>/`；请求体是原始字节；不要登录，不查 Origin。 |
| `hookLimits` | `{bodyLimit?: number, perMinute?: number}` | `hooks` 的限制：请求体字节数（默认 64 KB，默认部署范围 1 KiB–1 MiB），本扩展每分钟请求数（默认 60，默认部署范围 1–600）。 |
| `brokerRoutes` | `(app, ctx: BrokerContext) => void` | broker `:18761`，只有任务容器访问得到；`ctx = {worker(req, allowCheckpoint?)}`。 |
| `guestRoutes` | `string[]` | `brokerRoutes` 里成员（访客）任务也能调用的路径，精确匹配。 |

### 6.4 命令行账号

| 字段 | 签名 | 含义 |
|---|---|---|
| `uploadTargets` | `Record<string, UploadTarget>` | `herald put --<名字> <id>`（请求里是 `?<名字>=<id>`）的其他去处。`UploadTarget = {find(user, id), push(user, target, rel, dest), hint?}`：`find` 在该用户自己的目标里找，找不到就抛（404）；`push` 把暂存在 `rel`（相对用户工作区）的文件移到 `dest`，返回命令行显示的路径；`hint` 是「文件太大」答复里的一行提示。 |
| `cliUserInfo` | `(user) => Record<string, any>` | `/api/cli/me` 和本人账号列表里的附加字段。抛异常时忽略。 |
| `cliUserPatch` | `(body, {role, roleChanged, isNew}) => {columns?, note?} \| undefined` | 本人新建或修改命令行账号时，本扩展从请求体写哪些 `cli_users` 列，以及事件里的一句话。 |
| `cliRedact` | `(user, text) => string` | 任务结果、错误、事件文字返回给命令行用户前改写。抛异常时忽略。 |

### 6.5 提示词与知识

`PromptTask = {space, mode, executor, audience: 'owner' | 'member' | 'guest', ownerControl: boolean, memberConfig?: boolean, memberValues?: string, chat}`。

| 字段 | 签名 | 文字放到哪 |
|---|---|---|
| `prompt.system` | `(task: PromptTask) => string \| undefined` | 追加到非访客会话的系统提示词。系统提示词整个会话保持不变（为了提示缓存），所以只能依赖场景、受众、执行器这类不变的东西。 |
| `prompt.turn` | 同上 | 追加到每条消息的提示。 |
| `prompt.guest` | 同上 | 追加到访客（命令行成员）会话的系统提示词。 |
| `prompt.privacy` | 同上 | 系统提示词「保密」一节末尾的条目（`- …`）；访客没有。 |
| `prompt.guestBase` | 同上 | 整段替换内核的访客系统提示词；第一个返回非空的扩展生效。 |
| `prompt.cli` | `(user) => string \| undefined` | 加在命令行成员请求开头（`user` 是 `cli_users` 行）。 |
| `prompt.cliBusy` | `(taskId) => string \| undefined` | 这个用户另一条还在进行的请求占着什么（例如「报告 123（生成中）」），写进同一段开头。 |
| `guides` | `{id, title, file, ownerOnly?, label?, after?}[]` | 智能体用 `read_guide` 读的指南。`file` 相对扩展目录，首行 `# 标题`。`id` 与内核指南相同时替换它。`label`：系统提示词指南索引里的短名；`after`：在索引里排在这个指南后面。`ownerOnly`：只给本人发起的任务。 |

提示词钩子抛异常时记日志并当作返回空。系统提示词的顺序：内核基础部分 → 扩展的 `prompt.system`（访客为 `prompt.guest`）→ `config/persona.md` → 本人的长期规则 → 执行器附注。

技能不用登记：每个 `skills/<skill>/SKILL.md` 都会被挂载并列入目录。部署自己的 `config/skills/<同名>` 覆盖它；它覆盖同名的拉取技能。见 [development.md](development.md)。

### 6.6 任务容器

| 字段 | 签名 | 何时 |
|---|---|---|
| `container` | `(task, provider: string) => {mounts?, env?, path?} \| undefined` | 每次启动任务容器时（每次 `bash` 调用也会用它算 PATH）。`mounts: [主机路径, 容器路径, 'ro' \| 'rw'][]`（默认 `ro`）；`env: Record<string, string>`；`path: string[]` 加在 PATH 前面。这里没有 try 保护：抛异常会让每个任务的容器都起不来，务必不抛。 |
| `taskFolders` | `(task) => {target, host}[]` | 除 `/workspace`、`/session` 外任务还能读、能当附件发的目录：容器路径（不带结尾 `/`）和挂在那里的主机目录。挂载本身由 `container` 负责。 |
| `dataDirs` | `string[]` | 数据根目录下随夜间归档和加密导出一起带走的文件夹。见第 12 节。 |

任务容器的环境变量对和这个任务说话的人可见。不要把密钥放进 `env`。

### 6.7 看板与状态

| 字段 | 签名 | 含义 |
|---|---|---|
| `connectors` | `Record<string, ConnectorDef>` | 场景「连接」页上的卡片。`ConnectorDef = {label, scenes?, order?, status(space)}`。`scenes`：场景种类（`private`、`company`、`guest`、`shared`）、场景 id，或 `'all'`；默认 `['private']`。`order`：`'first'`（排在内核卡片前）或 `'last'`。`status(space)` 返回 `{configured, enabled, status: 'ok' \| 'needs_action' \| 'off', detail, required?, …}`。卡片正文是同 id 的看板部件（第 9 节）。 |
| `state` | `() => any` | 供不受空间限制的管理角色使用的全局数据。 |
| `stateForActor` | `(actor: Actor) => unknown` | 按可见空间和用户过滤，供受限用户以及无 `state()` 的扩展使用。 |
| `status` | `() => string[]` | 聊天命令 `/状态` 的附加行。抛异常时忽略。 |

`state()` 和 `status()` 的结果会到浏览器，不要放密钥。

### 6.8 任务生命周期与后台

| 字段 | 签名 | 何时 |
|---|---|---|
| `continuity` | `(task) => Record<string, any> \| undefined` | 内核写任务交接记录（`/session/continuity.json`）时并入。让续跑的任务知道它在外部操作记录。 |
| `traces` | `(task) => string[]` | 为符合条件的任务补充可用 `recall` 查找的操作痕迹，例如「报告 123（生成中）」。宿主仍会检查记录和读取权限。 |
| `takeover` | `(task) => string[]` | 另一个执行器接手时：任务在外面留下、不能重做的一切（每项外部操作，出错的也算）。没有它时用 `traces`。 |
| `taskEnd` | `(taskId) => void \| Promise<void>` | 任务的执行器结束（完成、失败、崩溃）。释放按任务开的资源。错误被忽略。 |
| `start` | `() => void \| Promise<void>` | 服务完全起来后（broker、任务恢复、聊天连接都已启动）调用一次。定时器和循环在这里启动，不要在 import 时启动。启动失败时宿主执行清理并注销该扩展。 |
| `stop` | `() => void \| Promise<void>` | 撤掉 `start` 做的一切（定时器、进程、连接）。服务正常关闭或扩展启动失败时，宿主会中止启动信号并调用 `stop`。 |

### 6.9 改写外发消息

| 字段 | 签名 | 何时 |
|---|---|---|
| `outbound` | `(text, to) => string` | 每条发给本人以外的人的聊天消息，在外发检查之前（`to` 是目的地 origin）。卡片形式的内容也会过一遍。它也作用于消息里的代码，所以只替换完整的词。抛异常时记日志并跳过。 |

### 6.10 能力

权限行不是字段。在 `index.ts` 顶层调用 `defineCapabilities({...})`，再用 `can()` / `must()` 询问。见 [permissions.md](permissions.md)。

## 7. 工具

### 7.1 `ExtensionTool`

| 字段 | 必需 | 含义 |
|---|---|---|
| `description` | 是 | 给模型看的说明。写清做什么、什么时候用。 |
| `inputSchema` | 是 | 参数的 JSON Schema，不能有 `tool` 属性。 |
| `run` | 是 | `(w: Worker, args) => Promise<any>`，返回值序列化成 JSON 交给模型。 |
| `audience` | 否 | `('owner' \| 'member' \| 'guest')[]`，默认 `['owner', 'member']`。不在其中的任务看不到也调不了。 |
| `mutating` | 否 | `(args) => boolean`。为真表示这次调用是写操作（7.3）。 |
| `operationArgs` | 否 | `(args, task) => object`。为等价写入生成统一的幂等参数。保留操作身份、资源范围和影响执行结果的选项。服务端绑定任务和工具名，`run` 仍接收原始参数。 |
| `mcpResult` | 否 | `run` 返回的已经是 MCP `CallToolResult`（`{content: [...]}`，如图片），原样透传。 |
| `mcp` | 否 | `false`：不单独列成 MCP 工具，但 `herald-tool` 和转发到它的 `mcpTools` 仍能调用。 |
| `aliases` | 否 | 给 `herald-tool` 和 broker 用的其他名字，不列进 MCP。 |
| `after` | 否 | MCP 清单里排在这个工具（内核或扩展的）之后；默认按加载顺序排在 `web_search` 前。 |
| `help` | 否 | 容器 shell 里 `herald-tool help` 的用法行；`''` 表示不列出。 |

受众：`owner` = 本人亲自发起的任务（他的消息、看板、他自己的命令行）；`member` = 公司和私人场景里的其余一切（别人、旁听轮、成员代办、知识整理轮、webhook 任务）；`guest` = 命令行成员和访客（隔离的 `guest` 场景）。详见 [permissions.md](permissions.md)。

### 7.2 一次调用的流程

1. 模型调用 MCP 工具，`core/mcp/server.mjs` 带着任务令牌发 `POST /tool`，请求体 `{tool: '<名字>', ...参数}`。容器 shell 里 `echo '{"id":"r-1"}' | herald-tool <名字>` 走的是同一条路。
2. `worker(req)`（`core/broker/context.ts`）把令牌换成任务：令牌未知或过期 401；任务已取消、暂停或被拦 403；访客或 webhook 围栏不允许这个路径或工具时 403（见 [permissions.md](permissions.md)）。
3. 检查工具的受众：不符返回 403 `当前任务不能使用 <名字> 工具`。
4. `args` 是去掉 `tool` 键的请求体。
5. 不是写操作：直接 `run(w, args)`。是写操作：见 7.3。

**broker 不按 `inputSchema` 校验参数。** 模型可能传任何东西，在 `run` 里自己校验。

**报错**：`throw Object.assign(new Error('给模型看的原因'), {statusCode: 400})`。带 `statusCode` 时模型看到 `{error: 消息}` 和这个状态码；不带时模型只看到通用的「内部操作失败」，消息记成一条 `error` 事件。消息里不要放上游响应体、请求头或密钥。

### 7.3 写操作：`mutating`

`mutating(args)` 返回真时：

1. `must(task, 'tool.write')`：任务必须是已批准的工作（`mode = 'work'` 且已批准）。本人自己的工作、他批准过的请求、他开启的成员代办都算。否则 403 并给出原因（让智能体用 `request_work` 提交）。
2. **同一任务、同样参数只执行一次**（`core/tasks/operations.ts` 的 `recorded()`，`operations` 表）。键是任务 id 加请求体 JSON（`{tool, ...参数}`，各层对象的键都排过序）的 SHA-256，所以同样的参数换个键的顺序仍是同一个操作。
   - 之前同样的调用已成功（`done`）：直接返回存下的结果，不再调用 `run`。
   - 之前同样的调用还在等本人批准：409 `同一操作正在等待批准`。
   - 之前同样的调用结果未知（`pending` 或 `unknown`）：409（结果未确认，已阻止重复执行；先核对远端）。
   - 之前同样的调用记为 `failed`：忘掉它，这次照常执行。
3. 任务是成员代办、且有预先授权覆盖 `write:<工具>` 时，这次使用记到那条授权上（见 [permissions.md](permissions.md)）。
4. 执行 `run(w, args)`。结果怎么记：

| `run` 的结果 | 记为 | 之后同样的调用 |
|---|---|---|
| 返回值的 `ok` 不是 `false` | `done` | 拿到存下的结果。 |
| 返回 `{ok: false, operationRejected: true}` 或 `{ok: false, operationRejected: false}` | 分别记为 `failed`、`unknown`，优先于下方文本判断 | 仅在确认未执行时重试。 |
| 返回含 `"type": "validation"` 的 `{ok: false, …}` | `failed` | 照常执行。 |
| 返回其他 `{ok: false, …}` | `unknown` | 409。 |
| 抛出带 `operationRejected: true` 的错误 | `failed` | 照常执行。 |
| 抛出带 `operationRejected: false` 的错误 | `unknown` | 409。 |
| 抛出带 `retrySafe: true`，或状态码 400、401、403、404 的错误（且没有 `operationRejected`） | `failed` | 照常执行。 |
| 抛出其他错误（超时、5xx、崩溃） | `unknown` | 409。 |

写 `run` 时：

- 只有**确定远端什么都没发生**时才抛 `retrySafe: true`（或 400/401/403/404）。远端写已经开始之后才收到的 4xx，要带 `operationRejected: false`。
- 超时、上游 5xx 不要标成安全：防止重复写靠的就是这道拦截。
- 不经工具调用的写（在自己的 `brokerRoutes` 里）也可以用同一套记录：SDK 的 `recorded(w, body, run)`。
- `deploy/restart-safe.sh` 重启前，会等 10 分钟内开始、仍为 `pending` 的写记录。扩展自己追踪的工作（不经工具调用提交的作业）也可以拦住重启：建一个名为 `busy_work` 的 SQL 视图，带一列计数 `n`；`SUM(n)` 不为 0 时脚本会等。

不用 `mutating` 也可以在 `run` 里要求已批准的工作：`must(w.task, 'tool.write')`。

### 7.4 在工具里请本人单项批准

不可逆或影响大的操作（发布、合并、删除、付款），在 `run` 里请本人批准：

```ts
const code = await requireApproval(w.task, 'acme_publish', fingerprint({site: args.site}), `Publish site ${args.site}`);
```

本人收到一条带 6 位代码的消息，在自己的私聊里回「批准 <代码>」或「拒绝 <代码>」。`requireApproval` 成功时返回批准 id；本人拒绝抛 403；还在等、或这个任务同一工具已有一项在等，抛 409。它的错误都带 `retrySafe: true`，所以在 `mutating` 工具里，本人批准后同样的调用会正常执行，而已经成功的调用不会执行第二次。完整规则见 [permissions.md](permissions.md)。

**在 `run` 里第一个 `await` 之前调用 `requireApproval`。** 只有 `run` 开头同步执行的那一段，能把写记录标成「等待批准」：这样等待期间服务重启会清掉它，重复调用会被告知在等批准；否则这次写会被留成「结果未知」。

### 7.5 工具的其他责任

- 读了别的场景的私有资料（另一家公司的文档、本人的私人资料）？调用 `taint(w.task_id, [场景 id])`。否则内核不知道这个任务碰过它，可能把答复发到不该看到的地方。
- 访客任务只能调用 `audience` 含 `'guest'` 的工具。在 `run` 里进一步收窄（只看自己的作业、只能用某些命令）：用 `w.task.space_id === 'guest'` 和 `cliUserOf(w.task)` 判断是谁。
- webhook 任务只可调用接收扩展显式声明的 `hookOnly` 工具。
- 「谁可以」一律问 `can()` / `must()`，不要自己解析 `origin`。


### 接收外部事件的专用工具

在扩展清单声明 `hooks.tools`。在扩展工具中设置 `hookOnly: true`，仅允许同名扩展的 webhook 创建且正在运行的任务使用。多个接收端使用 `hookOrigin` 第四个参数传入稳定连接 ID。建任务前核验上游签名、收件人、发件人和事件。

扩展启动期间及停止后，webhook 请求会收到 HTTP 503 和 Retry-After 响应头。任务工具清单只展示允许的内置工具和接收扩展的事件工具，实际调用时仍会复核授权。

处理工具调用时，根据任务 ID 找到原始事件，复查当前绑定，由服务端确定回复目标。不要接受调用方指定的回复连接或接收人。原有的受众和写入检查继续生效。其他扩展工具和路由保持关闭。原生服务见 [MCP 请求来源](mcp.md)，本人审批见[待办决策](decisions.md)。

### 7.6 `McpTool`

`{description, inputSchema, audience?, forward?, dispatch?, mcpResult?, after?}`。只出现在 MCP 里、转给扩展工具的入口：`forward: '<工具>'` 把参数原样转给那个工具；`dispatch: true` 按调用参数里的 `tool` 转发（这时 schema 可以声明 `tool`，比如一个枚举）。用来在几个 shell 侧工具前面放一个统一的 MCP 入口。目标工具自己的受众和 `mutating` 照样生效。

### 7.7 工具输出

结果保持小而且是文字：它会回到模型的上下文里。返回标识和摘要，不要返回整份文档；大的输出写到任务工作区的文件里（`writeFileIn(workspaceOf(w.task), rel, data)`），返回路径（`/workspace/<rel>`）。

## 8. HTTP 面

| | `routes` | `cliRoutes` | `hooks` | `brokerRoutes` |
|---|---|---|---|---|
| 监听 | `127.0.0.1:18760` | 同左；路径必须以 `/api/cli/` 开头 | 同左；挂在 `/api/hooks/<name>/` 下 | broker `:18761`，在任务网络网关上 |
| 谁调用 | 看板（浏览器） | `herald` 命令行 | 外部服务 | 任务容器 |
| 鉴权 | 看板登录（内核负责） | 路由调用 `cliUser(req)`（命令行密钥 `<前缀>_…`） | 路由自己验签 | 路由调用 `ctx.worker(req)`（任务令牌） |
| 请求体 | JSON，最大 2 MB | JSON，最大 2 MB | 原始 `Buffer`，`hookLimits.bodyLimit` | JSON，最大 8 MB |

看板服务对每个请求（`core/main.ts`）：

- `Host` 必须是 `127.0.0.1:18760`、`localhost:18760` 或 `HERALD_HOSTS` 里的名字，否则 403。
- `/api/cli/` 和 `/api/hooks/` 下的路径：不查 Origin，不要看板登录，由路由自己鉴权。
- 其他非 GET/HEAD/OPTIONS 请求：`Origin` 的主机必须等于 `Host`（防 CSRF），否则 403。
- 其他 `/api/*`（`/api/auth/*` 除外）：要有看板会话，否则 401。
- 除 `/api/hooks/*` 外，每个客户端每分钟 300 次（路由可以用 `config: {rateLimit: {...}}` 单独设）。
- 错误：抛出的错误 `statusCode` 小于 500，或为 502/503/504 时，调用方收到 `{error: 消息}`；其他一律变成通用的 500，消息记成事件。

所以：

- **看板 API**：用 `routes` 注册在 `/api/<名字>/…` 下，登录和 CSRF 由内核负责。看板部件里用 `request('/<名字>/…')` 调用（看板 SDK 会加上 `/api` 前缀）。
- **命令行 API**：用 `cliRoutes` 注册在 `/api/cli/<名字>/…` 下，第一行 `const user = cliUser(req)`。没有或无效的密钥它抛 401，访客账号访问 `/api/cli/me|client|ask|upload|tasks…` 以外的路径它会拒绝。只给本人的路由再加 `ownerOnly(user)`（否则 403）。用 `cliRoutes` 注册在 `/api/cli/` 以外的路径，会改按看板登录规则处理。
- **webhook**：用 `hooks` 注册，路径是相对的（`app.post('/', …)` 就是 `POST /api/hooks/<名字>`）。任何 Content-Type 都原样放在 `req.body` 里，是一个 `Buffer`（没有请求体时是空 `Buffer`），所以能对原始字节验签。超过 `bodyLimit` 返回 413；超过 `perMinute`（本扩展一个固定的一分钟窗口）返回 429 并带 `Retry-After`。完整做法见 [integrations.md](integrations.md)。
- **broker 路由**：`const w = ctx.worker(req)` 返回 `Worker`；令牌无效抛 401，任务已停止抛 403（传 `allowCheckpoint = true` 时放行暂停、被拦的任务），并执行访客和 webhook 围栏：访客任务只能访问 `guestRoutes` 里列出的路径，webhook 任务一条也访问不了。

### 路由隔离

每个插件（扩展、通道、执行器）的路由注册在各自的 Fastify 作用域里（`core/isolate.ts`）：

- 路径和已注册的路由（内核的、别的插件的、或自己的另一条）冲突，或者路由函数（`routes`、`cliRoutes`、`hooks`、`brokerRoutes`）抛异常，**只有这个插件**失败：日志打印 `[extension <名字>] 路由冲突：…` 或错误原因，记一条 `error` 事件，它在两个服务上注册的所有路由都返回 503，`GET /health` 的 `degraded` 里出现 `plugins`，扩展被卸下（工具、MCP 入口、连接卡片、能力行都移除，`start` 不再调用）。内核和其他扩展照常运行。
- 你在路由函数里加的钩子、Content-Type 解析器、decorate，只对自己的路由生效。
- 在路由函数里同步注册路由。嵌套的 `app.register(async s => …)` 里的路由冲突也能被拦住，但嵌套插件里的其他错误拦不住，可能让服务起不来。

扩展路由在内核路由之后挂载，所以冲突时报的是扩展，不是内核。

## 9. 看板部件：`web/index.tsx`

```tsx
import { ConnectorCard, useApp, request, type ExtensionWeb } from '../../../web/sdk';

function AcmeCard({ space }: { space: string }) {
  const { state } = useApp();
  return (
    <ConnectorCard space={space} connector="acme" description="Acme reports and webhooks">
      <p className="muted small">Events received: {state.extensions?.acme?.events ?? '—'}</p>
    </ConnectorCard>
  );
}

export default { connectors: { acme: AcmeCard } } satisfies ExtensionWeb;
```

`ExtensionWeb`（`web/extensions.ts`，经 `web/sdk.ts` 导出）：

| 字段 | 显示在 |
|---|---|
| `connectors: Record<id, ComponentType<{space: string}>>` | 场景的「连接」页；`id` 对应服务端的 `connectors`。 |
| `usage: ComponentType` | 「用量」页末尾。 |
| `system: ComponentType` | 「系统」页，服务信息旁边。 |
| `task: ComponentType<{taskId: string}>` | 任务详情里、时间线之后（例如扩展为这个任务保存的文件）。 |
| `navFilter: ExtensionNavFilter` | 按需过滤、重排或重命名原生侧栏导航条目（`page`、`section`、`space`），抛错时自动保留原导航。 |
| `shell: ComponentType<ShellRenderProps>` | 用自定义门户壳层包裹已解析页面内容，由宿主 `ErrorBoundary` 保护，异常时自动回退到 `defaultShell()`。 |

- `pnpm build` 收集内核内的扩展，以及构建环境的 `HERALD_EXTENSIONS` 和 `HERALD_PLUGIN_DIRS` 指定的外部扩展。新增看板部件后需要重新构建。
- 只显示服务端报告已加载的扩展（`state.extensions` 里有它）。
- 服务端数据：`useApp().state.extensions?.<name>`（`state()` 或 `stateForActor(actor)`）。调用自己的路由：`request(path, method?, body?)`，`path` 相对 `/api`。
- 只从 `web/sdk.ts` 引用：`api`、`request`、`useApp`、`useAsync`、`useHeraldState`、`useHeraldApi`、`useHeraldRoute`、`useHeraldLocale`、`Button`、`useBusy`、`Field`、`Checkbox`、`SecretField`、`secretSaved`、`Badge`、`Card`、`Empty`、`Loading`、`ErrorNote`、`Note`、`Stat`、`Dialog`、`Tabs`、`Facts`、`Section`、`ConnectorCard`、`lines`、`RevokeButton`、`brand`、`formatTime`、类型 `ExtensionWeb`、`ExtensionNavFilter`、`NavEntry`、`ShellRenderProps` 和看板数据的类型。`scripts/check` 拒绝看板部件引用 `web/` 的其他模块或服务端代码，也拒绝服务端代码引用 `web/`。

### 导航过滤与自定义壳层

在 `extension.json` 的 `requiresSdk` 中声明 `web.shell-primitives` 后，可使用 `navFilter`、`shell` 及宿主 Hooks（`useHeraldState`、`useHeraldApi`、`useHeraldRoute`、`useHeraldLocale`）。需要调整原生侧栏条目时使用 `navFilter`，需要完全自定义导航布局与门户外观时使用 `shell`，详见下文「宽 SDK 底层原语」。

### 对话侧栏

扩展可在 `extension.json` 的 `requiresSdk` 中声明 `web.chat-aside`，通过 `slots.chatAside` 向当前网页对话的侧栏添加组件。宿主成功读取消息后才挂载组件。切换对话或关闭面板会卸载组件，多个扩展共享一个面板。宽屏上的展开状态按账号保存在当前浏览器，窄屏抽屉默认关闭。

`threadId` 和 `spaceId` 标识对话与空间。`canWrite` 可用于隐藏只读对话中的编辑控件。扩展接口仍需按请求身份核验对话权限。`onClose()` 可重复调用，关闭后焦点回到面板开关。

```tsx
import {defineWebExtension, t} from '@herald/sdk/web';

export default defineWebExtension({
  slots: {
    chatAside: ({threadId, spaceId, canWrite, onClose}) => (
      <section>
        <p>{spaceId} / {threadId}</p>
        {!canWrite && <p>{t('Read only', '只读')}</p>}
        <button type="button" onClick={onClose}>{t('Done', '完成')}</button>
      </section>
    ),
  },
});
```

### 条件显示和按需加载

在 `extension.json` 的 `requiresSdk` 中声明 `web.conditional-slots` 后，所有命名插槽都可以使用组件简写或 `{component, visible}`。宿主以当前账号的 `AppState` 和当前插槽的上下文同步调用 `visible(state, context)`。省略时默认显示。条件返回 false 或抛错时，宿主跳过该插槽。条件函数需要保持纯净，使用已有状态判断，网络请求和 React hooks 放在组件内部。服务端仍需按实际请求身份核验权限。

| 插槽 | 可用于判断的上下文 |
|---|---|
| `overview`、`topbarRight`、`sidebarFooter` | 空对象 |
| `sceneHeader`、`sceneBody` | `spaceId` |
| `channelSetup` | `spaceId`、`channel` |
| `chatAside` | `threadId`、`spaceId`、`shared`、`canWrite` |

将较重的部分放在独立模块中，通过 React 的 `lazy` 按需导入。每个插槽有独立的加载提示和渲染错误处理，失败时用户仍可操作其他组件。下面的例子只在本人可编辑的非共享对话里显示待办面板。

```tsx
import {lazy} from 'react';
import {defineWebExtension} from '@herald/sdk/web';

export default defineWebExtension({
  slots: {
    chatAside: {
      visible: (state, chat) => state.actor?.role === 'owner' && !chat.shared && chat.canWrite,
      badge: (state, chat) => state.tasks.filter(task =>
        task.space_id === chat.spaceId && task.status === 'awaiting_approval'
      ).length,
      component: lazy(() => import('./Pending')),
    },
  },
});
```

`Pending.tsx` 默认导出接收 `ChatAsideProps` 的组件。面板收起时，宿主对可见插槽调用 `badge(state, context)`，累加正整数并在超过 99 时显示 `99+`。无效值或抛错的计数器会被忽略。条件和计数器的上下文类型是 `ChatAsideContext`。若全部插槽都隐藏，面板和开关会一起消失。需要按条件隐藏时使用 `visible`，组件返回 null 仍会占用插槽。

## 10. 命令行部件：`cli.mjs` 与 `cli.owner.mjs`

公开的 `herald` 命令行只含通用命令。已登录的命令行每次运行都会请求 `GET /api/cli/client`，把拿到的扩展脚本注册到这一次进程里（只在内存中）：

| 账号等级 | 拿到 |
|---|---|
| owner | 每个扩展的 `cli.mjs` 和 `cli.owner.mjs` |
| friend | 清单写了 `"cliTier": "friend"` 的扩展的 `cli.mjs` |
| visitor | 什么都没有 |

只有从部署自己的服务器安装的命令行才会加载这些脚本；经 `HERALD_EXTENSIONS` 加载的扩展同样下发脚本。

部署 [herald-dev build](devkit.md) 的产物时，在 `extension.json` 中逐个声明脚本。例如，`"assets": ["cli.mjs"]` 会将本地的 `cli.owner.mjs` 留在构建目录之外。仅当产物接收者可以查看所有者命令时，才将 `"cli.owner.mjs"` 加入清单。

脚本是一个函数的函数体，能直接用命令行传进来的上下文：`commands`、`helpTopics`、`cliExtras`、`whoamiParts`、`api`、`die`、`parse`、`human`、`upload`、`follow`、`server`、`cfg`、`sleep`、`save`、`readStdin`、`short`、`when`、`at`、`only`，以及 `join`、`basename`、`readFileSync`、`writeFileSync`、`existsSync`、`statSync`、`mkdirSync`、`createHash`、`spawn`、`unlinkSync`、`createWriteStream`、`renameSync`、`Readable`、`pipeline`（见 `channels/cli/herald.mjs` 的 `loadClient`）。脚本里不能 `import`。

```js
// extensions/acme/cli.mjs
commands.acme = {
 group: 'more', summary: 'Show Acme status', tier: 'friend',
 detail: () => ['Usage: herald acme', '', 'Prints how many Acme events arrived.'],
 run: async args => { const r = await api('/api/cli/acme/status'); console.log(`${r.events} events`); },
};
```

- `commands.<名字> = {run(args), tier?, owner?, group?, summary?, help?, detail?(tier), hidden?, order?, see?}`。`tier` 是能用这条命令的最低等级：`'visitor'`、`'friend'`（默认）或 `'owner'`；`owner: true` 等于 `'owner'`。`group` 是帮助里的分组（`ask`、`files`、`account`、`more`，或在 `cliExtras.groups` 里加的 `{id, title, after}`）。没有 `summary` 时取 `help` 的第一行。
- `helpTopics.<名字> = {summary, tier?, detail(tier)}` 增加一页 `herald help <名字>`。
- `whoamiParts.push(async (me, tier) => [[标签, 值], …])` 给 `herald whoami` 加行。
- `cliExtras` 还接受 `friendCan`、`examples`、`taglines`、`askHelp`、`cancelHelp`、`filesHelp`、`putTargets`（`{key, names, usage, help, defaultDir}`）、`adminOptions`（`{key, names, usage, help, column(user)}`）。
- 权限仍由服务端负责：命令的 `tier` 只决定帮助里显示什么。命令要调用你的 `cliRoutes`，由它们调用 `cliUser` / `ownerOnly`。
- `scripts/check` 对 `extensions/*/cli.mjs` 和 `extensions/*/cli.owner.mjs` 都做语法检查。

## 11. 密钥与凭据

代码、仓库、提示词、技能、事件、日志、`state()`、连接卡片的 `status()`、容器 `env`、错误消息里，都不能出现密钥。

| 需要 | 用 |
|---|---|
| 扩展自己带密钥的配置（API 密钥、webhook 共享密钥） | `saveCredential(space, kind, value)` 和 `credential(space, kind)`。用主密钥（AES-256-GCM）加密存在 `credentials` 表。`kind` 用扩展名（如 `credential('private', 'acme')`）。从只有本人能调的路由写入（`cliRoutes` + `ownerOnly`，或看板路由），这样值不会经过模型。 |
| 本人在看板上填写的命名凭据 | `secret(name, field = 'value')` 返回该字段或 `null`。表单用 `owner_config action=secret op=define` 声明（`{name, title?, note?, fields: [{key, label, secret?, required?, placeholder?, help?}]}`），显示在「系统 → 凭据」，本人在那里填，或用 `herald secret set <name> [field]` 从标准输入写。值存为 `credential('private', 'secret:<name>')`，从不返回给模型；看板上密钥字段同样只写不读。只在服务端代码里读。 |
| 自己存加密数据 | `seal(value)` → base64 字符串；`unseal(字符串)` → 值。 |
| 只需比对的令牌 | `hash(token)`（SHA-256 十六进制）；用 `safeEqual(a, b)` 比较（常量时间，长度不同直接 false）。 |
| 展示文字时遮住密钥 | `redact(text)` 把像令牌、密钥、私钥的内容替换掉。 |

`mcpServers` 可以把凭据交给 MCP 服务（`headers` 或 `env`），但这些值随后在执行器配置里，对容器执行器来说就是在任务容器里。容器不该拿到的东西，放在扩展工具后面。

## 12. 数据、表与备份

- **表**：控制数据库是 `db`（`node:sqlite` 的 `DatabaseSync`，文件 `<data>/control/herald.sqlite`）。在 import 时建自己的表，加上名字前缀：`db.exec('CREATE TABLE IF NOT EXISTS acme_events(id TEXT PRIMARY KEY, received TEXT NOT NULL)')`。给内核的表加列用 `try { db.exec('ALTER TABLE …') } catch {}`。控制数据库在每份备份里。
- **设置**：`getSetting(key, fallback)` / `setSetting(key, value)` 往 `settings` 表存 JSON。键名用 `<扩展名>.<什么>`。
- **文件**：`root` 是数据目录（`$HERALD_DATA`，默认 `/srv/herald`）。文件放在自己的子目录里，如 `<root>/acme/`。路径来自任务时用 `ensureDirIn`、`readFileIn`、`writeFileIn`：它们拒绝符号链接和越界路径。
- **备份**：在 `dataDirs` 里列出自己的文件夹（相对 `root`，如 `['acme']`），夜间归档和看板的加密导出就会带上它们。声明过的文件夹永久记在设置里，数据比代码活得久（升级、停用、卸载都不丢）。条目不合法时扩展不加载。
- **进行中的工作**：见 7.3 节的 `busy_work`。

## 13. 隔离与失败时的行为

扩展和服务共用一个进程。内核能拦的地方都拦住了：

| 失败 | 结果 |
|---|---|
| 清单不对、`herald` 不在范围、import 出错、名字冲突、`dataDirs` 不合法、能力名重复 | 不加载；日志里 `[extension <名字>] <原因>`；服务照常运行。 |
| 路由冲突或路由函数抛异常 | 只有这个扩展失败：路由返回 503、被卸下、记 `error` 事件、`/health` 的 `degraded` 出现 `plugins`（第 8 节）。 |
| `start` 抛异常 | 宿主调用 `stop`、记录错误并注销该扩展。 |
| 工具的 `run` 抛异常 | 这次调用失败（7.2）；写记录记为 `failed` 或 `unknown`（7.3）。 |
| `prompt.*`、`mcpServers`、`taskFolders`、`outbound` 抛异常 | 记日志，当作空或不改。 |
| `state`、`status`、`continuity`、`traces`、`takeover`、`cliUserInfo`、`cliRedact`、`taskDetail`、`taskEnd` 抛异常 | 忽略（当作空或不改）。 |
| `container` 抛异常 | 被接住并记日志（`[extension <名字>] container hook: …`）；容器照常启动，但这个任务里没有这个扩展的挂载、环境变量和 PATH，依赖它们的工具会在容器里失败。务必不抛。 |
| 未处理的 Promise 拒绝、阻塞事件循环 | 拦不住：影响整个服务。异步错误自己接住，不要阻塞事件循环。 |

## 14. 自装扩展

**旧版迁移。** 升级后，Herald 仍能加载所有者在旧版中批准的原始扩展。新增和更新扩展由管理员部署。会话任务不能安装代码、试运行扩展或注册持久的容器命令。

1. 备份控制数据库、`extensions-installed.json`、`ext/` 和扩展数据。保留原来的文件夹和文件内容。服务启动时会复核已启用版本的指纹，遇到不匹配时停用该版本。连续五次启动都未稳定运行满一分钟，旧版扩展也会停用。
2. 接手维护时，把已批准的源码复制到自己的仓库，改用 `@herald/sdk` 并声明 `herald` 和 `requiresSdk`。将原先保存在 `owntools/` 的脚本整理成经过审核的[扩展工具](#7-工具)。升级备份会保留这些旧文件，恢复文件后仍需由管理员部署相应工具。
3. 在开发环境中依次运行 SDK 的 `check`、`test` 和 `build`。测试使用当前系统账号的权限运行代码。请在独立实例中验证 `dist/<名字>` 成品。
4. 切换到新成品时，在[模块配置](modules.md)中显式列出所有需要的扩展并提供相应目录。这样会跳过旧安装清单，避免重复加载。按[部署与升级](devkit.md#部署与升级)核对原有数据、权限并准备回退。

## 15. 打包与安装

### 15.1 两种安装方式

| | 复制进内核的 `extensions/<名字>/` | 用 `HERALD_EXTENSIONS` 指向文件夹 |
|---|---|---|
| 怎么装 | 复制文件夹（不能是符号链接） | 在服务环境里写目录，逗号或冒号分隔（例如 systemd drop-in：`Environment=HERALD_EXTENSIONS=/opt/acme-herald/extensions/acme`） |
| SDK 引用 | `@herald/sdk` | `@herald/sdk`，由宿主在运行时解析 |
| `profile.extensions` | 生效（是列表时只加载列出的） | 不生效：总是加载 |
| `optIn: true` | 要在 `profile.extensions` 里点名 | 算已点名 |
| `web/index.tsx` | `pnpm build` 时打包 | 构建时设置相应目录就会打包 |
| 部署前检查 | `node scripts/sdk.mjs check extensions/acme` | `node scripts/sdk.mjs check /opt/acme-herald/extensions/acme` |
| `cli.mjs`、`skills/`、`library/` | 生效 | 生效 |
| npm 包 | 内核的 `node_modules`（不属于 SDK） | 只有自己目录里的 `node_modules` |

在服务器上复制安装：

```sh
cp -r /path/to/acme-herald/extensions/acme extensions/acme
# profile.extensions 是列表时，把 "acme" 加进去
scripts/check                  # 要输出 check: OK
pnpm build                     # 只在扩展带 web/ 时需要
deploy/restart-safe.sh         # 等不能被打断的工作结束后重启
```

重启后确认日志里有 `[extensions] … acme …`，并且没有以 `[extension acme]` 开头的行。加载失败的扩展被跳过、服务照常运行，所以「服务起来了」说明不了什么。注意 `deploy/restart-safe.sh` 重启前会对内核做语法检查，但不查 `extensions/`：先跑 `scripts/check`。

### 15.2 版本

在 `herald` 中声明支持的宿主范围，在 `requiresSdk` 中列出业务用到的能力。例如 `~0.2.2` 接受 0.2.2 起的补丁版本，范围上限为 0.3.0（不含）。使用公开的 `@herald/sdk` 入口和子路径。引用宿主内部模块或依赖数据库表结构会让产品与具体实现绑定。

按照[部署与升级](devkit.md#部署与升级)在候选宿主上验证原有成品和源码。运行 `node scripts/sdk.mjs features` 查看能力列表。编辑器的类型包可以单独更新。升级验证期间保持业务代码不变。

### 15.3 依赖

运行时的 `import` 从文件的真实目录逐级向上找：

- 优先用 Node 内置模块（`node:crypto`、`node:sqlite`、全局 `fetch`），大多数扩展什么都不用装。
- 复制安装的扩展能看到内核的 `node_modules`（`fastify`、`zod`、`ws` 等），但那是内核自己的选择，随时会变；只用来写类型（`import type`）最安全。
- 外部文件夹看不到内核的 `node_modules`。
- 要自带依赖：在扩展文件夹里放 `package.json`，在那里 `npm install --omit=dev`；内核的 `pnpm install` 不会替你装。

扩展运行在主机上。任务容器里能跑什么由执行镜像（`deploy/worker/`）决定；扩展只能用 `container` 加挂载、环境变量和 PATH。

### 15.4 检查外部扩展

在宿主仓库运行 `node scripts/sdk.mjs init ../team-portal` 创建扩展。已有项目直接用 `node scripts/sdk.mjs check ../team-portal` 检查实际目录的清单、语法和类型。再将 `HERALD_EXTENSIONS` 指向同一目录，在隔离实例验证加载和投递。详见[开发指南](development.md)。

## 16. SDK 参考

外部扩展使用 `@herald/sdk`，看板组件使用 `@herald/sdk/web`，宿主驱动使用 `@herald/sdk/driver`。运行时模块由宿主提供。

### 16.1 定义与类型

| 导出 | 签名 | 用途 |
|---|---|---|
| `defineExtension` | `(e: HeraldExtension) => HeraldExtension` | `index.ts` 的 default export。 |
| `defineHarness` | `(h: Harness) => Harness` | `harness.ts` 的 default export（[harnesses.md](harnesses.md)）。 |
| `defineChannel` | `(c: Channel) => Channel` | `channel.ts` 的 default export（[channels.md](channels.md)）。 |
| `defineCapabilities` | `(defs: Record<string, {who: string, check: (task, ctx) => string \| null}>) => void` | 增加能力行（[permissions.md](permissions.md)）。 |
| `defineChoiceKind` | `(kind: string, def: ChoiceKind) => void` | 登记一种带回复按钮的本人消息（`enqueue(..., {kind})`）；本人的回答由 `def.answer.handle(ref)` 处理，不跑模型。 |
| 类型 | `HeraldExtension, Worker, PromptTask, Setting, ExtensionTool, McpTool, BrokerContext, CliContext, OwnerAction, CliUserOp, UploadTarget, Harness, HarnessField, Role, Audience, CliTier, Capability, Channel, ChannelContext, Received, Inbound, RichMessage, Choice, ChoiceKind, ChoiceState` | `import type {…} from '@herald/sdk'`。 |

### 16.2 数据

| 导出 | 签名 | 用途 |
|---|---|---|
| `db` | `DatabaseSync` | 控制数据库。 |
| `root` | `string` | 数据目录。 |
| `seal` / `unseal` | `(value: any) => string` / `(value: string) => any` | 用主密钥加解密。 |
| `hash` | `(s: string) => string` | SHA-256 十六进制。 |
| `safeEqual` | `(a: string \| Buffer, b: string \| Buffer) => boolean` | 常量时间比较。 |
| `getSetting` / `setSetting` | `(key, fallback = null) => any` / `(key, value) => void` | JSON 设置。 |
| `credential` / `saveCredential` | `(space, kind) => any` / `(space, kind, value) => void` | 加密凭据（没有时为 `null`）。 |
| `secret` | `(name: string, field = 'value') => string \| null` | 命名凭据的一个字段，只在服务端用。 |
| `event` | `(kind, message, space = null, task = null) => void` | 一条运行事件（看板「事件」）。带任务时，`question`、`blocked` 和（看板任务的）`complete` 会通知本人。 |
| `now` | `() => string` | ISO 时间（UTC）。 |
| `monthKey` / `monthStart` | `() => string` | 部署时区的当前月份 `YYYY-MM` / 本月起点的 UTC ISO 时间。 |
| `getSpace` / `listSpaces` | `(id) => Space & {connectors} \| null` / `() => (Space & {connectors})[]` | 场景及其连接卡片。 |
| `collabSettings` | `() => object` | 协作设置（含默认值）。 |
| `HERALD_VERSION`、`satisfies` | `string`、`(version, range) => boolean \| null` | 内核版本；范围判断（`null` 表示无法解析）。 |

### 16.3 部署信息

`AGENT`（智能体名字）、`OWNER`、`OWNER_FULL`（「名字（别名）」）、`TZ`（IANA 时区）、`TZ_LABEL`、`profile`（已合并默认值，只读）、`profileEnv()`（给子进程的 `{HERALD_PROFILE}`）、`localTime(at = new Date(), len = 16)`（`2026-12-06 08:30`；`len` 取 10 得日期，19 带秒）、`localIso(at = new Date())`（带偏移的 ISO）、`tzOffset(at = new Date())`（相对 UTC 的分钟数）、`formatMoney(amount, currency)`。

### 16.4 权限

| 导出 | 签名 | 为真的条件 / 作用 |
|---|---|---|
| `can` | `(task, capability, ctx = {}) => string \| null` | 拒绝理由，或 `null` 表示允许。未知能力名会抛异常。 |
| `must` | `(task, capability, ctx = {}) => void` | 不允许时抛 403，消息就是理由。 |
| `authorizedWork` | `(t) => boolean` | `mode = 'work'` 且已批准。 |
| `ownerAsked` | `(t) => boolean` | 本人提的（他的消息或看板），不论是否已批准。 |
| `ownerSpoke` | `(t) => boolean` | 本人亲自发起（消息、看板、他的命令行），不是代办、旁听或知识整理。 |
| `ownerSeat` | `(origin) => boolean` | 目的地是本人自己的私聊或私信。 |
| `ownerReleased` | `(t) => boolean` | 本人发起并已批准的工作：资料发到哪由他决定。 |
| `ownerOverview` | `(t) => boolean` | 能看跨公司的总览（本人座位、看板、本人命令行，或本人在私人场景、主工作区里问）。 |
| `delegatedTask` | `(t) => boolean` | 成员在本人常设授权下办的事。 |
| `memberConfig` | `(t) => boolean` | 主工作区成员提的：可以改设置数值。 |
| `memberWork` | `(space, chatId?) => boolean` | 这个场景或群开了成员代办。 |
| `taskAudience` | `(task) => Audience` | `guest`、`owner` 或 `member`。 |
| `tierOf` | `(user) => CliTier` | `owner`、`friend` 或 `visitor`。 |
| `taskOrigin` | `(t) => any` | 解析后的 origin（读不了时为 `{}`）。 |
| `hookOrigin` / `fromHook` | `(extension, sender: {id, name?}, ref, connection?) => object` / `(origin) => boolean` | webhook 任务的 origin（[integrations.md](integrations.md)）。 |
| `disclosable` | `(task, origin = 任务自己的) => boolean` | 目的地的受众能看到任务读过的全部资料。 |
| `taint` | `(taskId, labels: (string \| null \| undefined)[]) => void` | 标记任务读过的资料。 |
| `readableScopes` / `writableScopes` | `(space) => string[]` / `(t) => string[]` | 知识库可读、可写范围。 |
| `requireApproval` | `(task, tool, fp, summary, waitMs = 15 * 60e3, opts: {anyTask?, op?} = {}) => Promise<string>` | 单项批准（7.4）。 |
| `fingerprint` | `(x: any) => string` | `JSON.stringify(x)` 的 SHA-256 前 32 位十六进制。 |
| `grantCovers` / `grantWrite` | `(task, tool) => boolean` / `(task, tool, summary, amount = 0, operationId?) => Grant` | 预先授权的检查和记录（[permissions.md](permissions.md)）。 |

### 16.5 任务、消息、知识库、文件

| 导出 | 签名 | 用途 |
|---|---|---|
| `taskCreate` | `(space, title, prompt, mode, origin, approved, sessionKey?) => Promise<string>` | 新建任务；`mode` 为 `'work'` 或 `'qa'`；`approved: false` 时等本人批准。已批准的任务入队，调度器随即运行。 |
| `kick` | `() => void` | 立刻跑一次调度。 |
| `brokerURL` | `string` | 任务容器里看到的 broker 地址。 |
| `recorded` | `(w, body, run: (operationId) => Promise<any>) => Promise<any>` | 只执行一次的写记录（7.3）。 |
| `runExtensionTool` | `(name, w, args) => Promise<any>` | 从服务端代码运行一个已登记的扩展工具（没有时抛 404）。直接调用 `run`：不处理受众和 `mutating`。 |
| `enqueue` | `(origin, body, opts = {}) => string \| null` | 把消息放进发件箱。`opts`：`taskId`、`kind`（默认 `'result'`，通知用 `'notice'`，或 `defineChoiceKind` 登记的种类）、`ref`、`replyTo`、`attachments`、`rich`（`RichMessage`）、`notBefore`（ISO）、`hold`。每条都过外发检查。`origin` 为 `null` 时返回 `null`。 |
| `ownerInbox` | `(company?: {space, kind, config} \| null) => object \| null` | 本人的私聊（先用公司机器人，否则监督机器人）；都没有时为 `null`。 |
| `ownerDestination` | `(configSpace, platform, config) => object` | 经某个连接私信本人的目的地。 |
| `changedBy` | `(w) => string` | 事件文字里的「谁改的」。 |
| `redact` | `(s) => string` | 遮住像令牌的内容。 |
| `tokenStats` | `(sinceIso) => {runs, input, cacheWrite, cacheRead, output, total, apiEquivalentUsd, maxContext}` | token 用量。 |
| `receiptReminder` | `(task) => string \| null` | 给执行器用：聊天任务是否该先回一句。 |
| `kbWrite` | `(p: {scope, id?, path?, move?, title?, summary?, tags?, body?, append?, source?, files?}, author = AGENT) => {id, version, path, assets}` | 写知识库页面。它自己不查权限：先检查 `can(task, 'knowledge.write')` 和 `writableScopes(task)`。 |
| `workspaceOf` / `sessionHome` | `(t) => string` | `/workspace`、`/session` 在主机上的路径。 |
| `ensureDirIn` / `readFileIn` / `writeFileIn` / `openFileIn` | 见 [channels.md](channels.md) | 防越界的文件访问。 |
| `taskRoots` / `attachmentsFor` | `(t) => string[]` / `(t, list) => {path, name}[]` | 任务能附带文件的目录；容器路径换成主机路径（最多 9 个）。 |
| `cliUserOf` / `guestForwards` | `(t) => string \| null` / `(user?) => any[]` | 任务背后的命令行账号；成员借出的 SSH 转发。 |

### 16.6 通道与执行器

通道辅助（`record`、`registerChat`、`earlierMessages`、`EARLIER_MS`、`restartConnectors`、`sceneWith`、`refused`、`isOwnerDestination`、`choicesOf`、`choiceState`、`choiceKind`）见 [channels.md](channels.md)。执行器辅助（`keyRefused`、`clearHarnessDown`、`harnessOf`、`mainHarness`）和提示词辅助（`systemFor`、`sessionSystem`、`lineDiff`、`updateNote`）见 [harnesses.md](harnesses.md)。

### 16.7 `core/sdk-base.ts`

给在自己进程里运行的代码用。它不加载控制服务，只导出：`db, root, seal, unseal, hash, getSetting, setSetting, credential, saveCredential, event, now`、`AGENT, OWNER, OWNER_FULL, TZ, TZ_LABEL, profile, profileEnv, localTime, tzOffset, formatMoney`、`systemFor, sessionSystem, lineDiff, updateNote`、`kbWrite`。它和服务一样需要 `HERALD_DATA` 和 `HERALD_KEY`。

## 17. 自查清单

结构
- [ ] 文件夹名 = `extension.json` 的 `name` = `index.ts` 里的 `name`；`version` 是 `x.y.z`；有 `description`；`herald` 范围测过；写了 `license`。
- [ ] `index.ts` 默认导出 `defineExtension({...})`；import 时除了建表和 `defineCapabilities` 不做别的；循环和定时器在 `start` 里启动、在 `stop` 里停下。
- [ ] 独立扩展通过 `@herald/sdk` 及其公开子路径导入宿主能力。看板使用 `@herald/sdk/web`，独立宿主驱动使用 `@herald/sdk/driver`。用开发工具包检查、测试和构建源码，再由管理员部署审核通过的成品。

命名
- [ ] 工具、别名、MCP 入口的名字合规，不是保留名，不以 `my_` 开头，不重复；参数里没有 `tool`。
- [ ] `ownerActions`、`cliUserOps`、`sections`、`uploadTargets`、连接卡片 id、设置键不和内核或别的扩展冲突。
- [ ] 路由在 `/api/<名字>/`、`/api/cli/<名字>/`、`/api/hooks/<名字>/` 和 broker 的 `/<名字>/…` 下；表名、设置键带扩展名。

权限
- [ ] 每个工具都有意识地定了 `audience`；只在命令行成员确实需要时加 `guest`，并在 `run` 里继续围住。
- [ ] 写操作声明了 `mutating`（或调用 `must(w.task, 'tool.write')`）；只在远端确定没发生任何事时才抛 `retrySafe`。
- [ ] 不可逆的操作在第一个 `await` 之前调用 `requireApproval`，指纹只含决定这个操作的参数。
- [ ] 「谁可以」用 `can()` / `must()` 和 SDK 的身份函数；扩展特有的规则用 `defineCapabilities` 定义成 `<扩展名>.<什么>`。
- [ ] 读了别的场景的数据就调用 `taint`。
- [ ] webhook 建的任务用 `hookOrigin`，绝不用 `platform: 'dashboard'`。

密钥与数据
- [ ] 代码、仓库、提示词、技能、事件、日志、`state()`、`status()`、容器 `env`、错误消息里都没有密钥；凭据只经 `credential` / `saveCredential` / `secret`。
- [ ] `run` 和每条路由都校验输入；上游错误只报状态码和简短原因。
- [ ] 文件放在 `root/<自己的文件夹>` 下，并在 `dataDirs` 里声明。

失败
- [ ] `container` 不抛异常（抛了这个任务就没有它的挂载）；异步错误都接住；不阻塞事件循环。
- [ ] 本地按第 2 节测过，部署后用 `herald ask --test` 验证；会对外写的工具用测试群或测试账号。

## 在独立仓库开发团队扩展

在宿主目录运行以下命令。已有扩展可跳过第二步。检查命令也接受包含多个扩展的父目录。

```sh
node scripts/sdk.mjs features
node scripts/sdk.mjs init ../team-portal
node scripts/sdk.mjs check ../team-portal
```

在 `extension.json` 中用 `herald` 指定版本范围，用 `"requiresSdk": ["team.tasks", "chat.shared"]` 声明必需的接口。宿主在导入前检查依赖。用 `supportsSdk(name)` 检查可选接口。能力清单描述宿主提供的接口，具体操作还要看部署配置和当前用户权限。扩展运行在宿主进程内，只安装可信代码。

生成的 `GET /api/team-portal/workspace` 展示如何从请求取得身份并组合两类数据。私有页面可按下面的方式创建任务和共享对话。

```ts
import {defineExtension, requireRole, teamTasks, webChat, z} from '@herald/sdk';

export default defineExtension({
 routes(app) {
  app.post('/api/planning/start', async req => {
   const actor = requireRole(req, ['owner', 'admin', 'member']);
   const {spaceId, title, prompt} = z.object({
    spaceId: z.string(), title: z.string(), prompt: z.string(),
   }).strict().parse(req.body);
   return teamTasks.submit(actor, {spaceId, title, prompt});
  });
  app.post('/api/planning/shared', async req => {
   const actor = requireRole(req, ['owner', 'admin', 'member']);
   const {spaceId, title} = z.object({spaceId: z.string(), title: z.string()}).strict().parse(req.body);
   return webChat.createThread(actor, {spaceId, title, shared: true});
  });
 },
});
```

- `teamTasks.submit` 返回 `id` 和 `awaitingApproval`。列表通过 `teamTasks.list(actor, {...query, ...next})` 翻页。用 `webChat.sendMessage(actor, thread.id, {text})` 发送一轮。共享对话只在团队模式的工作空间创建，发言人的执行会话分开，讨论中只引用已发布的有限历史。
- 团队模式下，主管机器人的群聊使用所在工作空间的权限，成员私聊按账号隔离工作目录。可在 `profile.team.spaces` 按空间设置 `{"web":"review","chat":"members","memberConfig":false}`。Web 默认逐项审批，群聊默认允许成员委托。`members` 要求已绑定且有写权限。所有者在核实身份后调用 `bindChannelMember(owner, {platform, appId, senderId}, userId)`。身份与登录分开管理。服务端从已认证请求取 actor，使用最新成员关系和请求授权范围的交集。
- `routeTask(task, origin, context)` 可读取 `context.team`、`builtinRole`、`previous` 和 `cacheWarm`。用 `registerTaskRole` 增加角色。执行档案、模型、缓存策略的选择都保留请求来源和权限。详见 [执行器](harnesses.md) 和 [渠道事件](channels.md)。
- `container().appendPath` 将个人工具放到系统工具之后。`skillDirs(task)` 可选择 `task.userSkillDir` 或 `task.spaceSkillDir` 下的集合，空值表示本次不可用。个人技能仅用于私人会话。独立示例位于 `examples/`，通过 `HERALD_EXTENSIONS` 指定目录加载。`example-skill-review` 展示独立评审流程，`example-fleet` 展示实例间交换提案标题。
- Web 页面可选 `fullBleed` 和 `visible(state)`。使用 `settingsTabs` 的 `icon`、`group`（`general` | `system` | `runtime` | `extensions`）、`order`、`keywords` 和 `visible(state)` 时，在 `requiresSdk` 中声明 `"web.settings-tabs"`：`order` 仅在同组扩展项内排序（位于内置项之后），`visible(state)` 仅用于界面显示过滤而非服务端鉴权（服务端路由仍须独立鉴权）。导航可配置 `navOverrides.rail`。后端 `publicAvatar` 可通过公开的 `/api/auth/avatar` 提供最多 512 KiB 的 PNG、JPEG 或 WebP。
- 分片传输需要双方设置。扩展声明 `hookLimits: {bodyLimit: 8388608, perMinute: 900}`，部署设置 `HERALD_HOOK_LIMITS='{"transfer":{"bodyLimit":8388608,"perMinute":900}}'`，将 transfer 换成扩展名。每项取两侧较小值，部署最高 16 MiB 和每分钟 3600 次。反向代理也需允许相同大小的请求。扩展负责验证原始请求签名。
- `validateSkillMarkdown(id, text)` 可在保存前检查技能内容，返回 `{ok, ...}`。`instanceShmDir()` 首次调用时创建进程私有的临时目录，使用后请及时清理文件。传入名称时，返回 Linux 下供 `mkdtemp` 使用的路径前缀。

## 宽 SDK 底层原语（容器、受控代理、持久化、审计与门户壳层）

在 `extension.json` 的 `requiresSdk` 中按需声明以下四组正交特性：

| 特性名 | 导出原语 | 用途 |
|---|---|---|
| `sdk.containers` | `runReadOnlyContainer`、`buildReadOnlyContainerArgs` | 在无网络、只读、降权且受内存/PID 上限约束的容器内执行受控命令，只读挂载当前任务的 `/session` 或 `/workspace` |
| `sdk.scoped-proxy` | `createScopedHttpProxy` | 建立流式背压、单次或限次票据、严格 origin/path/method 白名单与服务端 Header 注入的受控 HTTP 代理 |
| `sdk.storage` | `createExtensionStore`、`recordExtensionAudit` | 基于 `extension_kv` 表的命名空间隔离键值存储（支持事务内原子 `update`）与自动脱敏的结构化扩展审计日志 |
| `web.shell-primitives` | `useHeraldState`、`useHeraldApi`、`useHeraldRoute`、`useHeraldLocale`、`navFilter`、`shell` | 稳定的前端数据/API/路由/语言 Hooks、侧栏任意条目过滤/重排/重命名原语与带 `ErrorBoundary` 回退的自定义门户壳层 |

### 服务端原语示例

```ts
import {
  defineExtension,
  runReadOnlyContainer,
  createScopedHttpProxy,
  createExtensionStore,
  recordExtensionAudit,
} from '@herald/sdk';

const store = createExtensionStore('acme-tools');

export default defineExtension({
  async start({signal}) {
    const proxy = await createScopedHttpProxy({host: '127.0.0.1', port: 0, maxConcurrent: 4});
    signal.addEventListener('abort', () => void proxy.close(), {once: true});

    const ticket = proxy.issueTicket({
      ttlMs: 60_000,
      maxUses: 1,
      allowedOrigins: ['https://api.example.com'],
      allowedPaths: ['/v1/reports/'],
      allowedMethods: ['GET'],
      injectHeaders: {authorization: 'Bearer host-managed-token'},
    });
    void ticket;
  },
  tools: {
    acme_check: {
      description: 'Inspect a file inside /workspace using an isolated read-only container.',
      inputSchema: {type: 'object', properties: {dir: {type: 'string'}}},
      async run(w, args) {
        const res = await runReadOnlyContainer({
          task: w.task,
          mount: 'workspace',
          workdir: String(args.dir || '/workspace'),
          image: 'acme-lint:1',
          cmd: ['lint', '--json'],
          memoryMb: 128,
          pidsLimit: 64,
        });
        const runs = store.update<number>('runs', n => (n ?? 0) + 1);
        recordExtensionAudit('acme-tools', {
          taskId: w.task_id,
          spaceId: w.space_id,
          action: 'lint.run',
          summary: `Completed run #${runs}`,
          detail: {ok: res.ok},
        });
        return res;
      },
    },
  },
});
```

- `runReadOnlyContainer` 强制锁定 `--pull=never --rm --init --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user 10001:10001`，内存上限不超过 `512m`、PID 上限不超过 `128`，不注入凭据或宿主机环境变量，超时自动 `docker rm -f` 清理孤儿容器。
- `createScopedHttpProxy` 端到端流式转发请求与响应（不整包缓冲），客户端断连或票据撤销时立即中止上游请求，拒绝请求附带 `Connection: close`，并通过 `proxy.sanitize(text)` 脱敏活跃票据与注入头。
- `createExtensionStore(pluginId)` 仅存非敏感业务状态；密钥和令牌仍应使用 `credential` / `saveCredential`。

### Web 导航过滤与门户壳层

```tsx
import {
  defineWebExtension,
  useHeraldState,
  useHeraldLocale,
  type ShellRenderProps,
} from '@herald/sdk/web';

function CustomPortalShell({route, navigate, content, defaultShell}: ShellRenderProps) {
  const {state} = useHeraldState();
  const locale = useHeraldLocale();
  if (route.page === 'settings') return defaultShell();
  return (
    <div className="custom-portal" data-locale={locale}>
      <nav>
        <button type="button" onClick={() => navigate('overview')}>Overview ({state.tasks.length})</button>
      </nav>
      <main>{content}</main>
    </div>
  );
}

export default defineWebExtension({
  // 隐藏内置工作空间区块与任务入口，其余条目保持原样；回调抛错时宿主自动保留原导航。
  navFilter: items => items.filter(item => item.id !== 'spaces' && item.id !== 'tasks'),
  // 自定义壳层由宿主 ErrorBoundary 保护，渲染异常时自动回退到原生默认壳层。
  shell: CustomPortalShell,
});
```

- 未声明 `navFilter` 或 `shell` 时，原生侧栏和默认壳层零开销、行为保持 100% 不变。
- `useHeraldApi()` 返回宿主核心 `api` 客户端，`useHeraldRoute()` 返回当前 `{page, id, query, navigate}`。

## 容器调度扩展

在清单 `requiresSdk` 中声明 `worker.placement`。在宿主侧导出 `workerPlacement`，由管理员在[部署配置](operations.md)中选定。下例的 `backend.ts` 由部署方实现。启动时选择一次，切换需要重启。

```ts
import {defineExtension, type WorkerPlacementProvider} from '@herald/sdk';
import {fleet} from './backend.ts';

const provider: WorkerPlacementProvider = {
  ready: (space, harness, wake) => fleet.ready(space, harness, wake),
  acquire: (space, harness, wake) => fleet.reserve(space, harness, wake),
  hasNode: id => fleet.contains(id),
  connection: async id => ({context: await fleet.verifiedContext(id)}),
  withdraw: () => fleet.withdraw(),
  close: () => fleet.close()
};
export default defineExtension({name: 'fleet', workerPlacement: provider});
```

- `ready` 是同步、无阻塞的筛选。异步探测完成后调用 `wake()`。只为获准的空间和执行器返回 true。
- `acquire` 没有空位时返回 `undefined`。成功时返回 `{nodeId,image,lease,mapSource}`。节点 ID 用 1–48 个小写英文字母或数字，镜像为 `sha256:` 加 64 个小写十六进制字符。`lease.valid()` 在启动前复核，`release()` 在本次启动结束时归还。运行期占用需按实际容器寿命追踪。
- `mapSource({source,target,readOnly,taskFolder})` 只映射宿主已批准的挂载源，返回绝对路径或 `undefined`。目标与只读属性由内核保留。节点不可用时保留原归属。`hasNode` 应覆盖正在排空的节点。`connection` 返回已核验的 Docker 上下文 `{context}` 或受控 SSH 别名 `{host}`。不要从用户输入获取节点。
- 可选的 `health()` 返回 `{engine,state}` 数组，`withdraw()` 撤回等候，`close()` 释放调度资源。使用 SDK 的 `createWorkerPool(config, listWorkers)` 复用本地排队逻辑时，为远端池提供隔离的文件和对应引擎的活跃预约 ID 查询；查询失败应抛错，避免把未知状态解释为空闲。
