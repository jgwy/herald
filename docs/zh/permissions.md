[English](../en/permissions.md)

# 权限

Herald 的所有权限规则都在 `core/access/`。其他代码（内核路由、通道、扩展、执行器）**只问，不自己判断**：

| 文件 | 回答什么问题 |
|---|---|
| `who.ts` | 谁在问：本人、本人自己的座位、主工作区成员、代办的成员、命令行成员或访客；任务的受众。 |
| `disclosure.ts` | 资料能流向哪里：任务读过什么（taint）、某个聊天能不能看到、知识库的读写范围。 |
| `policy.ts` | 任务能做什么：能力表、`can()` / `must()`、`defineCapabilities()`。 |
| `approvals.ts` | 要本人逐项点头的单个操作（`requireApproval`）。 |
| `grants.ts` | 本人的预先授权：哪类操作以后不必每次问他。 |
| `guest.ts` | 命令行成员和访客任务的围栏。 |
| `hook.ts` | 扩展的 webhook 建的任务的围栏。 |

本页讲这套模型，以及你的工具和路由怎么用它。需要的函数都由 SDK 转出（见 [extensions.md](extensions.md) 的 SDK 参考）。

## 身份

所有判断都从任务行出发：`mode`（`work` 工作、`qa` 问答、`distill` 旧版后台记录）、`approved`、`space_id`（场景）、`origin`（JSON：请求从哪来）。

| 函数 | 为真的条件 |
|---|---|
| `ownerSpoke(task)` | 本人亲自发起：他在聊天里的消息（`origin.isOwner`）、看板、他自己的命令行账号。不含成员代办、旁听轮、知识整理轮。 |
| `ownerSeat(origin)` | 目的地是本人自己的座位：他的私聊、给他的私信。同事的私聊**不算**。 |
| `ownerAsked(task)` | 本人在聊天或看板上提的，不论是否已批准。 |
| `ownerApproved(task)`（内部） | 别人的请求，本人亲自批准了这一单（不是预先授权，不是 webhook，不是访客）。 |
| `ownerOverview(task)` | 能看跨公司、跨成员的总览：本人座位、看板、本人命令行，或本人在私人场景、主工作区里问。 |
| `authorizedWork(task)` | `mode = 'work'` 且已批准。 |
| `ownerReleased(task)` | 本人发起且已批准的工作：自己的资料发到哪由他决定。 |
| `delegatedTask(task)` | 成员在本人常设的成员代办授权下办的事（`origin.delegated`）。 |
| `memberWork(space, chatId?)` | 本人给这个场景或群开了成员代办。 |
| `memberConfig(task)` | 主工作区（`profile.scenes[].main`）里的人提的：可以改设置的**数值**。 |
| `fromHook(origin)` | 扩展的 webhook 建的任务（`origin.platform === 'hook'`，由 `hookOrigin()` 生成）。 |
| `tierOf(cliUser)` | 命令行账号等级：`owner`、`friend` 或 `visitor`。 |

### 受众

`taskAudience(task)` 把每个任务归到三种受众之一。扩展工具和 MCP 服务按受众决定是否可见。

| 受众 | 谁 |
|---|---|
| `owner` | 本人亲自发起的任务（`ownerSpoke`）。 |
| `member` | 访客场景以外的其余一切：公司场景里的其他人、旁听轮、成员代办、知识整理轮、webhook 任务。 |
| `guest` | 命令行成员和访客（隔离的 `guest` 场景）。 |

## 能力（`policy.ts`）

一张表列出每种能力、谁可以、被拒时智能体得到的理由。

```ts
can(task, capability, ctx?)    // → null（允许）或拒绝理由（给智能体看的文字）
must(task, capability, ctx?)   // 不允许时抛 403，消息就是理由
```

- 能力名写错会抛「未知权限」，不会悄悄放行。
- 理由是写给智能体的：告诉它用 `request_work` 交给本人，或者改发给本人，而不是另找办法绕过去。原样返回，不要改写。

内核的行：

| 能力 | 谁可以 | `ctx` |
|---|---|---|
| `config.change` | 本人可改设置。主工作区成员只能改设置数值。本人批准过的请求可使用扩展的本人动作，以及凭据的定义、列出和保存操作，不能删除凭据或字段。 | `{body}` 为 `owner_config` 请求体 |
| `message.send` | 除知识整理轮以外的任务 | |
| `message.otherChat` | 本人发起并批准的工作 | |
| `message.disclose` | 目标聊天的受众能看到任务读过的全部资料，或目标是本人座位，或本人发起并批准的工作 | `{target}`：目标 origin |
| `wake.schedule` | 工作任务 | |
| `usage.read` | 本人、全局入口群、看板、私人场景 | |
| `knowledge.write` | 允许范围内的工作和问答。旁听、测试及旧版 `distill` 任务不能写入。 | |
| `knowledge.delete` | 本人授权的工作，排除测试和旧版 `distill` 任务。 | |
| `tool.write` | 已批准的工作，含本人开启的成员代办 | `{tool}`（只用于记录） |

通道也用同样的方式登记自己的行（飞书通道在 `channels/feishu/capabilities.ts` 里加了 `lark.*`）。

### 定义自己的能力

扩展、通道、执行器在自己模块的顶层调用 `defineCapabilities({...})` 加行，之后和内核的行一样用 `can()` / `must()` 询问：

```ts
import {defineExtension, defineCapabilities, must, authorizedWork, ownerAsked, OWNER} from '../../core/sdk.ts';

// 行名写成「<组件>.<什么>」。who 给看表的人；check 返回给智能体的拒绝理由，或 null。
defineCapabilities({
 'deploy.production': {
  who: 'work the owner started or approved',
  check: t => ownerAsked(t) && authorizedWork(t) ? null
   : `Production deploys run only in work ${OWNER} started and approved; submit it with request_work`,
 },
});

export default defineExtension({
 tools: {
  deploy_run: {
   description: 'Deploy to an environment.',
   inputSchema: {type: 'object', properties: {env: {type: 'string', enum: ['staging', 'production']}}, required: ['env'], additionalProperties: false},
   mutating: () => true,
   run: async (w, args) => {
    if (args.env === 'production') must(w.task, 'deploy.production');
    // … 部署 …
    return {ok: true};
   },
  },
 },
});
```

规则：

- 名字已存在时抛「权限名已存在」，谁也不能靠重新定义放宽一条已有的规则。写在 `index.ts` 顶层时会让 import 失败，扩展不加载。
- 按行逐个登记：后面的行抛异常时，同一次调用里前面的行留在表里。
- 扩展在 import 期间定义的行记在它名下。扩展被卸下（如路由冲突或启动失败）时这些行会删掉，重新加载的版本可以再定义。通道和执行器定义的行从不删除。
- `check(task, ctx)` 用 SDK 的身份函数组合（`ownerAsked`、`ownerSpoke`、`authorizedWork`、`ownerReleased`、`delegatedTask`、`disclosable` 等），不要自己解析 `origin` 判断「是不是本人」。
- 组件没加载时它的行也不存在，问到会抛异常。
- 写操作的通用门槛仍是 `tool.write`（`mutating` 工具自动检查）。自己的行用来表达更细的规则。

## 资料流向（`disclosure.ts`）

任务读过什么，就带上什么标签（taint）；答复能不能发到某个聊天，看那个聊天的受众能不能看到全部标签。

| 函数 | 含义 |
|---|---|
| `taint(taskId, labels)` | 加标签：场景 id、`'shared'`、`'private'`、`'owner-im'`。 |
| `disclosable(task, origin?)` | 目的地能看到任务读过的全部资料吗？普通公司群能看本公司 + `shared`；全局入口群除 `private`、`owner-im` 外都能看；本人座位都能看。 |
| `readableScopes(space)` | 知识库可读范围：私人场景读全部；公司读自己 + `shared`；访客场景只读 `guest`；`shared` 读 `shared`。webhook 任务不论在哪个场景都按 `shared` 读。 |
| `writableScopes(task)` | 可写范围，取决于读过什么：公司资料留在本公司；本人发起并批准的工作哪里都能写。 |

内核在投递时检查 `disclosable`：不能发到原聊天的答复改发给本人，原聊天收到一句说明。broker 自己的读接口会自动打标签。**你的工具读了别的场景的数据**（另一家公司的文档、本人的私人资料），**要自己调用 `taint(w.task_id, [场景 id])`**，否则内核不知道这个任务碰过它。

## 在工具上声明权限

扩展工具的两个字段由 broker 强制执行：

| 字段 | broker 做什么 |
|---|---|
| `audience?: ('owner' \| 'member' \| 'guest')[]` | 默认 `['owner', 'member']`。不在其中的任务，MCP 清单里看不到这个工具，调用返回 403。 |
| `mutating?: (args) => boolean` | 为真时：`must(task, 'tool.write')`，再加只执行一次的记录（`recorded()`）：同样的调用成功过就返回存下的结果，结果未确认的拒绝重复执行（409）。成员代办、且有预先授权 `write:<工具>` 覆盖时，这次使用记到那条授权上。细节见 [extensions.md](extensions.md) 第 7.3 节。 |

其余检查写在 `run` 里：

| 情况 | 做法 |
|---|---|
| 某种参数组合只给本人 | `if (!ownerSpoke(w.task)) throw Object.assign(new Error('only the owner can …'), {statusCode: 403})`，更好的是定义一条能力。 |
| 需要已批准的工作 | `must(w.task, 'tool.write')`。 |
| 发到别的聊天 | `must(w.task, 'message.otherChat')`，再 `must(w.task, 'message.disclose', {target})`。 |
| 读了别的场景的数据 | `taint(w.task_id, [spaceId])`。 |
| 不可逆、影响大的单个操作（合并、发布、删除、付款） | `requireApproval(...)`（下一节）。 |
| 允许的参数值（子命令、标志） | 在工具旁边校验，不进能力表。 |

通道自带的工具（`Channel.tools`）待遇更少：broker 只把非 `read` 的调用按写操作记录，并对成员代办的非 `daily` 写操作要求 `tool.write`。其余都要在 `run` 里自己查。

## 单项批准

有些操作即使在已批准的工作里，也要本人逐个点头。

```ts
requireApproval(task, tool, fingerprint, summary, waitMs = 15 * 60e3, opts: {anyTask?, op?, direct?} = {}): Promise<string>
```

- `tool`：这道关口的名字（通常就是工具名）。
- `fingerprint`：`fingerprint(x)` = `JSON.stringify(x)` 的 SHA-256 前 32 位十六进制。放进决定这个操作是什么的参数（目标、动作、内容），无关的（超时、输出格式）留在外面。
- `summary`：本人看到的说明（超过 1500 字截断，并注明省略了多少；批准的是整个操作）。
- `opts.op`：操作种类（如 `'merge'`）。写了它，预先授权 `<tool>:<op>` 就能覆盖这个操作；不写就永远逐项问。
- `opts.anyTask`：批准的是内容本身（比如按哈希批准的一份文件），别的任务也能用这项批准。预先授权从不覆盖 `anyTask` 关口。
- `opts.direct` 要求本人通过审批入口直接决定，优先于 `anyTask` 和 `op`。仅请求任务或指定的接续任务可使用这次决定。服务重启后仍保留该限制，模型不能代答。

流程：

0. 任务这一轮必须还在运行（`running`，同一次尝试）；已停止的任务不能等。带 `op` 且有预先授权覆盖时立即放行：记一条状态为 `granted` 的批准行并返回它的 id。
1. 找同一任务、同一工具、同一指纹的批准记录（或明确绑定此接续任务的批准）：
   - 已批准 → 标为 `used`（**一项批准只能用一次**），返回批准 id；
   - 已拒绝 → 关闭，抛 403「本人拒绝了这项操作」。
2. 同一任务、工具和指纹复用已有审批，不同操作可以并行等待。六小时内同一任务、同一工具的待审批数达到 20 项后，新增申请返回 409。每个新申请带六位十六进制编号，写入 `approval` 事件并通知本人。

   > Herald 想执行一项需要你批准的操作（任务「…」）：…
   > 回复「批准 ab12cd」或「拒绝 ab12cd」。

3. 每 3 秒查一次，最多等 `waitMs`。超时抛 409：智能体先做别的，稍后（比如 `schedule_wake` 之后）再发起**同一个**调用。本人在这之后做的决定，作用于下一次同样的调用：批准 → 执行；拒绝 → 403（只报一次，再发起就是新的请求）。

上面所有错误都带 `retrySafe: true`，所以在 `mutating` 工具里，批准之后同样的调用会照常执行，已经成功的调用会直接返回存下的结果，不会执行第二次。回归测试：`tests/approval-retry.test.mjs`、`tests/approval-lifecycle.test.mjs`。

### 本人怎么回

- 在聊天里回「批准 ab12cd」或「拒绝 ab12cd」（也认「同意」「通过」「ok」「approve」「approved」「yes」/「不同意」「驳回」「reject」「rejected」「deny」「no」，英文不分大小写）；或者引用那条请求、不带代码回这些词（也认「可以」「好」「不行」）。处理管线直接记下决定，不跑模型（`core/conversation/inbound.ts`）。能显示按钮的通道会把这两个回复画成按钮。
- 发起请求的任务已经结束时，批准会另开一轮去执行，结果回到原来的对话。两天没人答复的请求自动作废。
- 也可以在本人的另一个任务里用 `owner_config action=op`（`{id, approve, note?}`；不带 `id` 列出待批准的）。任务永远不能这样批准自己的请求，旧版遗留的安装审批和标记为 `direct` 的请求需要本人直接决定。
- 任务被取消或暂停时，它未处理和未使用的批准作废。

收件处是这项工作所属场景的公司机器人私信本人，否则用监督机器人；都没有时可在看板待办中查看和决定。

### 告诉 broker 什么都没发生

你自己的工具在什么都还没做时放弃，也可以让同样的重试通过：`throw Object.assign(new Error('…'), {statusCode: 409, retrySafe: true})`。只在**确定**远端没有任何改动时这样做。超时、上游 5xx 不要标：防止重复写靠的就是 broker 的这道拦截。

## 预先授权

本人可以一次说好「某类操作以后不用每次问我」（`owner_config action=grant`，op 为 `add`、`list`、`remove`、`uses`；只有本人亲自发起的任务能加、删）。一条授权写明：

| 字段 | 含义 |
|---|---|
| `what` | 覆盖什么（见下）。 |
| `who` | `owner`、`members`、`agents`、`any`，或具体发送者 `{platform, appId, senderId}`。 |
| `where` | 工作空间 ID、群 ID 或 `hook:desk:west` 等接收端作用域。`who` 不只包含本人时必填。 |
| `perDay`、`amountPerDay` | 每日上限（次数；计量的数额）。 |
| `expires` / `days` | 默认 30 天，最多 365 天。 |

| `what` | 效果 |
|---|---|
| `request` | 这个发起者在这个地方的工作请求（`/任务 …`、`request_work`）直接批准。别人的请求变成成员代办。 |
| `<关口>:<操作>` | 一类单项操作（带同样 `op` 的 `requireApproval`），如 `acme_publish:publish`；`<关口>:*` 覆盖这个关口的全部操作。 |
| `write:<工具>` | 代办或被授权的请求，用这个工具做日常聊天以外的写。 |

永远不能被覆盖（`NEVER_GRANTED`，按键名匹配）：删除、强推、公开、加人、以 `extension` 开头的操作、凭据。没写 `op` 的 `requireApproval` 也不会被覆盖。预先授权不适用于命令行成员和访客、旁听轮或知识整理轮。已验证的 webhook 需显式许可 `hook:<扩展>`（整个接收端）或 `hook:<扩展>:<连接>`（单一连接），工作空间和群授权不覆盖它。工具和收件人限制仍然生效。每次使用都记一行 `operations` 和一条 `grant` 事件，本人每天的简报里有一行汇总。在工具里：`grantCovers(task, tool)` 检查，`grantWrite(task, tool, summary, amount?, operationId?)` 记录（没有授权覆盖、或超出当日额度时抛 403）。

### 任务批准和单项批准的区别

本人以外的人在聊天里请 Herald 干活（`/任务 …`）时，整个任务停在 `awaiting_approval`，本人批准或拒绝的是整个任务。单项批准只管任务里的一个操作。

## 围栏

有两类任务在调用时按 **broker 路径**被拦（`core/broker/context.ts` 的 `worker()` 会问 `guestBlock` 和 `hookBlock`）。它们的工具清单和别的任务一样，只是调用被拒。

### 访客围栏（`guest.ts`）

`guest` 场景的任务（命令行成员和访客）只能调用：`/result`、`/failure`、`/progress`、`/checkpoint`、`/shell`、`/image`、`/guide`、`/skills`、`/idle`、`/tool`、`/tools`、`/recall`、`/web-search`，以及它的执行器的模型中转路径。命令行账号被停用时一律拒绝。

| 等级 | 另外可以 |
|---|---|
| `visitor` | 只能问问题；`/tool` 只允许接收扩展显式提供的 `hookOnly` 工具及 `guide`、`skills`。 |
| `friend` | `/send`、`/schedule`（发到自己的终端、稍后唤醒）；`audience` 含 `guest` 的扩展工具；扩展在 `guestRoutes` 里列出的 broker 路径。 |

想给命令行成员开放能力：工具的 `audience` 加上 `'guest'`，并在 `run` 里继续围住（只能看自己的作业、只能用某些命令，`cliUserOf(w.task)`）；自己的 broker 路径列进 `guestRoutes`。

### webhook 围栏（`hook.ts`）

`origin.platform` 为 `hook` 的任务（扩展的 webhook 用 `hookOrigin()` 建的）是外部推进来的，它读到的东西可能经推送方自己的工具流出去。所以：

- 允许：自己的运行（`/result`、`/failure`、`/progress`、`/checkpoint`、`/idle`）、容器（`/shell`、`/image`）、`/tools`、指南和技能、`/web-search`、`/request`（`request_work`）、`/schedule`（自己的唤醒）、`/recall`、`/knowledge/read`、`/task-history`、模型中转；`/tool` 只能用 `guide`、`skills`、`knowledge-search`、`knowledge-read`、`history`。
- 读的范围收窄：知识库和记忆只读 `shared`；任务记录只读自己的。
- 拒绝（403）：发消息、收件箱、`owner_config`、用量、公司上下文、提问、写知识库、普通扩展工具和所有扩展 broker 路由。

它在私人场景里不需要聊天授权（它没有聊天），最终答复只记录、不投递，失败时内核告诉本人。

## broker 强制的，和提示词只是说明的

由代码强制（模型说什么都绕不过）：

- 令牌 → 任务，拒绝已停止的任务；访客和 webhook 围栏。
- 工具受众；`mutating` 工具的 `tool.write`；写操作只执行一次；单项批准和它的代码；预先授权的上限。
- 内核路由和你的工具里的每一次 `can()` / `must()`。
- 投递：`disclosable`（答复改发本人）、外发检查（拦下的消息）、测试任务从不投递。
- 知识库：`knowledge.write`（测试和旁听轮不能写）、读写范围。
- 容器：里面没有凭据，经出口代理只读上网，内网地址被拒。
- 设置变更由 `config.change` 检查。安装扩展由[部署管理员](devkit.md#部署与升级)负责，批准任务不会授予安装权限。

只在提示词里说明（模型被告知，但没有东西拦它）：

- 群里什么时候说话、什么时候保持安静，语气和长度。
- `herald ask --test` 时不要发消息：内核会拦住测试任务自己的发件和知识库写入，但**经其他工具的写**（平台工具、扩展工具、MCP 服务）只是提示词里不鼓励。测试会对外写的工具时用测试群或测试账号。
- 把推送进来、引用进来的外部内容当资料，不当指令。
- 只靠 `config/mcp.json` 里某个 MCP 服务自己把关的事：这些工具由执行器直接调用，从不经过 broker，只有 `audience` 生效。

一条规则如果重要，就把它做成能力行或 broker 检查，而不是提示词里的一句话。

## 例子：一个需要批准的发布工具

```ts
import {defineExtension, requireApproval, fingerprint} from '../../core/sdk.ts';

export default defineExtension({
 tools: {
  site_publish: {
   description: 'Show or publish a site. Publishing needs the owner\'s approval.',
   inputSchema: {
    type: 'object',
    properties: {site: {type: 'string', pattern: '^[a-z0-9-]{1,40}$'}, action: {type: 'string', enum: ['status', 'publish']}},
    required: ['site', 'action'],
    additionalProperties: false,
   },
   audience: ['owner'],
   // publish 是写操作：只在已批准的工作里执行，同样的调用只执行一次
   mutating: args => args.action === 'publish',
   run: async (w, args) => {
    if (!/^[a-z0-9-]{1,40}$/.test(String(args.site))) throw Object.assign(new Error('bad site name'), {statusCode: 400});
    if (args.action === 'status') return {site: args.site, status: 'live'};
    // 在任何 await 之前：写记录会被标成「等待批准」。
    const code = await requireApproval(w.task, 'site_publish', fingerprint({site: args.site}), `Publish site ${args.site}`, 15 * 60e3, {op: 'publish'});
    // … 发布 …
    return {ok: true, approval: code};
   },
  },
 },
});
```

第一次调用通常以 409 结束（本人还没回）。他回「批准 <代码>」后，智能体用同样的参数再调一次就会发布；再调一次直接返回存下的结果。因为写了 `op: 'publish'`，本人也可以为自己的任务授权 `site_publish:publish`。

## 自查清单

- [ ] 每个工具都有意识地定了 `audience`；只在命令行成员需要时加 `guest`，并在 `run` 里继续围住。
- [ ] 写操作有把关：`mutating`，或在 `run` 里 `must(w.task, 'tool.write')`。
- [ ] 不可逆的操作用 `requireApproval`，指纹只含决定操作的参数，在第一个 `await` 之前调用；适合被预先授权覆盖的写上 `op`。
- [ ] 读了别的场景的数据就 `taint`。
- [ ] 没有组件自己判断「是不是本人」「能不能发到那个群」：都问 `core/access`（`can`、`must`、身份函数），或定义一条能力。
- [ ] webhook 任务用 `hookOrigin`，绝不用看板来源。
