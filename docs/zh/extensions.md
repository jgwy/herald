[English](../en/extensions.md)

# 扩展（Extension）

扩展是一个 TypeScript 文件夹，在不改内核的前提下给 Herald 加上部署自己的能力：给智能体的工具、MCP 服务、HTTP 路由（看板、命令行、broker、签名 webhook）、看板卡片、命令行命令、提示词和指南、技能、设置项、后台任务。一个部署 = 原样发布的内核 + 它的 `extensions/` + 它的 `config/`；内核可以随时升级，扩展不用动。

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
 任务容器（每个任务一个）：执行器、mcp/server.mjs（Herald 工具，含扩展工具）、
                          config/mcp.json 与 extension.mcpServers 的服务、/opt/worker/skills
```

- 扩展的服务端代码（`index.ts` 及它引用的文件）**运行在主机上的控制服务进程里**，拥有服务的全部权限，并没有和内核隔离开。
- 进入任务容器的只有：扩展的 `skills/`，以及 `container` 钩子加的挂载、环境变量和 PATH。
- 容器里没有任何凭据。需要密钥的事写成扩展工具，在服务器上执行，智能体经 broker 调用。

## 2. 用 `extensions/example` 快速上手

`extensions/example/` 是内核自带的一个完整的最小扩展：一个工具（`example_clock`）、一个设置项、一份指南、一个技能、一张看板卡片、一条命令行路由和一个命令行命令。它标了 `optIn: true`，只有被点名时才加载。

### 2.1 在本机跑起来（不需要 Docker 和聊天平台）

```sh
git clone <内核仓库> herald && cd herald
pnpm install --frozen-lockfile

T=$(mktemp -d)
head -c 32 /dev/urandom > $T/master.key
cat > $T/profile.json <<'EOF'
{"agent":{"name":"Herald"},"owner":{"name":"Alex"},"timezone":{"id":"UTC","label":"UTC"},"extensions":["example"]}
EOF
HERALD_DATA=$T/data HERALD_KEY=$T/master.key HERALD_CONFIG=$T/profile.json HERALD_BROKER_HOST=127.0.0.1 node core/main.ts
```

- 要在内核目录里启动：加载器和看板静态文件都按当前目录查找。
- `HERALD_BROKER_HOST=127.0.0.1`：broker 默认监听 Docker 任务网络的网关，笔记本上没有这个网络。
- `"extensions": ["example"]` 点名了这个 opt-in 示例。`profile.extensions` 是列表时，`extensions/` 下只加载列出的文件夹。

日志里会有 `[channels] …`、`[extensions] example`、`[harnesses] …`。坏掉的扩展打印 `[extension <名字>] <原因>` 后被跳过，服务照常启动。

### 2.2 以任务的身份调用工具

正式环境里，智能体经 `mcp/server.mjs` 调工具，它带着任务令牌向 broker 发 `POST /tool`。本机没有容器，就直接在**临时**数据库里造一个运行中的测试任务和它的令牌（绝不要对真实部署这么做）：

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

1. 把 `extensions/example/` 复制成 `extensions/<名字>/`（小写字母、数字、连字符）。改 `extension.json` 和 `index.ts` 里的 `name`，以及工具、设置项、连接卡片、指南的 id。
2. 要默认加载就去掉 `optIn: true`，或者把 `<名字>` 加进 `profile.extensions`。
3. 跑 `scripts/check`（必须输出 `check: OK`），重启服务。有 `web/` 部件时再跑 `pnpm build`。

### 2.4 在内核目录之外开发

`index.ts` 用相对路径 `../../core/sdk.ts` 引用 SDK。在自己的仓库里开发时，把扩展放在 `<仓库>/extensions/<名字>/`，再建一个符号链接 `<仓库>/core -> <内核>/core`。Node 按真实路径解析模块，所以扩展和服务用的是同一份 `core/sdk.ts`（同一个数据库连接、同一套注册表）。做类型检查时还要把内核的 `channels`、`prompts`、`node_modules` 也链接过来，然后跑和 `scripts/check` 一样的 `tsc`：

```sh
node_modules/.bin/tsc --noEmit --allowImportingTsExtensions --module nodenext --moduleResolution nodenext \
  --target es2022 --lib es2023 --skipLibCheck --types node extensions/<名字>/*.ts 2>&1 | grep 'error TS' | grep -v TS7016
```

这样的文件夹用 `HERALD_EXTENSIONS=<仓库>/extensions/<名字>` 加载（第 15 节）。不要把它符号链接进内核的 `extensions/`：加载器会跳过符号链接。

## 3. 目录结构

```
extensions/<name>/
  extension.json            清单（必需）
  index.ts                  服务端入口（必需）：export default defineExtension({...})
  library/*.md              指南正文，在 index.ts 的 guides 里登记
  skills/<skill>/SKILL.md   技能，只读挂到每个任务容器的 /opt/worker/skills/<skill>/
  skills-manifest.json      可选：{"sources": {"<skill>": {"label", "version"|"commit"}}}，显示在技能目录里
  web/index.tsx             可选：看板部件（只有放在内核 extensions/ 下的才会被打包）
  cli.mjs                   可选：命令行命令（本人；cliTier 为 "friend" 时朋友也有）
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
| `version` | 是 | 必须以 `x.y.z` 开头（正则 `^\d+\.\d+\.\d+`），否则不加载。自装扩展要求正好是 `x.y.z`。 |
| `description` | 是 | 不能为空，否则不加载。 |
| `herald` | 建议 | 这个扩展适配的内核版本范围，和内核版本（`package.json` 的 `version`，SDK 导出为 `HERALD_VERSION`）比较。不在范围内或写法无法解析：不加载。没写：照常加载，日志里提醒一句。 |
| `license` | 否 | 只保存，不检查。 |
| `cliTier` | 否 | `"friend"`：`cli.mjs` 也下发给朋友账号。省略（或 `"owner"`）：`cli.mjs` 只给本人。 |

其他字段一律忽略。

**范围写法**（`core/version.ts`，npm semver 的一个子集）：比较式 `>=0.7`、`>0.6`、`<1`、`<=0.9`、`=0.7.2`；`^0.7`（`>=0.7.0 <0.8.0`）、`^1.2`（`>=1.2.0 <2.0.0`）；`~0.7.1`（`>=0.7.1 <0.8.0`）；x 范围 `0.7.x`、`0.7`、`*`；裸版本 `0.7.2`（精确匹配）。空格分隔表示同时满足（`>=0.7 <1`），`||` 表示任一（`^0.7 || ^1`）。缺的部分按 0 算，预发布标签忽略。从你验证过的最低版本写起，上限到下一个大版本。内核 1.0 之前，小版本之间也可能不兼容，升级前看更新说明。

服务环境里设 `HERALD_ALLOW_INCOMPATIBLE=1` 时，范围不符的组件也照常加载，只打印警告。用来在新内核上试扩展，不要用在生产上。

`channel.json`、`harness.json` 里的 `herald` 按同样规则检查。

## 5. 加载

`core/main.ts` 在注册任何路由之前，依次加载：通道（`loadChannels`）、扩展（`loadExtensions`）、执行器（`loadHarnesses`）。通道 id 先被占用，所以扩展的卡片不能和它重名。

### 5.1 加载哪些文件夹

1. 先是 `HERALD_EXTENSIONS` 里的每个目录（逗号或冒号分隔），都算**点名**。
2. 再是内核目录下的 `extensions/*`：
   - 跳过以 `.` 或 `_` 开头的文件夹；
   - 跳过符号链接（`readdirSync(..., {withFileTypes: true})` 把它们报告成非目录）；
   - `profile.extensions` 是列表时只加载列出的，并算点名；没设置时全部加载（不算点名）；`[]` 表示这个目录下一个都不加载。
3. 最后是自装扩展（第 14 节）中启用、且文件仍和批准时指纹一致的，算点名。
4. 同一目录只加载一次；没有 `index.ts` 的目录跳过。

`optIn: true` 而没被点名的扩展，静默跳过。

### 5.2 每个扩展

1. 读 `extension.json` 并校验（第 4 节），包括 `herald` 范围。
2. `import` 它的 `index.ts`，default export 必须是对象。import 期间用 `defineCapabilities` 定义的能力行记在这个扩展名下。
3. 对象里写了 `name` 的，必须等于文件夹名。
4. 名字检查。任何一项不通过，**整个扩展都不加载**：
   - 工具名和别名：匹配 `^[A-Za-z0-9_-]{1,64}$`；不以 `my_` 开头（留给智能体自己写的工具）；不是内核保留名；不与别的扩展的工具、别名、MCP 入口重名；扩展内部不重复。保留名：`lark`、`git`、`gitlab`、`github`、`ops`、`guide`、`knowledge-search`、`knowledge-read`、`history`、`company`、`inbox`、`skills`、`knowledge`、`request`、`send`、`schedule`、`question`、`help`、`bash`、`view_image`、`company_context`、`read_guide`、`recall`、`task_history`、`list_skills`、`send_message`、`schedule_wake`、`remember`、`request_work`、`herald_ops`、`git_remote`、`owner_config`、`usage`、`read_skill`、`web_search`、`web_fetch`。
   - 工具的 `inputSchema.properties` 里不能有 `tool`（这个键用来把工具名带给 broker）。
   - `mcpTools` 的名字按工具名规则检查，不能和本扩展的工具同名，每项都要有 `forward` 或 `dispatch`。
   - `ownerActions` 不能用内核的 action：`member_work`、`rule_add`、`rule_remove`、`list`、`approve`、`pending`、`task`、`answer`、`friend`、`executor`、`extension`、`secret`、`op`、`grant`、`settings`、`wakes`，也不能和别的扩展重名。
   - `connectors` 的 id 不能是 `gitlab`、`feishu_login`、某个通道 id，也不能和别的扩展、执行器的卡片重名。
   - `friendOps` 不能用 `list`、`approve`、`revoke`、`role`、`daily`，也不能和别的扩展重名。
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

`defineExtension(e)` 原样返回参数，只为类型检查。类型都从 SDK 引用：`import type {HeraldExtension, ExtensionTool, McpTool, Worker, PromptTask, Setting, BrokerContext, CliContext, OwnerAction, FriendOp, UploadTarget} from '../../core/sdk.ts'`。

`Worker` 是 broker 对调用者的描述：`{task_id, space_id, task, ...}`，其中 `w.task` 是 `tasks` 表的整行（`id`、`space_id`、`mode`、`approved`、JSON 字符串形式的 `origin`、`executor`、`session_key`、`taint` 等）。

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
| `ownerActions` | `Record<string, OwnerAction>` | 新的 `owner_config action=<名字>`。`OwnerAction = {description, params?, memberValues?, run(w, body)}`。`params` 是 JSON Schema 属性，并入 `owner_config` 的参数。调用 `run` 前 broker 检查 `config.change`：本人自己的任务，或 `memberValues.allowed(body)` 为真时的主公司成员（`memberValues = {label, allowed}`，`label` 是提示词里对这部分的叫法）。带 `statusCode` 的错误按该状态码返回 `{error}`，其他按 400。 |
| `friendOps` | `Record<string, FriendOp>` | 新的 `owner_config action=friend op=<名字>`。`FriendOp = {description, params?, memberValue?, run(w, body, user)}`；`user` 是 `cli_users` 行；`memberValue: true` 表示主公司成员也能用。 |
| `friendFields` | `string[]` | 扩展自己加到 `cli_users` 的列，显示在 `friend op=list` 和命令行的账号列表里。 |
| `sections` | `{context?, history?, ops?, taskDetail?}` | 内核读工具里由扩展提供的分区：`company_context section=<名>`（`{description, run(w, args)}`）、`task_history section=<名>`（`{description, run(taskId, limit)}`）、`herald_ops action=<名>`（`{description, run(args)}`）；`taskDetail(taskId)` 给 `herald_ops action=task` 加字段。 |
| `settings` | `Record<string, Setting>` | `owner_config action=settings` 能读写的键。`Setting = {desc, check(v), get(), set(v)}`：`check` 返回规范化后的值，不合法就抛（用 `statusCode: 400`）。和内核同名的键被忽略。键名写成 `<扩展名>.<什么>`。 |

### 6.3 HTTP

| 字段 | 签名 | 挂在哪 |
|---|---|---|
| `routes` | `(app: FastifyInstance) => void` | 看板服务 `127.0.0.1:18760`，要看板登录。见第 8 节。 |
| `cliRoutes` | `(app, ctx: CliContext) => void` | 同一服务，路径在 `/api/cli/` 下；`ctx = {cliUser(req), ownerOnly(user)}`。 |
| `hooks` | `(app) => void` | 同一服务，前缀 `/api/hooks/<name>/`；请求体是原始字节；不要登录，不查 Origin。 |
| `hookLimits` | `{bodyLimit?: number, perMinute?: number}` | `hooks` 的限制：请求体字节数（默认 64 KB，限定在 1 KB–1 MB），本扩展每分钟请求数（默认 60，限定在 1–600）。 |
| `brokerRoutes` | `(app, ctx: BrokerContext) => void` | broker `:18761`，只有任务容器访问得到；`ctx = {worker(req, allowCheckpoint?)}`。 |
| `guestRoutes` | `string[]` | `brokerRoutes` 里朋友（访客）任务也能调用的路径，精确匹配。 |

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
| `prompt.guest` | 同上 | 追加到访客（命令行朋友）会话的系统提示词。 |
| `prompt.privacy` | 同上 | 系统提示词「保密」一节末尾的条目（`- …`）；访客没有。 |
| `prompt.guestBase` | 同上 | 整段替换内核的访客系统提示词；第一个返回非空的扩展生效。 |
| `prompt.cli` | `(user) => string \| undefined` | 加在命令行朋友请求开头（`user` 是 `cli_users` 行）。 |
| `prompt.cliBusy` | `(taskId) => string \| undefined` | 这个用户另一条还在进行的请求占着什么（例如「作业 123（训练）」），写进同一段开头。 |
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
| `state` | `() => any` | 放进 `/api/state` 的 `state.extensions[<name>]`，给自己的看板部件用。没有 `state` 或它抛异常时为 `null`。 |
| `status` | `() => string[]` | 聊天命令 `/状态` 的附加行，也用在自装扩展的列表里。抛异常时忽略。 |

`state()` 和 `status()` 的结果会到浏览器，不要放密钥。

### 6.8 任务生命周期与后台

| 字段 | 签名 | 何时 |
|---|---|---|
| `continuity` | `(task) => Record<string, any> \| undefined` | 内核写任务交接记录（`/session/continuity.json`）时并入。让续跑的任务知道它在外面的作业。 |
| `traces` | `(task) => string[]` | 写任务记忆时，作为 `recall` 能搜到的行（例如「作业 123（运行中）」）。有痕迹的任务一定留下记忆。 |
| `takeover` | `(task) => string[]` | 另一个执行器接手时：任务在外面留下、不能重做的一切（每个云作业，出错的也算）。没有它时用 `traces`。 |
| `taskEnd` | `(taskId) => void \| Promise<void>` | 任务的执行器结束（完成、失败、崩溃）。释放按任务开的资源。错误被忽略。 |
| `start` | `() => void \| Promise<void>` | 服务完全起来后（broker、任务恢复、聊天连接都已启动）调用一次。定时器和循环在这里启动，不要在 import 时启动。抛异常时记日志，扩展仍保持加载。 |
| `stop` | `() => void \| Promise<void>` | 撤掉 `start` 做的一切（定时器、进程、连接）。只在运行中替换或停用自装扩展时调用；服务关闭时不调用。有 `start` 没 `stop` 的扩展不重启就换不掉。 |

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
| `mcpResult` | 否 | `run` 返回的已经是 MCP `CallToolResult`（`{content: [...]}`，如图片），原样透传。 |
| `mcp` | 否 | `false`：不单独列成 MCP 工具，但 `herald-tool` 和转发到它的 `mcpTools` 仍能调用。 |
| `aliases` | 否 | 给 `herald-tool` 和 broker 用的其他名字，不列进 MCP。 |
| `after` | 否 | MCP 清单里排在这个工具（内核或扩展的）之后；默认按加载顺序排在 `web_search` 前。 |
| `help` | 否 | 容器 shell 里 `herald-tool help` 的用法行；`''` 表示不列出。 |

受众：`owner` = 本人亲自发起的任务（他的消息、看板、他自己的命令行）；`member` = 公司和私人场景里的其余一切（别人、旁听轮、成员代办、知识整理轮、webhook 任务）；`guest` = 命令行朋友和访客（隔离的 `guest` 场景）。详见 [permissions.md](permissions.md)。

### 7.2 一次调用的流程

1. 模型调用 MCP 工具，`mcp/server.mjs` 带着任务令牌发 `POST /tool`，请求体 `{tool: '<名字>', ...参数}`。容器 shell 里 `echo '{"id":"r-1"}' | herald-tool <名字>` 走的是同一条路。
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
- webhook 任务调不了任何扩展工具（见 [permissions.md](permissions.md)）。
- 「谁可以」一律问 `can()` / `must()`，不要自己解析 `origin`。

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

- 构建时（`pnpm build`）由 `import.meta.glob('../extensions/*/web/index.tsx')` 收集。只打包内核 `extensions/` 里的文件夹；经 `HERALD_EXTENSIONS` 加载的和自装的扩展没有看板部件。
- 只显示服务端报告已加载的扩展（`state.extensions` 里有它）。
- 服务端数据：`useApp().state.extensions?.<name>`（你的 `state()`）。调用自己的路由：`request(path, method?, body?)`，`path` 相对 `/api`。
- 只从 `web/sdk.ts` 引用：`api`、`request`、`useApp`、`useAsync`、`Button`、`useBusy`、`Field`、`Checkbox`、`SecretField`、`secretSaved`、`Badge`、`Card`、`Empty`、`Loading`、`ErrorNote`、`Note`、`Stat`、`Dialog`、`Tabs`、`Facts`、`Section`、`ConnectorCard`、`lines`、`RevokeButton`、`brand`、`formatTime`、类型 `ExtensionWeb` 和看板数据的类型。`scripts/check` 拒绝看板部件引用 `web/` 的其他模块或服务端代码，也拒绝服务端代码引用 `web/`。

## 10. 命令行部件：`cli.mjs` 与 `cli.owner.mjs`

公开的 `herald` 命令行只含通用命令。已登录的命令行每次运行都会请求 `GET /api/cli/client`，把拿到的扩展脚本注册到这一次进程里（只在内存中）：

| 账号等级 | 拿到 |
|---|---|
| owner | 每个扩展的 `cli.mjs` 和 `cli.owner.mjs` |
| friend | 清单写了 `"cliTier": "friend"` 的扩展的 `cli.mjs` |
| visitor | 什么都没有 |

只有从部署自己的服务器安装的命令行才会加载这些脚本；经 `HERALD_EXTENSIONS` 加载的扩展同样下发脚本。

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
| `start` 抛异常 | 记日志；扩展保持加载，`start` 抛出前做过的事仍在。 |
| 工具的 `run` 抛异常 | 这次调用失败（7.2）；写记录记为 `failed` 或 `unknown`（7.3）。 |
| `prompt.*`、`mcpServers`、`taskFolders`、`outbound` 抛异常 | 记日志，当作空或不改。 |
| `state`、`status`、`continuity`、`traces`、`takeover`、`cliUserInfo`、`cliRedact`、`taskDetail`、`taskEnd` 抛异常 | 忽略（当作空或不改）。 |
| `container` 抛异常 | 被接住并记日志（`[extension <名字>] container hook: …`）；容器照常启动，但这个任务里没有这个扩展的挂载、环境变量和 PATH，依赖它们的工具会在容器里失败。务必不抛。 |
| 未处理的 Promise 拒绝、阻塞事件循环 | 拦不住：影响整个服务。异步错误自己接住，不要阻塞事件循环。 |

## 14. 自装扩展

智能体可以给自己写扩展并装上，前提是本人批准这份确切的文件（`owner_config action=extension`，`core/broker/install.ts`）。部署要在 `config/profile.json` 里设 `"selfInstall": true` 才开启；没开时 `op=install` 返回 403（智能体仍可以用 `op=tool_save` 写在容器里跑的小工具）。

| `op` | 作用 |
|---|---|
| `api` | 正在运行的 SDK：导出分组，或带 `name` 看某个导出的声明（`HeraldExtension`、`ExtensionTool`、`taskCreate` 等）。 |
| `check` | 把任务工作区里的文件夹复制成私有副本，跑安装检查；报告文件、大小、指纹、从代码看出的能力范围（凭据、数据库、网络、进程、文件、路由、建任务、发消息）、代码里写明的地址和路径、工具名。 |
| `try` | 在沙箱里跑这份副本（可带 `tool` + `args`、`secrets`、`mock`、`start: true`）。 |
| `install` | 请本人批准这份确切的文件，然后安装。 |
| `list`、`logs` | 已装扩展的版本、运行中的版本、能否热加载、工具、状态、旧版本；某个扩展最近 24 小时在服务 journal 里的日志行（单元 `HERALD_SERVICE`，默认 `herald`）。 |
| `source` | 把已装版本的文件复制到 `/workspace/extensions/<名字>` 供修改。 |
| `enable`、`disable`、`rollback`、`remove` | 在本人批准过的版本之间切换；`remove` 忘掉它（文件夹留在磁盘上）。 |
| `tool_save`、`tool_list`、`tool_remove` | 容器侧的小工具（不需要批准，在调用它的任务容器里、以该任务的权限运行）。 |

批准前检查的规则：

- 文件夹在任务的 `/workspace` 里；有 `index.ts` 和 `extension.json`；`name` 等于文件夹名，匹配 `^[a-z][a-z0-9-]{1,30}$`；不是内核 `extensions/` 里已有扩展的名字；`version` 正好是 `x.y.z`；有 `description`。
- 只允许 `.ts .mjs .js .json .md .txt` 文件；没有符号链接；最多 200 个文件、2 MB；没有 `web/` 和 `node_modules/`；`.ts` 文件要能解析。
- 只引用 `../../core/sdk.ts`、`../../core/sdk-base.ts`、`node:` 内置模块和自己的文件。

批准与安装：

- 只有本人发起的任务、或他批准过的请求能提出（`list`、`source`、`api`、`check`、`try`、`logs`、`install`、`tool_list`）；其余 op 要本人自己的任务。
- 批准请求里列出能力范围、地址、路径和文件。**只能由本人在聊天里亲自回复**（「批准 <代码>」）来批准；任何任务都不能用 `owner_config action=op` 代批，预先授权也覆盖不了。
- 装好的版本是 `<data>/ext/<sha256 前 12 位>/<名字>` 下的不可变文件夹，清单在 `<data>/extensions-installed.json`。每次启动都重新算指纹，不一致就停用。服务连续 5 次启动都没能稳定运行一分钟时，自装扩展会被停用。
- 没有 `routes`、`brokerRoutes`、`cliRoutes`、`hooks`，且有 `start` 就有 `stop` 的扩展，安装、更新、停用都在运行中完成；新版本 `start` 失败会恢复旧版本。否则服务经 `profile.ops.restartCommand`（默认 `deploy/restart-safe.sh`）重启。

这条路给智能体自己写的小扩展用。团队交付的扩展用复制或 `HERALD_EXTENSIONS` 安装（第 15 节）。

## 15. 打包与安装

### 15.1 两种安装方式

| | 复制进内核的 `extensions/<名字>/` | 用 `HERALD_EXTENSIONS` 指向文件夹 |
|---|---|---|
| 怎么装 | 复制文件夹（不能是符号链接） | 在服务环境里写目录，逗号或冒号分隔（例如 systemd drop-in：`Environment=HERALD_EXTENSIONS=/opt/acme-herald/extensions/acme`） |
| SDK 引用 `../../core/sdk.ts` | 直接解析到内核 | 上两级要有 `core` 链接（`/opt/acme-herald/core -> <内核>/core`） |
| `profile.extensions` | 生效（是列表时只加载列出的） | 不生效：总是加载 |
| `optIn: true` | 要在 `profile.extensions` 里点名 | 算已点名 |
| `web/index.tsx` | `pnpm build` 时打包 | 不打包 |
| `scripts/check` | 检查文件夹里每个 `*.ts` 的类型、`cli.mjs` 和 `cli.owner.mjs` 的语法、只经 SDK | 不检查：自己跑 `tsc`（2.4） |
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

`version` 按语义化版本递增。`herald` 写你实际测过的范围。只有几个 SDK（`core/sdk.ts`、`core/sdk-base.ts`、`web/sdk.ts`）是稳定接口；内核的其他模块随时会变。

升级内核时：

1. 看接口改动：`git diff <旧>..<新> -- core/sdk.ts core/sdk-base.ts core/extensions.ts web/sdk.ts web/extensions.ts`。
2. 检查：复制安装的跑 `scripts/check`；外部的跑 `tsc`（`core` 指向新内核）。
3. 在临时数据目录上把每个工具和路由走一遍（第 2 节）。
4. 部署：`pnpm install --frozen-lockfile`；有看板部件时 `pnpm build`；`deploy/restart-safe.sh`。
5. 看日志里的 `[extensions]` 和 `[extension <名字>]` 行。

### 15.3 依赖

运行时的 `import` 从文件的真实目录逐级向上找：

- 优先用 Node 内置模块（`node:crypto`、`node:sqlite`、全局 `fetch`），大多数扩展什么都不用装。
- 复制安装的扩展能看到内核的 `node_modules`（`fastify`、`zod`、`ws` 等），但那是内核自己的选择，随时会变；只用来写类型（`import type`）最安全。
- 外部文件夹看不到内核的 `node_modules`。
- 要自带依赖：在扩展文件夹里放 `package.json`，在那里 `npm install --omit=dev`；内核的 `pnpm install` 不会替你装。自装扩展不能有依赖。

扩展运行在主机上。任务容器里能跑什么由执行镜像（`image/`）决定；扩展只能用 `container` 加挂载、环境变量和 PATH。

### 15.4 herald-devkit（可选）

herald-devkit 是一套独立的可选工具，不在本仓库里。如果你手上有它，它提供项目模板（工具、webhook 接收、MCP 桥接）、`herald-check`（清单与 `herald` 范围、只经 SDK、没有密钥、路由命名空间、能力行已定义、真实加载一次、和 `scripts/check` 一样的类型检查）和 `herald-dev`（在临时数据目录上起一个真实内核、把扩展复制进去，给测试提供测试任务、工具调用、MCP 调用、签名 webhook 推送和批准）。它做的事都可以按第 2 节和 [development.md](development.md) 手工完成。

## 16. SDK 参考

组件只引用 `../../core/sdk.ts`；在自己进程里运行的代码（执行器的主机驱动、登录助手）引用 `../../core/sdk-base.ts`。`core/` 里的其他东西都是内部实现。

### 16.1 定义与类型

| 导出 | 签名 | 用途 |
|---|---|---|
| `defineExtension` | `(e: HeraldExtension) => HeraldExtension` | `index.ts` 的 default export。 |
| `defineHarness` | `(h: Harness) => Harness` | `harness.ts` 的 default export（[harnesses.md](harnesses.md)）。 |
| `defineChannel` | `(c: Channel) => Channel` | `channel.ts` 的 default export（[channels.md](channels.md)）。 |
| `defineCapabilities` | `(defs: Record<string, {who: string, check: (task, ctx) => string \| null}>) => void` | 增加能力行（[permissions.md](permissions.md)）。 |
| `defineChoiceKind` | `(kind: string, def: ChoiceKind) => void` | 登记一种带回复按钮的本人消息（`enqueue(..., {kind})`）；本人的回答由 `def.answer.handle(ref)` 处理，不跑模型。 |
| 类型 | `HeraldExtension, Worker, PromptTask, Setting, ExtensionTool, McpTool, BrokerContext, CliContext, OwnerAction, FriendOp, UploadTarget, Harness, HarnessField, Role, Audience, CliTier, Capability, Channel, ChannelContext, Received, Inbound, RichMessage, Choice, ChoiceKind, ChoiceState` | `import type {…} from '../../core/sdk.ts'`。 |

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
| `ownerOverview` | `(t) => boolean` | 能看跨公司的总览（本人座位、看板、本人命令行，或本人在私人场景、主公司里问）。 |
| `delegatedTask` | `(t) => boolean` | 成员在本人常设授权下办的事。 |
| `memberConfig` | `(t) => boolean` | 主公司成员提的：可以改设置数值。 |
| `memberWork` | `(space, chatId?) => boolean` | 这个场景或群开了成员代办。 |
| `taskAudience` | `(task) => Audience` | `guest`、`owner` 或 `member`。 |
| `tierOf` | `(user) => CliTier` | `owner`、`friend` 或 `visitor`。 |
| `taskOrigin` | `(t) => any` | 解析后的 origin（读不了时为 `{}`）。 |
| `hookOrigin` / `fromHook` | `(extension, sender: {id, name?}, ref) => object` / `(origin) => boolean` | webhook 任务的 origin（[integrations.md](integrations.md)）。 |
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
| `cliUserOf` / `guestForwards` | `(t) => string \| null` / `(user?) => any[]` | 任务背后的命令行账号；朋友借出的 SSH 转发。 |

### 16.6 通道与执行器

通道辅助（`record`、`registerChat`、`earlierMessages`、`EARLIER_MS`、`restartConnectors`、`sceneWith`、`refused`、`isOwnerDestination`、`choicesOf`、`choiceState`、`choiceKind`）见 [channels.md](channels.md)。执行器辅助（`keyRefused`、`clearHarnessDown`、`harnessOf`、`mainHarness`）和提示词辅助（`systemFor`、`sessionSystem`、`lineDiff`、`updateNote`）见 [harnesses.md](harnesses.md)。

### 16.7 `core/sdk-base.ts`

给在自己进程里运行的代码用。它不加载控制服务，只导出：`db, root, seal, unseal, hash, getSetting, setSetting, credential, saveCredential, event, now`、`AGENT, OWNER, OWNER_FULL, TZ, TZ_LABEL, profile, profileEnv, localTime, tzOffset, formatMoney`、`systemFor, sessionSystem, lineDiff, updateNote`、`kbWrite`。它和服务一样需要 `HERALD_DATA` 和 `HERALD_KEY`。

## 17. 自查清单

结构
- [ ] 文件夹名 = `extension.json` 的 `name` = `index.ts` 里的 `name`；`version` 是 `x.y.z`；有 `description`；`herald` 范围测过；写了 `license`。
- [ ] `index.ts` 默认导出 `defineExtension({...})`；import 时除了建表和 `defineCapabilities` 不做别的；循环和定时器在 `start` 里启动、在 `stop` 里停下。
- [ ] 只引用 `core/sdk.ts`（自己进程里用 `core/sdk-base.ts`）、`node:` 内置模块、自己的文件和自带依赖；看板部件只引用 `web/sdk.ts`。`scripts/check` 输出 `check: OK`。

命名
- [ ] 工具、别名、MCP 入口的名字合规，不是保留名，不以 `my_` 开头，不重复；参数里没有 `tool`。
- [ ] `ownerActions`、`friendOps`、`sections`、`uploadTargets`、连接卡片 id、设置键不和内核或别的扩展冲突。
- [ ] 路由在 `/api/<名字>/`、`/api/cli/<名字>/`、`/api/hooks/<名字>/` 和 broker 的 `/<名字>/…` 下；表名、设置键带扩展名。

权限
- [ ] 每个工具都有意识地定了 `audience`；只在命令行朋友确实需要时加 `guest`，并在 `run` 里继续围住。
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
