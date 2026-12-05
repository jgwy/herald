[English](../en/harnesses.md)

# 接入执行器（Harness）

执行器是真正跑模型、调工具、把任务做完的智能体程序：Claude Code、Codex、Antigravity，或者你加的新程序。代码和数据库里也叫 executor：`tasks.executor` 存的就是执行器 id。所有执行器在 Herald 里平等：同一套规则、同一套 Herald 工具（经 MCP）、每个任务同样一个隔离容器。本人在看板上给它们排顺序，第一个可用的接新任务，出问题时下一个接手。

接口是 `core/harness.ts` 里的 `interface Harness`。名词见 [concepts.md](concepts.md)。

## 两种运行方式

| | 容器运行器（`launch: {where: 'container', runner}`） | 主机驱动（`launch: {where: 'host', driver}`） |
|---|---|---|
| 智能体进程在哪 | 任务容器里 | 主机上，和控制服务在一起 |
| 内核怎么启动 | `docker run -i … node /opt/worker/harnesses/<id>/<runner>`，输入 JSON 从 stdin 传入 | 先把容器起成一个 shell（`sleep infinity`），在里面跑 `/opt/worker/prepare.mjs` 准备 `/session`，再在主机上 `node <driver>`，输入从 stdin 传入 |
| 命令在哪执行 | 容器里 | 驱动用 `docker exec <task.container> …` 在容器里执行 |
| 能引用什么 | 容器路径：`/opt/worker/prompts/index.mjs`、`/opt/worker/core/profile.mjs`、镜像里的 `node_modules` | `core/sdk-base.ts`（轻量 SDK，不加载控制服务） |
| 控制服务重启时 | 容器被停掉，任务重新排队（有未确认的对外写操作时改为阻塞） | 驱动继续跑；新服务按 `driverMarker` 找到它并接管 |
| 例子 | `codex`、`antigravity` | `claude-code` |

**优先选容器运行器。** 模型密钥不进容器，智能体也只碰得到这个任务的文件。只有智能体程序必须用主机上的登录状态（订阅账号）时才用主机驱动。

## 目录结构

```
harnesses/<id>/
  harness.json   name（= 文件夹名）、version（x.y.z）、description、herald、license
  harness.ts     export default defineHarness({...})，运行在控制服务里
  run.mjs        容器运行器（launch.where = 'container'）
  driver.mjs     主机驱动（launch.where = 'host'）
  notes.mjs      export const notes = (task, {AGENT}) => '…'   规则之后追加的文字
  web/index.tsx  可选看板部件：export default {connectors: {<id>: Component}}
```

- 整个文件夹只读挂到容器的 `/opt/worker/harnesses/<id>/`，挨着镜像的 `node_modules`，所以运行器能直接引用镜像里装好的包。
- `notes.mjs` 在容器和主机上都会用到：不要在里面引用 profile，`AGENT` 由调用方传入。
- `harness.ts` 只引用 `../../core/sdk.ts`，主机驱动只引用 `../../core/sdk-base.ts`。`scripts/check` 拒绝 `harnesses/` 下其他对内核的引用。容器运行器用的是容器路径（`/opt/worker/...`），这条检查管不到。

### 加载（`loadHarnesses`）

- `harnesses/` 下不以 `.` 或 `_` 开头、带 `harness.ts` 的文件夹；`profile.harnesses` 是列表时只加载列出的 id。`HERALD_HARNESSES`（逗号或冒号分隔）里的目录总会加载。
- `harness.json`：`name` 等于文件夹名，`version` 以 `x.y.z` 开头；`herald` 范围和扩展一样检查（[extensions.md](extensions.md)）。`harness.ts` 里的 `id` 等于文件夹名；重名被拒。坏掉的执行器记日志后跳过。
- `connectors` 卡片和扩展卡片一样登记（默认 `order: 'first'`）；id 不能和通道 id、内核卡片或已有卡片重名。
- 路由（`routes`、`brokerRoutes`）按执行器隔离：冲突或抛异常只让这个执行器的路由失败（503）。

## `Harness` 接口

### 必需字段

| 字段 | 类型 | 含义 |
|---|---|---|
| `id` | `string` | = 文件夹名，存在 `tasks.executor`。 |
| `label` | `string` | 看板、事件、通知里的名字。 |
| `launch` | `{where: 'container', runner: string} \| {where: 'host', driver: string}` | `runner` 是相对本文件夹的文件名；`driver` 是**绝对路径**（如 `join(import.meta.dirname, 'driver.mjs')`）。 |
| `ready()` | `() => {ok: boolean, reason?: string}` | 已配置、现在能用吗（有密钥、已登录）。密钥被拒、额度用完由内核另行记录，这里不用管。 |
| `hasSession(home, key)` | `(home, key) => boolean` | 这个对话已经有本执行器的原生会话（续接时不需要交接文字）。`home` 是会话目录在主机上的路径（容器里的 `/session`）。 |

### 可选字段

| 字段 | 含义 |
|---|---|
| `description` | 看板上的说明。 |
| `connection` | `{kind, fields: HarnessField[]}`：模型连接。看板「系统 → 执行器」按 `fields` 生成表单，加密存为 `credential('private', kind)`。`HarnessField = {key, label, secret?, type?: 'text' \| 'number', required?, placeholder?, help?}`。`kind` 不要和任何通道 id 相同（内核不查这一条，重名会共用同一份凭据）。用登录代替密钥的执行器不写它。 |
| `models` | `{perRole?, defaults?, suggestions?, pattern?}`。`perRole: true`：每种任务角色单独选模型（本人设置 `harnessModels`）；否则所有角色都用连接里的 `model`。`defaults`：按角色给默认值，或只给 `work`。`suggestions`：选择框里的候选；`pattern`：接受的模型名。 |
| `model(space, role)` | 特殊的取模型方式（比如某个场景有自己的连接）；返回 `undefined` 时走默认规则。 |
| `input(task, space)` | 并入运行器输入的额外字段。 |
| `handoff` | 新的原生会话要不要带上之前几轮的交接文字（默认 `true`）。 |
| `limitReset(error, lastSaid)` | 撞到用量上限：返回恢复时间（ISO），否则 `null`。 |
| `refused(error)` | 模型自己的安全审查拒绝了这一轮：返回 `true` 交给下一个执行器。 |
| `authFailed(error)` | 账号现在不能用（登录过期、欠费）：返回简短原因，否则 `null`。 |
| `relayed` | 模型调用经本执行器的 broker 中转并记进 `usage`（失败时能追到模型服务）。 |
| `relayRoutes` | 中转路径（精确路径，或以 `/` 结尾的前缀）。命令行（访客）任务和 webhook 任务也能访问。 |
| `brokerRoutes(app, {worker})` | broker 路由，一般就是模型中转。 |
| `routes(app)` | 看板 API 路由（登录流程），要看板登录。 |
| `connectors` | 连接页卡片 `{<id>: {label, scenes?, order?, status(space)}}`；正文在 `web/index.tsx`。 |
| `settings` | `owner_config action=settings` 能改的键：`{desc, check, get, set}`。 |
| `status()` | 看板执行器列表和 `owner_config action=executor` 里的附加字段。 |
| `statusLines()` | 聊天 `/状态` 里的行。 |
| `compact(job)` | 趁提示缓存还热，把自己闲置的会话压缩成摘要。 |
| `driverMarker` | 主机驱动命令行里的一段标记；重启后服务靠它找到还在跑的驱动。 |

## 谁来跑一个任务

| 函数（`core/harness.ts`） | 规则 |
|---|---|
| `harnessOrder()` | 本人排的顺序（设置 `harnesses.order`）；没排进去的已加载执行器排在后面。 |
| `ready(id)` | `ready().ok`，且没有因密钥被拒而退出轮换。 |
| `available(id)` | `ready(id)`，且不在额度暂停期（`limitedUntil`）。 |
| `mainHarness()` | 顺序里第一个 `ready` 的（都不 ready 时就是第一个）。 |
| `routeFor(task, origin, role)` | 本人的长期分派（设置 `harnesses.routes`）：按来源（`origin.extension` 或 `origin.platform`）、会话、话题、标题或提示末尾里的关键词、任务角色匹配。 |
| `pickHarness(task, role)` | 任务上钉住的执行器（`origin.executor`：本人指定、命令行 `--executor`、故障转移）→ 本人的分派 → `mainHarness()`。唤醒和续跑不会沿用上次跑它的执行器。选中的不 `available` 就按顺序找下一个可用的；都没有就把任务阻塞并写明原因。 |

所以**一个执行器都没配好时，新任务会立刻被阻塞**（「……，且没有可接手的执行器」）。

**按角色选模型。** 角色（`Role`）：`work`、`qa`、`light`（后台：知识整理轮、旁听轮）、`cli`（朋友的命令行请求）、`quiet`（安静群里的旁听轮）。`harnessModel(id, role, space)` 依次取第一个非空的：`model(space, role)` → 本人按角色的设置（`perRole` 时）或连接里的 `model` → 部署默认值 `profile.models.defaults[<id>][role]`（再退到其中的 `work`）→ 执行器的 `models.defaults[role]` → `models.defaults.work`。推理强度来自协作设置（`work`、`qa`）或角色强度（默认 `light: low`、`cli: medium`、`quiet: medium`）。

## 运行器拿到什么

内核把一个 JSON 写进运行器（或驱动）的 stdin（`core/tasks/scheduler.ts` 的 `startTaskInner`）：

| 字段 | 含义 |
|---|---|
| `id`、`space`、`mode`、`executor`、`sessionKey` | 任务 id、场景、模式（`work`、`qa`、`distill`）、本执行器 id、会话键。 |
| `home`、`forkFrom`、`container` | 会话目录的主机路径、分叉来源、容器名（主机驱动用它 `docker exec`）。 |
| `prompt` | 这一轮完整的用户消息：交接文字（需要时）+ 每轮附注 + 请求本身 + 图片提示。 |
| `rules`、`guides`、`skills`、`knowledge`、`continuity`、`images` | 本人的长期规则、指南索引、技能目录、知识库概览、续接记录、已下载的图片。 |
| `audience`、`ownerControl`、`chat` | `'owner'` 或 `'others'`、是否本人发起、聊天上下文。 |
| `model`、`effort`、`role`、`maxOutputTokens` | 模型、推理强度、任务角色、输出上限。 |
| `mcpServers` | 本任务能用的部署 MCP 服务，已按受众过滤：`{name, command?, args?, env?, url?, headers?}[]`。 |
| `broker`、`token` | broker 地址和本任务的令牌。**地址用这个字段，不要写死**（访客任务走另一个网关）。 |
| `persona`、`extensionSystem`、`extensionPrivacy`、`guestBase`、`webSearch`、`idleMinutes` | `systemFor(task)` 要用的部署和扩展文字、开关。 |
| `input()` 返回的字段 | 你自己加的。 |

容器里：

| 路径 | 内容 |
|---|---|
| `/workspace` | 场景工作目录（`work` 任务可写，其他只读）。 |
| `/session` | 本对话的目录（可写，跨轮保留）：原生会话、`notes.md`、`continuity.json`。 |
| `/opt/worker/prompts/*.mjs`、`/opt/worker/core/profile.mjs` | 规则和部署资料，当前版本。 |
| `/opt/worker/harnesses/<id>/` | 你的文件夹（只读）。 |
| `/opt/herald-mcp/mcp/server.mjs` | Herald 的 MCP 服务（容器运行器）。 |
| `/opt/worker/skills/` | 技能。 |
| `/tmp` | 512 MB tmpfs。 |

容器的根文件系统只读，以用户 10001 运行，去掉全部 capability，`no-new-privileges`，4 GB 内存、2 个 CPU、限制进程数。上网只能经只读出口代理（GET/HEAD/OPTIONS；见 [integrations.md](integrations.md)），broker 直连。

## 运行器要做的事

1. **写 `/tmp/herald-task.json`**：`{"broker": task.broker, "token": task.token}`，权限 600。容器 shell 里的 `herald-tool` 靠它。（主机驱动不用写：`prepare.mjs` 已经写好。）
2. **系统提示词**：`systemFor(task)` + `notes(task, {AGENT})`，交给 `sessionSystem(current, recordPath, fresh)`：
   - 新会话（`fresh = true`）记下这份系统提示词并原样返回；
   - 续接的会话返回开始时记下的那份（保住提示缓存），规则有变化时 `update` 是一段规则更新，接在这一轮消息后面。
3. **工具**：接上 Herald 的 MCP 服务，再加上 `task.mcpServers` 里的每一个：

   ```js
   const herald = {
    command: 'node',
    args: ['/opt/herald-mcp/mcp/server.mjs'],   // 主机驱动：仓库里的 mcp/server.mjs
    env: {HERALD_MCP_CONFIG: JSON.stringify({broker: task.broker, token: task.token}), HERALD_PROFILE: process.env.HERALD_PROFILE || ''},
   };
   ```

   `HERALD_MCP_CONFIG` 还可以带 `webSearch: true`（程序没有自带搜索、且有扩展提供后端时，加上 `web_search` 工具）和 `exclude: [工具名]`（去掉程序已有的同类 Herald 工具）。MCP 服务名 `herald` 是保留名。
4. **模型**：经 broker 中转时，把 `task.broker + <你的中转路径>` 当作模型服务地址，`task.token` 当作 API 密钥。容器里不放任何真实凭据。
5. **过程**：`POST /checkpoint` 记录过程（接手时下一个执行器读这些），`POST /progress` 报进度。
6. **结束**：成功 `POST /result`，失败 `POST /failure`。被控制服务重启打断（SIGTERM）时**什么都不报**，直接退出，任务会重新排队。
7. **从错误和进程输出里去掉令牌**：`String(err).split(task.token).join('[redacted]')`。内核记录 checkpoint 文字和进程输出时还会替换一次，但别依赖它。

### 翻译 `mcpServers`

| 执行器 | `command` 服务 | `url` 服务 |
|---|---|---|
| `claude-code`（主机） | 写进 `--mcp-config`，形如 `docker exec -i -e K=V <容器> <command> <args>`，即在任务容器里运行；`mcp__<名字>__*` 工具自动放行 | `{type: 'http', url, headers}`，从主机连接 |
| `codex`（容器） | `config.toml` 的 `[mcp_servers.<名字>]`：`command`、`args`、`env`；启动超时 60 秒，调用超时 600 秒 | `[mcp_servers.<名字>]` 的 `url` 和 `http_headers` |
| `antigravity`（容器） | `mcp_config.json`：`{command, args, env}` | `{serverUrl, headers}` |

新执行器把 `task.mcpServers` 逐个翻译成自己的配置，和 `herald` 服务放在一起。

## 运行器用的 broker 接口

broker 监听 18761 端口（生产环境在任务网络的网关上；本地开发用 `HERALD_BROKER_HOST=127.0.0.1`）。每个请求带 `Authorization: Bearer <token>`（或 `x-api-key: <token>`）。

令牌每次启动任务时随机生成，只以 SHA-256 存在 `worker_tokens` 表，7 天有效，进程退出时删除。`worker(req)`（`core/broker/context.ts`）把令牌换成任务，拒绝已取消、暂停、被拦的任务（`/checkpoint` 除外）；访客和 webhook 任务还要过各自的路径围栏。

生命周期接口（`core/broker/routes/lifecycle.ts`）：

| 接口 | 请求体 | 作用 |
|---|---|---|
| `POST /checkpoint` | `{executor, kind, text}` | 记一步过程。`kind` 用 `assistant`（模型说的话）和 `tool/call`（工具调用）：接手提示和 `limitReset` 的 `lastSaid` 读的就是这两类。 |
| `POST /progress` | `{message}` | 一条进度事件（看板可见）。 |
| `POST /result` | `{executor, text, sessionId?, schedule?, usage?}` | 本轮完成。`text` 是最终答复，内核负责发出（经外发检查）。`sessionId` 存到任务上；`schedule: {at, reason}` 安排下次唤醒（只对工作任务）；`usage.contextTokens` 超过阈值时轮换会话。 |
| `POST /failure` | `{error}` | 本轮失败，由 `handleFailure` 决定接下来怎么办。 |
| `GET /idle` | — | 本场景是否还有排队的任务。 |
| `POST /question`、`GET /question/:id` | `{question}` | 向本人提问并轮询答案。 |
| `POST /request` | `{title, prompt}` | 登记一项等本人批准的工作。 |

工具接口（`/shell`、`/tool`、`/tools`、`/send`、`/skills` 等）由 MCP 服务调用，运行器很少直接碰。

`/result` 的文字为空、只有静默标记、或以静默标记结尾时，不发消息；知识整理轮（`distill`）的结果从不发出。

## 故障转移（`handleFailure`）

`POST /failure {error}` 之后按顺序判断：

| # | 条件 | 处理 |
|---|---|---|
| 1 | `authFailed(error)` 返回原因 | 本执行器暂停 30 分钟（只通知本人一次）；下一个可用的立即接手（这一轮钉住它）；没有就排到 30 分钟后。 |
| 2 | `limitReset(error, lastSaid)` 返回时间 | 本执行器暂停到那个时间；下一个接手；没有就到点重跑。 |
| 3 | `relayed`，且本任务近 1 小时的 `usage` 里有 `rejected` 或 `outcome_unknown` | 当作模型服务故障：下一个接手一次（钉住）。 |
| 4 | `refused(error)` 为真 | 下一个接手。 |
| 5 | 第 3 条成立但没人能接手 | 等额度最先恢复的那个执行器到点，由它重跑。 |
| — | 都不是 | 任务阻塞；提问的人收到「没能处理完」；本人在看板上看到。 |

接手时任务以新的 `executor` 重新排队，提示换成接手提示：前一个执行器最近的工具调用（`tool/call` checkpoint）、最后说的话（`assistant` checkpoint）、扩展的 `takeover` 行（每个外部作业，避免重复提交），以及原请求。**checkpoint 记得越准，接手越顺。**

有两种情况不经过 `/failure`：

- **进程退出却没报结果**：任务阻塞，错误是「执行器退出（退出码）」加最后的输出（令牌已替换）。
- **中转发现密钥被拒**（401、402、403，或正文含 `plan_expired`、`invalid api key`）：中转调用 `keyRefused(id, status, text, space, task)`；执行器退出轮换，直到连接凭据重新保存或某次调用成功（`clearHarnessDown(id)`），只通知本人一次。

`limitReset`、`authFailed`、`refused` 只匹配确定的错误文字：误判会把任务白白挪来挪去。

## 模型中转与计量

把真实密钥留在控制服务里：在 `brokerRoutes` 里挂一个中转，运行器把它当模型服务用。

```ts
brokerRoutes(broker, {worker}) {
 broker.post('/mini/v1/chat/completions', async (req: any, reply) => {
  const w = worker(req);                                   // 令牌 → 任务；无效时 401
  if (w.task.executor !== 'mini') return reply.code(403).send({error: 'this executor may not use this relay'});
  // 1. 插一行 usage（status 'reserved'）  2. 带真实密钥转发  3. 按返回的用量结算
 });
}
```

路由可以单独放大请求体上限（`broker.post(path, {bodyLimit: 64 * 1024 * 1024}, handler)`；broker 默认 8 MB）。上游是流式返回时就流式转发。

`usage` 表：

| 列 | 含义 |
|---|---|
| `id`、`task_id`、`space_id` | 一次模型调用。 |
| `provider` | 执行器 id。 |
| `month` | `monthKey()`。 |
| `reserved`、`cost` | 预占与实际花费（按连接里配置的单价算）。 |
| `input_tokens`、`output_tokens`、`cached_tokens` | 用量。 |
| `status` | `reserved` → `settled`、`usage_unknown`（成功但没拿到用量）、`rejected`（上游非 2xx）、`outcome_unknown`（连接失败、流中断）。 |
| `created` | `now()`。 |

`handleFailure` 靠 `rejected` 和 `outcome_unknown` 认出模型服务故障：状态要记准。内核不替中转做预算控制，需要就在中转里自己做。

## 附注与工具名

内核规则（`prompts/system.mjs`）用 Claude Code 的内置工具名（WebSearch、WebFetch、Agent、Grep 等）和 Herald 工具的短名（`bash`、`send_message`、`recall` 等）。每个执行器的 `notes.mjs` 把它们对应到这个程序实际有的工具，再加上自己的风格说明。附注只写工具对照和本执行器特有的行为，不要写某个部署的名字。

| 执行器 | Herald 工具 | 规则里的 WebSearch / WebFetch | 其他 |
|---|---|---|---|
| `claude-code` | 全名 `mcp__herald__<短名>`，前缀只有一个（不是 `mcp__herald__mcp__herald__bash`，也不是光写短名） | 原生 WebSearch / WebFetch | 原生 Agent |
| `codex` | MCP 服务 `herald` 里的工具 | `web_search` / 容器里的 `curl` | 改文件用 `apply_patch`；另有风格一节 |
| `antigravity` | MCP 服务 `herald` 里的工具 | 自带的搜索和网页读取 / `curl` | Agent → 自带子代理 |

容器 shell 里还能用 `echo '{…}' | herald-tool <名字>` 调同一批工具（`image/herald-tool.mjs`）。

## 现有执行器

| id | 运行方式 | 模型接入 |
|---|---|---|
| `claude-code` | 主机驱动，容器作 shell | 本人的订阅登录；会话加密保存、可分叉；闲时压缩 |
| `codex` | 容器运行器 | OpenAI Responses 兼容接口，经 `/v1/responses` 中转 |
| `antigravity` | 容器运行器 | Gemini API 密钥，经 `/gemini/` 中转；服务器上要装 `agy` |

## 看板

- `connection` 表单在「系统 → 执行器」，保存接口是 `PUT /api/harnesses/:id/connection`：密钥字段留空表示保留原值，缺 `required` 字段返回 400，`number` 字段必须是数字；保存后调用 `clearHarnessDown(id)`。
- 读取时密钥字段只返回 `saved: true/false`。

## 骨架：一个最小的容器执行器

`harnesses/mini/harness.json`：

```json
{"name": "mini", "version": "0.1.0", "description": "Minimal harness: a container runner calling an OpenAI-compatible Chat Completions endpoint through a broker relay.", "herald": ">=0.1 <1", "license": "AGPL-3.0-only"}
```

`harnesses/mini/notes.mjs`：

```js
export const notes = (task = {}, {AGENT} = {}) => `Harness notes (mini)
- This harness has no tools of its own; answer in one message. ${AGENT || 'The agent'}'s tools are not available here.`;
```

`harnesses/mini/harness.ts`：

```ts
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {clearHarnessDown, credential, db, defineHarness, event, keyRefused, monthKey, now} from '../../core/sdk.ts';

const KIND = 'mini';

export default defineHarness({
 id: 'mini',
 label: 'Mini',
 description: 'Minimal example harness (OpenAI-compatible Chat Completions).',
 connection: {kind: KIND, fields: [
  {key: 'endpoint', label: 'Endpoint', required: true, placeholder: 'https://api.example.com/v1'},
  {key: 'apiKey', label: 'API key', secret: true, required: true},
  {key: 'model', label: 'Model', placeholder: 'example-model'},
 ]},
 launch: {where: 'container', runner: 'run.mjs'},
 ready: () => credential('private', KIND)?.apiKey ? {ok: true} : {ok: false, reason: 'No Mini connection configured'},
 hasSession: home => existsSync(join(home, 'mini', 'history.json')),
 limitReset: err => /rate limit.*reset at (\S+)/i.exec(err)?.[1] || null,
 authFailed: err => /account suspended/i.test(err) ? 'account suspended' : null,
 relayed: true,
 relayRoutes: ['/mini/v1/chat/completions'],
 brokerRoutes(broker, {worker}) {
  broker.post('/mini/v1/chat/completions', async (req: any, reply) => {
   const w = worker(req);
   if (w.task.executor !== 'mini') return reply.code(403).send({error: 'this executor may not use this relay'});
   const c = credential('private', KIND);
   if (!c?.apiKey) return reply.code(409).send({error: 'Mini is not configured'});
   const id = randomUUID();
   db.prepare('INSERT INTO usage(id,task_id,space_id,provider,month,reserved,status,created) VALUES(?,?,?,?,?,?,?,?)')
    .run(id, w.task_id, w.space_id, KIND, monthKey(), 0, 'reserved', now());
   let r: Response;
   try {
    r = await fetch(String(c.endpoint).replace(/\/+$/, '') + '/chat/completions', {
     method: 'POST',
     headers: {'content-type': 'application/json', authorization: `Bearer ${c.apiKey}`},
     body: JSON.stringify({...(req.body || {}), model: c.model || req.body?.model, stream: false}),
     redirect: 'error',
     signal: AbortSignal.timeout(600000),
    });
   } catch {
    db.prepare("UPDATE usage SET reserved=0,status='outcome_unknown' WHERE id=?").run(id);
    return reply.code(502).send({error: 'model service unreachable'});
   }
   const text = await r.text();
   if (!r.ok) {
    db.prepare("UPDATE usage SET reserved=0,status='rejected' WHERE id=?").run(id);
    keyRefused('mini', r.status, text, w.space_id, w.task_id);
    event('error', `Mini model service answered ${r.status}`, w.space_id, w.task_id);
    return reply.code(r.status).header('content-type', 'application/json').send(text);
   }
   let u: any = null;
   try {
    u = JSON.parse(text).usage;
   } catch {}
   if (u) {
    db.prepare("UPDATE usage SET reserved=0,input_tokens=?,output_tokens=?,status='settled' WHERE id=?")
     .run(u.prompt_tokens || 0, u.completion_tokens || 0, id);
    clearHarnessDown('mini');
   } else {
    db.prepare("UPDATE usage SET reserved=0,status='usage_unknown' WHERE id=?").run(id);
   }
   return reply.header('content-type', 'application/json').send(text);
  });
 },
});
```

`harnesses/mini/run.mjs`：

```js
import {systemFor, sessionSystem} from '/opt/worker/prompts/index.mjs';
import {AGENT} from '/opt/worker/core/profile.mjs';
import {notes} from './notes.mjs';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';

let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const task = JSON.parse(raw);
const call = async (path, body) => {
 const r = await fetch(task.broker + path, {
  method: body ? 'POST' : 'GET',
  headers: {authorization: `Bearer ${task.token}`, ...(body ? {'content-type': 'application/json'} : {})},
  body: body ? JSON.stringify(body) : undefined,
 });
 const d = await r.json();
 if (!r.ok) throw new Error(d.error?.message || d.error || `broker ${r.status}`);
 return d;
};
writeFileSync('/tmp/herald-task.json', JSON.stringify({broker: task.broker, token: task.token}), {mode: 0o600});

const home = '/session/mini';
mkdirSync(home, {recursive: true});
const historyFile = `${home}/history.json`;
const resume = existsSync(historyFile);
const {system, update} = sessionSystem(`${systemFor(task)}\n\n${notes(task, {AGENT})}\n`, `${home}/system.json`, !resume);
const history = resume ? JSON.parse(readFileSync(historyFile, 'utf8')) : [];
const user = {role: 'user', content: update ? `${task.prompt}\n\n${update}` : task.prompt};

let stopping = false;
process.on('SIGTERM', () => { stopping = true; });
try {
 const d = await call('/mini/v1/chat/completions', {model: task.model, messages: [{role: 'system', content: system}, ...history, user]});
 const text = String(d.choices?.[0]?.message?.content || '').trim();
 if (stopping) process.exit(1);   // 控制服务在重启：不算失败
 if (!text) throw new Error('the model returned no text');
 await call('/checkpoint', {executor: 'mini', kind: 'assistant', text: text.slice(0, 24000)});
 writeFileSync(historyFile, JSON.stringify([...history, user, {role: 'assistant', content: text}].slice(-40)));
 await call('/result', {executor: 'mini', text, sessionId: null, usage: d.usage || {}});
} catch (e) {
 await call('/failure', {error: String(e.message).split(task.token).join('[redacted]').slice(0, 1500)}).catch(() => {});
 process.exitCode = 1;
}
```

这个骨架只演示契约：它没有工具循环，用不上 Herald 的 MCP 工具。真正的执行器会启动一个智能体程序（CLI 或 SDK），按第 3 步把 MCP 配置交给它，再把它的事件流写成 `/checkpoint`。完整写法见 `harnesses/codex/run.mjs`（容器）和 `harnesses/claude-code/driver.mjs`（主机）。

## 在哪里能测到什么

不装 Docker 能测：加载、`ready()`、看板表单、用手工令牌调中转路由（见 [development.md](development.md)）、`/result` 和 `/failure` 之后内核的处理。

需要任务容器：运行器本身（它引用 `/opt/worker/...`）、MCP 工具、命令执行。部署之后用 `herald ask --test --executor <id> "…"` 给某个执行器发测试请求（[cli.md](cli.md)）。

## 自查清单

- [ ] `harness.json` 正确；`id` 等于文件夹名；`harness.ts` 只引用 `core/sdk.ts`，主机驱动只引用 `core/sdk-base.ts`。
- [ ] 模型密钥只在 `connection`（`secret: true`）里，经 broker 中转使用；不进容器、不进运行器输入、不进日志。
- [ ] 中转记 `usage` 行且状态准确；被拒时调 `keyRefused`，成功时调 `clearHarnessDown`。
- [ ] `limitReset`、`authFailed`、`refused` 只匹配确定的错误文字。
- [ ] 运行器写 `/tmp/herald-task.json`，用 `sessionSystem` 保持系统提示词，记 `/checkpoint`，收到 SIGTERM 不报失败，翻译了 `task.mcpServers`。
- [ ] 错误信息里没有令牌；`scripts/check` 输出 `check: OK`。
