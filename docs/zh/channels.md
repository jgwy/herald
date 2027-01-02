[English](../en/channels.md)

# 接入聊天平台（Channel）

通道把一个聊天平台接进 Herald：收到的消息交给内核，内核要发出的消息再经它发回平台。飞书/Lark、QQ、微信都是通道，内核不点名任何一个。名词（场景、origin、发件箱、监督机器人）见 [concepts.md](concepts.md)；接口是 `core/channel.ts` 里的 `interface Channel`。

`herald` 命令行（`channels/cli/`）是另一种入口：有自己的服务端路由和客户端，不实现本页的契约（它没有 `channel.ts`，通道加载器不会加载它）。

写通道之前先想清楚是不是真的需要：外部服务推事件进来、或者让智能体调用它，那是扩展（[integrations.md](integrations.md)）。通道是给「人在上面和智能体聊天」的平台用的。

## 一眼看懂

```
平台 ──推送 / 长连接 / 轮询──▶ start() 里你的监听
     ──ctx.receive(消息, 附加信息)──▶ 内核处理管线（core/conversation/inbound.ts）
                                        去重、记录、是否在叫 Herald、批准、寒暄、建任务……
平台 ◀── deliver(config, origin, outbox, files, roots) ◀── 发件箱（core/conversation/connectors.ts）
```

| 你负责 | 内核负责 |
|---|---|
| 连上平台、收消息、转成 `Inbound` | 去重、记录、判断是否在叫 Herald、权限、建任务、选执行器 |
| 发出一条发件箱消息，返回平台消息 id | 外发检查、资料流向检查、排队、重试、重启后的状态 |
| 声明平台能力（表情、正在输入、话题、私信本人） | 按能力决定怎么回执、怎么回复 |
| 校验连接配置、提供连接卡片 | 加密保存凭据、不回显密钥、启停连接 |

## 目录结构

```
channels/<id>/
  channel.json      清单（必需）
  channel.ts        export default defineChannel({...})（必需）
  web/index.tsx     看板上的连接卡片（实际上必需：没有它卡片没有正文）
  routes.ts         看板路由：扫码登录、绑定本人等（可选）
  attachments.ts    附件下载，供 preload 使用（可选）
  notes.mjs         加在每条消息提示词里的平台规则（可选，约定俗成）
  <协议>.ts          连接和发送的实现，名字随意
```

- **`<id>` = 文件夹名 = `channel.ts` 里的 `id` = `origin.platform` = 凭据 kind = 连接卡片 id。** 用小写字母、数字、连字符。
- `channel.json`：

  ```json
  {"name": "webchat", "version": "0.1.0", "description": "Generic HTTP chat channel", "herald": ">=0.1 <1", "license": "AGPL-3.0-only"}
  ```

  `name` 必须等于文件夹名，`version` 必须以 `x.y.z` 开头，否则报错并跳过（`core/channel.ts` 的 `loadChannels`）。`herald` 范围和扩展一样检查（[extensions.md](extensions.md)）。
- 内核加载 `channels/` 下**每个**有 `channel.ts` 的文件夹：没有 profile 开关，也不跳过 `.`、`_` 开头的文件夹。要停用一个通道，在看板上停用或删除它的连接。
- 通道比扩展和执行器先加载：通道 id 是保留的连接名，别人的卡片不能重名。

### 只经 SDK 引用内核

```ts
import {defineChannel, credential, event, now, readFileIn, record, registerChat, refused} from '../../core/sdk.ts';
import type {Inbound, Received, RichMessage, ChannelContext} from '../../core/sdk.ts';
```

`scripts/check` 会报出 `channels/<id>/` 下（`channels/cli` 除外）任何不经 `core/sdk.ts`（自己进程里用 `core/sdk-base.ts`）去引用 `core/`、`prompts/`、`core/mcp/` 或别的组件的 `.ts`、`.mjs`，以及引用 `web/sdk.ts` 以外模块的看板部件。缺什么就提议加进 SDK。

## `Channel` 接口

### 必需字段

| 字段 | 类型 | 含义 |
|---|---|---|
| `id` | `string` | 见上。 |
| `label` | `string` | 看板和事件里的名字。 |
| `appName` | `string` | 提示词里对平台的叫法：「`<appName>`私聊」「`<appName>`群」。 |
| `scenes` | `{primary?: boolean, alsoOn?: string[]}` | `primary: true`：公司场景可以把这个平台作为自己的平台。`alsoOn: ['<其他通道 id>']`：作为那些平台场景的另一个入口（任务用那家公司的工具和资料）。 |
| `start(space, config, ctx)` | `=> {stop?} \| void \| Promise<…>` | 连上一个场景的机器人。 |
| `deliver(config, origin, outbox, files, roots)` | `=> Promise<string \| null>` | 发一条发件箱消息，返回平台消息 id。 |
| `card(config, message?)` | `=> {configured, unconfigured?, problem?, idle?}` | 连接卡片的状态。 |
| `config` | `{secrets: string[], linked?: string[], save: 'bot' \| ((old, body) => any)}` | 连接怎么保存。 |

`description` 可选，显示在看板上。

### 可选能力

| 字段 | 签名 | 内核怎么用 |
|---|---|---|
| `react` | `(config, messageId, emoji?) => Promise<boolean>` | 用表情作为接单回执；寒暄（「好的」「谢谢」）只回表情，不跑模型。 |
| `unreact` | `(config, messageId, emoji?) => Promise<boolean>` | 按回执撤销机器人自己的表情。 |
| `greet` | `(text, isOwner) => string \| null` | 没有表情的平台：寒暄的固定回复（不跑模型），返回 `null` 保持安静。有 `react` 时不调用。 |
| `admit` | `(config, senderId, message) => boolean` | 只有它放行的人能让 Herald 干活（本人总是放行）；其他人的消息只记录不回复。 |
| `typing` | `(config, origin) => void` | 建任务后显示「正在输入」。 |
| `idempotentDelivery` | `boolean` | 同一条发件箱消息发两次也不会在平台上出现两次（比如每段带 uuid）。声明后，没有明确答复的发送会重试。 |
| `threads` | `boolean` | 群里的回复挂在提问消息或它的话题下；否则在群里另发一条。 |
| `ownerDM` | `boolean` | 能按本人在平台上的 id 直接私信他（公司机器人用它给本人发通知）。 |
| `globalGroups` | `boolean` | 平台上有本人的全局入口群（监督机器人）。 |
| `poll` | `({receive}) => Promise<void>` | 定期补读平台不推送的消息：启动后 15 秒第一次，之后每 `pollSeconds` 秒（协作设置）一次。`receive(space, config, m, x)` 要显式给出场景和配置。 |
| `notes` | `(origin, {lender, fullMessages}) => string[]` | 加在消息提示词「来源」一行之后的平台规则（例如「只能发纯文本」）。 |
| `preload` | `(task, origin, home) => Promise<string[]>` | 任务开始前把请求里的文件下载到会话的 `/session/downloads`，返回其中图片的路径。 |
| `configView` | `(space, config, refresh) => Promise<Record<string, any>>` | `GET /api/config/:space/:kind` 的附加字段（例如权限自检）。 |
| `routes` | `(app: FastifyInstance) => void` | 看板路由（`127.0.0.1:18760`，要登录，写请求要同源 `Origin`），和扩展路由一样隔离。 |
| `tools` | `Record<name, {run(w, body), risk?(w, body), daily?}>` | 平台自带的智能体工具。见「平台工具」；多数情况下写成扩展工具更好。 |

通道自己的权限规则不是字段：在通道模块里调用 `defineCapabilities({...})`，在它的工具里用 `must()` 询问（[permissions.md](permissions.md)）。

## 生命周期

1. **加载**（`core/main.ts`）：`loadChannels()`，然后是扩展、执行器。
2. **路由**：在内核的看板路由之后，`routes(app)` 挂在通道自己的作用域里。冲突或抛异常只让这个通道失败（它的路由返回 503）。
3. **启动连接**（`startConnectors`，在 broker 和任务恢复之后）：对每个 kind 等于某个通道 id 的已存凭据，调用 `restartConnectors(space, kind)`：
   - 没有凭据，或 `enabled` 不为真：不启动；
   - 否则 `await channel.start(space, config, ctx)`，记下返回的 `stop`；
   - `start` 抛异常：记日志和一条错误事件，卡片显示「连接启动失败」（需要处理），`/health` 的 `degraded` 出现 `connections`，接着启动下一个连接。内核**不会**替你重试；之后某次 `start` 成功时这个标记清除。
4. **改配置**：看板保存或删除连接时，先调用旧连接的 `stop()`，再用新配置 `start()`。
5. **关闭**：进程直接退出，不会逐个调用 `stop`。不要靠它做持久化。

`ctx`（类型 `ChannelContext`）：

| 成员 | 含义 |
|---|---|
| `ctx.receive(m: Inbound, x: Received)` | 把收到的消息交给管线。返回时消息已记录、该建的任务已建好。 |
| `ctx.status(text)` | 连接状态：显示在卡片上，并记一条 `connection` 事件。不要放密钥。 |

`start` 可以同步或异步返回。平台连不上时**不要抛异常**：用 `ctx.status('连接失败：…')` 报告，自己退避重连。

### `Inbound`：一条收到的消息

| 字段 | 含义 |
|---|---|
| `messageId` | 平台消息 id。和 `config.appId` 一起作为去重键：同一条收两次只处理一次。 |
| `chatId` | 会话 id（私聊也要有稳定的 id）。 |
| `senderId`、`senderName` | 发送者。`senderId === config.ownerId` 就是本人。 |
| `senderType` | `'user'`；别的机器人或智能体用 `'app'`（受每小时呼叫上限约束，不会当作成员代办）。 |
| `text` | 纯文本。@ 写成 `@名字`，模型才看得出在叫谁。 |
| `mentions` | 被 @ 的 id。群消息里包含机器人自己的 id（`x.self`）才算在叫 Herald。 |
| `replyTo` | 被回复消息的平台 id。内核拿它和发件箱的 `platform_message_id` 对，识别对批准请求、提问的回复。 |
| `threadId` | 话题 id，没有为 `null`。 |
| `created` | ISO 时间。 |
| `isPrivate` | 私聊。 |
| `source` | `'event'`（推送）或 `'poll'`（补读）。 |
| `backfill` | 补读到的旧消息：只记录，从不回复。 |
| `system` | 平台系统通知（入群、改名）：永远不算在叫 Herald。 |

`Received`（`core/channel.ts`）：`self`（机器人自己的 id，必需）、`origin`（附在任务 origin 上的平台字段，比如附件、消息时间）、`hasFiles`（带文件的寒暄不算闲聊）、`recorded(row, fresh)`（消息入库后调用）。

「在叫 Herald」= 私聊，或 @ 了机器人，或回复了 Herald 的消息，或在 Herald 回答过的话题里（且没有 @ 别人）。没在叫、但提到了 Herald 或本人（`profile.owner.nickname`、别名）的群消息进入旁听。

## 处理管线（`core/conversation/inbound.ts` 的 `receive`）

所有通道共用这一条。`ctx.receive` 之后依次：

| # | 步骤 | 用到的通道能力 |
|---|---|---|
| 1 | 丢弃没有 `messageId` 或 `chatId` 的；记进 `chat_messages`（去重、是否在叫 Herald）；调用 `x.recorded` | `x.self` |
| 2 | 没在叫 Herald 的群消息先缓存，群里安静 90 秒（最多等 5 分钟）后合成一轮旁听 | |
| 3 | 重复、补读、没在叫的消息到此为止（提到 Herald 或本人的除外，它们成为旁听） | |
| 4 | 白名单：`admit` 不放行的非本人发送者只记录 | `admit` |
| 5 | 监督机器人与本人的私聊归到私人场景。个人模式的全局入口群也归到私人场景，团队模式的群聊保留原工作空间 | `globalGroups` |
| 6 | 组装任务 origin，并将允许归档的原文追加到 `spaces/<场景>/archive/<日期>.jsonl`。团队私聊跳过归档 | `x.origin` |
| 7 | 寒暄：回表情，否则固定回复或不回 | `react` / `greet` |
| 8 | 对 Herald 提问、工作批准请求的回复，交回发起它的任务 | `replyTo` |
| 9 | 本人对单项批准的回答（「批准 ab12cd」/「拒绝 ab12cd」，或引用请求只回是/否）、对扩展按钮消息的回答、在本会话里对等待中请求的「批准」：直接记录，不跑模型 | `replyTo`、`react` |
| 10 | 本人的聊天命令（`/状态`、`/新会话` 等） | |
| 11 | 其他智能体（`senderType: 'app'`）的每小时额度 | `react` |
| 12 | 建任务：本人 → 已批准的工作；开了成员代办 → 已批准的代办工作；别人的 `/任务 …` → 等本人批准的工作；其他 → 问答 | `react`、`typing` |
| 13 | 等批准的请求：有预先授权覆盖就立即开始，否则在原会话说明已记录，并请本人批准 | `ownerDM` 或监督机器人 |

任务的 origin（之后发件和所有权限判断都靠它）：

```
{platform, configSpace, appId, senderId, senderName, senderType, chatId, messageId, threadId,
 isPrivate, globalGroup, isOwner, selfId, ...x.origin}
```

## 发件：发件箱与 `deliver`

Herald 发出的每条消息（最终答复、`send_message`、通知、批准请求）都先进 `outbox` 表。`enqueue` 先跑扩展的 `outbound` 改写和外发检查：

| 状态 | 含义 |
|---|---|
| `pending` | 等待投递。 |
| `silent` | 答复带静默标记，不发。 |
| `held` | 外发检查拦下（内部细节、密钥、别家公司的名称），原文改发给本人。 |

`deliverOutbox()`（`core/conversation/connectors.ts`）每 3 秒以及每次入队时运行；带 `notBefore` 的到时间才发。每一行：

1. 上次重启时停在 `sending` 的，按「没有明确答复」处理（见下）。
2. 测试任务的消息、已取消任务的定时消息、连接被删、`appId` 变了、被停用、失去全局群权限的 → `blocked`。
3. 任务读过目的地受众不该看的资料 → 改发给本人，原会话收到一句说明。
4. `channel.deliver(config, origin, outbox, files, roots)`：
   - 返回 id → 存为 `platform_message_id`，状态 `sent`；
   - 抛出 `refused(message)` 造的错误（平台明确拒收：收件人不对、没权限、内容被拒）→ `failed`，不重试；
   - 抛出其他错误（没有明确答复）：声明了 `idempotentDelivery` 的，在首次发送后 50 分钟内于 30 秒、2 分钟、10 分钟后重试；否则 → `unknown`，从不重试（避免重复发送）。两种都记一条 `delivery` 事件；发给提问者的答复没送到时，本人会收到提醒。

`deliver` 的参数：

| 参数 | 含义 |
|---|---|
| `config` | 本场景的连接配置（已解密）。 |
| `origin` | 发往哪里：`chatId`；`messageId`（回复哪条；`null` 表示另发新消息）；`threadId` / `inThread`（话题）；`isPrivate`。 |
| `outbox` | 发件箱行：`body`（完整的纯文本）、`kind`（`result`、`notice`、`message`、`approval`、`opapproval`、`ask`，或扩展的按钮种类）、`ref`、`task_id`、`rich`（JSON 形式的 `RichMessage`，能画卡片的平台用）；`choicesOf(outbox)` 给出可以画成按钮的回复，`choiceState(outbox)` 说明背后的请求是否还在等。 |
| `files` | 附件 `{path, name}[]`。 |
| `roots` | 发件任务自己的目录。**附件只能用 `readFileIn(roots, path, maxBytes)` 读**：它拒绝越界路径和符号链接。 |

注意：

- **返回平台消息 id。** 本人引用 Herald 的消息回「批准」时，内核靠这个 id 找到请求。没有 id（`null`）时，只能用「批准 <代码>」。
- **私信本人**：没有监督机器人时，发给本人的消息 `origin = {chatId: null, openId: <ownerId>, ownerDM: true}`。平台能按 `openId` 私信就发；不能就抛 `refused(…)`，并且不要声明 `ownerDM`。
- 读不出的附件不要让整条消息失败：在正文后面列出没发出去的文件名。
- 平台的被动回复时间窗、消息长度上限，由通道自己处理。
- `RichMessage = {title, tone?: 'info' | 'decide' | 'done' | 'fail' | 'warn', lines?, fields?: {label, value}[], more?: {title, lines}, links?: {label, url}[], note?, headline?, buttons?, form?, timeline?}`。`body` 永远是完整文字；`rich` 只给人看。

## 在扩展中接收飞书文档评论和表单

在飞书开放平台为机器人启用长连接，保留消息事件 `im.message.receive_v1`。在事件订阅中添加 `drive.notice.comment_add_v1`，在回调订阅中添加 `card.action.trigger`，发布应用配置。为机器人开通读取评论和回复的权限，并确认机器人能访问目标文档。

以下是团队扩展 `review` 的服务端入口。将清单 `name` 设为 `review`，按 [扩展指南](extensions.md) 加载扩展。先将测试成员的飞书身份绑定到有该空间写权限的账号。该成员私聊机器人输入 `/review` 可以填写表单，也可以在文档划词评论中提及机器人。两种反馈都存入扩展自己的表。

```ts
import {channelMember, db, defineExtension, enqueue, requireSpaceAccess,
 type CardSubmission, type ChannelEvent} from '@herald/sdk';

function member(ev: ChannelEvent | CardSubmission) {
 const actor = channelMember(ev);
 if (!actor) return false;
 requireSpaceAccess({actor}, ev.configSpace, 'write');
 return true;
}

function save(ev: ChannelEvent | CardSubmission, key: string, text: string, quote = '') {
 db.prepare('INSERT OR IGNORE INTO review_inputs VALUES(?,?,?,?,?,?)')
  .run(ev.configSpace, ev.appId, key, ev.senderId, text, quote);
}

export default defineExtension({
 migrations: [{version: 1, up(conn) {
  conn.exec(`CREATE TABLE review_inputs(
   space TEXT, app TEXT, source TEXT, sender TEXT, body TEXT, quote TEXT,
   PRIMARY KEY(space, app, source))`);
 }}],
 inbound: {before(m, {origin}) {
  if (origin.platform !== 'feishu' || !m.isPrivate || m.text !== '/review') return;
  enqueue(origin, 'Review opened. You can also mention the bot in a document comment.', {
   kind: 'notice',
   rich: {
    title: 'Review',
    timeline: [{label: 'Opened', state: 'done'}, {label: 'Feedback', state: 'active'}],
    form: {extension: 'review', action: 'feedback', submit: 'Send',
     fields: [{name: 'note', label: 'Feedback', multiline: true, required: true}]},
   },
  });
  return {drop: true};
 }},
 channels: {feishu: {
  async onEvent(ev) {
   if (ev.type !== 'document.comment' || !ev.data.mentioned || !ev.read || !member(ev)) return;
   const {text, quote} = await ev.read();
   save(ev, 'comment:' + ev.eventId, text, quote);
  },
  onSubmit(ev) {
   if (ev.action === 'feedback' && member(ev)) save(ev, 'form:' + ev.outboxId, ev.values.note);
  },
 }},
});
```

- **身份与权限**　连接提供 `platform`、`configSpace`、`appId` 和发起人的 `senderId`（飞书 Open ID），另有可选的 `tenantId`、`unionId`。示例用 `channelMember` 找到已绑定账号，并在保存前检查空间写权限。评论和表单独立于聊天指令，审批仍由本人点击原卡片或回复文字完成。
- **文档评论**　`onEvent` 收到 `document.comment`，`data` 含 `fileToken`、`fileType`、`commentId`、可选的 `replyId` 和 `mentioned`。`read()` 按需以机器人身份读取这条评论或回复，`quote` 是划词原文。重连后可能再次收到同一事件，保存时可按 `eventId` 去重。
- **表单与时间轴**　`form.extension` 指向处理提交的扩展名，`action` 区分用途。每个字段使用唯一的 `name`，可设置 `placeholder`、`required` 和 `multiline`。`timeline` 各项支持 `label`、`time`、`detail` 和 `state`（`done`、`active`、`pending`、`failed`）。用 `redrawSent(outboxId, rich, body)` 更新进度。群聊、附件消息或卡片被平台拒绝时，读者会看到纯文本 `body`。
- **重试**　每张卡片接受一次提交。飞书通道先加密保存输入，随后调用对应扩展的 `onSubmit`。临时失败按指数退避，首次等待 30 秒，最多尝试 8 次，1 小时后不再重放。除 408、425、429 外的 HTTP 4xx 错误终止重试。处理完成或终止后清除输入。外部写入用 `outboxId` 作为幂等键。检查 `senderId`、会话和卡片版本后才会重放，变更接收人或表单时请新发卡片。
- **表情**　用 `await channel.unreact?.(config, messageId, emoji)` 撤销机器人自己的表情，省略 `emoji` 使用接单表情。飞书按应用、消息和原始表情记录回执，重连后仍能撤销。成功时可以接着调用 `channel.react` 添加完成表情。

开发新通道时，使用 `ctx.dispatchChannelEvent(event)` 分发事件，用 `ctx.submitCardForm(extension, submission)` 发送已校验的表单。连接自动补上平台、空间和应用标识。

### 声明卡片能力和处理表单

在扩展清单的 `requiresSdk` 中声明 `channel.rich` 和 `channel.form-options`。通过 `supportsCard(platform, ...features)` 检查通道声明，只有全部支持才返回 true。发送时使用由宿主提供的完整 origin。始终提供可独立阅读的正文，写清无法操作卡片时怎样继续。

```ts
import {enqueue, supportsCard, type RichMessage} from '@herald/sdk';

const options = [{label:'North', value:'n'}, {label:'South', value:'s'}];
const rich: RichMessage = {
 title:'Plan', subtitle:'This week',
 timeline:[{label:'Route', state:'active', badge:'Draft', items:['Lake', 'Hill']}],
 form:{extension:'review', action:'plan', fields:[
  {type:'select', name:'start', label:'Start', options, initial:'n', required:true},
  {type:'multiSelect', name:'stops', label:'Stops', options, initial:['s']},
  {type:'checkbox', name:'confirm', label:'I agree', required:true},
  {name:'notes', label:'Notes', initial:'Route 1', multiline:true},
 ]},
};

export function offer(origin: {platform:string; isPrivate:boolean}) {
 const enabled = origin.isPrivate && supportsCard(origin.platform, 'subtitle', 'timeline', 'select', 'multiSelect', 'checkbox', 'text');
 return enqueue(origin, 'Plan for this week. Reply with your route and stops.', {rich:enabled ? rich : undefined});
}
```

字段类型 | 初始值 | 在 `onSubmit(ev)` 中读取
--- | --- | ---
`text`（默认） | 字符串 | `ev.values.notes`
`select` | 一个选项值 | `ev.values.start`
`multiSelect` | 选项值数组 | `ev.selections?.stops`
`checkbox` | 布尔值 | `ev.checks?.confirm`

一张表单最多 32 个字段，每个选择字段最多 100 个选项。字段名与同一字段内的选项值分别唯一。校验会拒绝未知字段、重复选择、类型错误及未声明的选项值。未提交的可选字段返回空字符串、空数组或 false。必选勾选项必须明确为 true。渠道用 `parseCardValues(form, input)` 校验回调，将其返回的字段合入 `ctx.submitCardForm` 的第二个参数。返回 null 时拒绝提交。提交前仍需按当前账号检查业务权限。

通道在 `Channel.cards` 中列出可用的组件，包括表单字段类型、`subtitle`、`image`、`timeline`、`buttons`、`buttonLayout`。图片使用 `{key, alt, caption?}`，key 是已上传到目标平台的资源标识。按钮可用 `row` 或 `column` 排列。显式声明空数组时只投递正文。未声明的旧通道沿用自身渲染逻辑。缺少所需组件或表单定义无效时整张卡片降级为正文。更新卡片失败时 `redrawSent` 返回 false，保留原表单定义。

## 凭据与配置

一个场景的连接存为 `credential(<场景 id>, <通道 id>)`，用主密钥加密。

| `config` 字段 | 含义 |
|---|---|
| `secrets` | 只写不读的字段名：`GET /api/config/:space/:kind` 从不返回它们，只在 `saved` 里列出。 |
| `linked` | 删除连接时一并删除的其他凭据 kind（比如这个应用的用户授权）。 |
| `save: 'bot'` | 通用机器人表单：`appId`、`appSecret`、`ownerId`、`privateChatId`、`listenChats`、`supervisor`、`enabled`。空的 `appSecret` 保留原值；换 `appId` 必须同时给新 secret。用它时 `secrets: ['appSecret']`。 |
| `save: (old, body) => next` | 自己校验：返回要保存的配置；拒绝时抛带 4xx `statusCode` 的错误。字段为空时保留原密钥，要自己实现。 |

内核从每份配置读取这些字段（自定义 `save` 也要提供）：

| 字段 | 用途 |
|---|---|
| `enabled` | 为真才启动连接、才投递。 |
| `appId` | 机器人身份：消息去重、发件箱「机器人是否换了」。平台没有就填一个稳定的值。 |
| `ownerId` | 本人在平台上的 id：识别本人、私信本人。 |
| `privateChatId` | 本人与机器人的私聊（作为监督机器人时必需）。 |

## 看板部件

- `web/index.tsx` 默认导出 `{connectors: {<id>: Component}}`（和扩展一样的 `ExtensionWeb` 形状）。组件拿到 `{space}`，用 `api.config(space, id)`、`api.saveConfig(space, id, body)`、`api.revokeConfig(space, id)` 读写，外面套 `ConnectorCard`。只从 `web/sdk.ts` 引用。通道和执行器的看板部件在构建时（`pnpm build`）收集，`scripts/check` 做类型检查。
- `card(config, message)` 决定卡片状态：`configured: false` 显示 `unconfigured`；`problem` 非空显示「需要处理」；否则显示 `message || idle`。`message` 是最近一次 `ctx.status`。
- `scenes.primary`：看板「新建场景」对话框列出所有已加载的这类通道（`/api/state` 的 `platforms`，显示 `appName`，悬停显示 `description`）。接口是 `POST /api/spaces {"name", "platform": "<id>"}`。
- `scenes.alsoOn`：卡片也出现在那些平台的公司场景里。

## 平台工具

通道可以带智能体工具（调用以 `POST /tool {tool: <名字>, …}` 到达）。目前的限制：

- 它们**不在 MCP 工具清单里**，除非内核的 `prompts/tools.mjs` 收录了说明（要改内核）。容器 shell 里仍可 `echo '{…}' | herald-tool <名字>`。
- 内核只做两件事：`risk(w, body)` 返回的不是 `'read'` 时，按写操作记录（同一任务同样参数只执行一次）；成员代办调用非 `daily` 的写操作时要求 `tool.write`。其余都要在 `run` 里用 `must()` 自己查。

所以除非工具离不开通道的内部状态，写成扩展工具：自动进 MCP 清单，有 `audience` 和 `mutating`。

## `notes.mjs`

这是约定，不是内核钩子：`channel.ts` 从 `./notes.mjs` 引入 `notes`，设到通道的 `notes` 上。只写模型必须遵守的平台规则（回复时间窗、只能纯文本、大小限制、@ 怎么写）。可以从 SDK 引入 `AGENT`、`OWNER`；不要写死某个部署的名字。

```js
// channels/webchat/notes.mjs
export const notes = (origin, {lender, fullMessages}) => [
 'Web Chat: plain text only, no Markdown; messages over 4000 characters are cut.',
];
```

## 失败与边界

| 情况 | 内核行为 | 你该做的 |
|---|---|---|
| 连不上平台 | — | `ctx.status('连接失败：…')`，退避重连；不要从 `start` 抛出。 |
| `deliver` 抛 `refused(…)` | 该行 `failed`，不重试，记 `delivery` 事件 | 平台明确拒收时用。 |
| `deliver` 抛其他异常 | 声明了 `idempotentDelivery` 就重试，否则 `unknown`；记 `delivery` 事件 | 只在没发出或无法确认时抛；消息里不带密钥。 |
| `poll` 抛异常 | 记错误事件，下一轮继续 | 单个会话失败不要拖垮整轮。 |
| `ctx.receive` 抛异常 | 由你的调用方接住 | 包一层，给平台回一个错误状态码。 |
| `admit` 不放行的人 | 只记录，记一条 `collab` 事件 | — |
| 同一条消息推了两次 | 按 `appId` + `messageId` 去重 | 保证 `messageId` 稳定。 |

## 例子：通用 HTTP 聊天通道（webchat）

平台把每条消息 POST 到通道开的本机端口，Herald 的回复 POST 到平台的回调地址，双方用共享密钥鉴权。（通道自己开端口，是因为看板服务没有给通道的公共入站路径：那里 `/api/` 以外的写请求要同源 `Origin`。长连接、轮询、或者自己监听端口再由反向代理暴露，是现有的做法。）

`channels/webchat/channel.json`：

```json
{"name": "webchat", "version": "0.1.0", "description": "Generic HTTP chat channel: messages POSTed in, replies POSTed to a callback.", "herald": ">=0.1 <1", "license": "AGPL-3.0-only"}
```

`channels/webchat/channel.ts`：

```ts
import {createServer, type Server} from 'node:http';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {defineChannel, event, now, readFileIn, refused} from '../../core/sdk.ts';
import type {Inbound} from '../../core/sdk.ts';
import {notes} from './notes.mjs';

const MAX_BODY = 1024 * 1024;
const MAX_FILE = 10 * 1024 * 1024;

const configSchema = z.object({
 appId: z.string().trim().min(1).max(100).optional(),
 port: z.number().int().min(1024).max(65535).optional(),
 callbackUrl: z.string().url().optional(),
 secret: z.string().max(200).optional(),
 ownerId: z.string().trim().max(200).optional(),
 enabled: z.boolean().optional(),
}).strict();

const inboundSchema = z.object({
 messageId: z.string().min(1).max(200),
 chatId: z.string().min(1).max(200),
 senderId: z.string().min(1).max(200),
 senderName: z.string().max(100).default(''),
 text: z.string().max(20000),
 isPrivate: z.boolean().default(true),
 mentions: z.array(z.string()).max(50).default([]),
 replyTo: z.string().max(200).nullable().default(null),
});

export default defineChannel({
 id: 'webchat',
 label: 'Web Chat',
 appName: 'Web Chat',
 description: 'Generic HTTP chat channel (example).',
 scenes: {primary: true},
 notes,

 start(space, c, ctx) {
  if (!c.port || !c.secret) return;
  const server: Server = createServer((req, res) => {
   if (req.method !== 'POST' || req.url !== '/inbound') {
    res.writeHead(404).end();
    return;
   }
   if (req.headers.authorization !== `Bearer ${c.secret}`) {
    res.writeHead(401).end();
    return;
   }
   let raw = '';
   req.on('data', b => {
    raw += b;
    if (raw.length > MAX_BODY) req.destroy();
   });
   req.on('end', async () => {
    try {
     const p = inboundSchema.parse(JSON.parse(raw));
     const m: Inbound = {...p, senderType: 'user', threadId: null, created: now(), source: 'event'};
     // 群里 mentions 含机器人自己的 id（self）才算在叫 Herald。
     await ctx.receive(m, {self: c.appId});
     res.writeHead(200, {'content-type': 'application/json'}).end('{"ok":true}');
    } catch (e: any) {
     res.writeHead(400, {'content-type': 'application/json'}).end(JSON.stringify({error: String(e?.message || e).slice(0, 200)}));
    }
   });
  });
  server.on('error', e => ctx.status(`listen failed: ${String(e.message).slice(0, 100)}`));
  server.listen(c.port, '127.0.0.1', () => ctx.status('connected'));
  return {stop: () => server.close()};
 },

 async deliver(c, origin, outbox, files, roots) {
  // 这个平台不能按用户 id 私信：明确拒收，而不是悄悄失败。
  if (!origin.chatId) throw refused('Web Chat cannot message a user directly');
  const sent: {name: string, base64: string}[] = [];
  const failed: string[] = [];
  for (const f of files) {
   try {
    sent.push({name: f.name, base64: readFileIn(roots, f.path, MAX_FILE).toString('base64')});
   } catch (e: any) {
    failed.push(`${f.name} (${String(e?.message || e).slice(0, 80)})`);
   }
  }
  const text = failed.length ? `${outbox.body}\n\nNot attached: ${failed.join(', ')}` : outbox.body;
  const r = await fetch(c.callbackUrl, {
   method: 'POST',
   headers: {'content-type': 'application/json', authorization: `Bearer ${c.secret}`},
   body: JSON.stringify({chatId: origin.chatId, replyTo: origin.messageId || null, text, files: sent}),
   signal: AbortSignal.timeout(30000),
  });
  if (r.status === 400 || r.status === 403 || r.status === 404) throw refused(`callback refused: ${r.status}`);
  if (!r.ok) {
   // 只记状态码，不记密钥和正文。
   event('delivery', `Web Chat callback answered ${r.status}`, origin.configSpace);
   throw new Error(`callback ${r.status}`);
  }
  const d: any = await r.json().catch(() => ({}));
  return String(d.messageId || randomUUID());
 },

 greet: (_text, isOwner) => isOwner ? 'Here.' : null,

 card: (c, message) => ({
  configured: !!c?.callbackUrl,
  unconfigured: 'No callback URL yet',
  problem: message && /failed/.test(message) ? message : '',
  idle: 'Enabled',
 }),

 config: {
  secrets: ['secret'],
  save(old, body) {
   const p = configSchema.parse(body);
   const next = {...old};
   for (const [k, v] of Object.entries(p)) {
    if (v === undefined) continue;
    if (k === 'secret' && v === '') continue;
    next[k] = v;
   }
   if (next.secret && String(next.secret).length < 16) throw Object.assign(new Error('secret: at least 16 characters'), {statusCode: 400});
   if (!next.appId || !next.port || !next.callbackUrl || !next.secret) {
    throw Object.assign(new Error('appId, port, callbackUrl and secret are required'), {statusCode: 400});
   }
   return next;
  },
 },
});
```

`channels/webchat/web/index.tsx`（连接卡片）：

```tsx
import { api, useApp, useAsync, Button, Checkbox, ErrorNote, Field, Loading, SecretField, secretSaved, useBusy, ConnectorCard, RevokeButton } from '../../../web/sdk';

function WebChatConnector({ space }: { space: string }) {
  const { run } = useApp();
  const { data: config, error, reload } = useAsync(() => api.config(space, 'webchat'), [space]);
  const [busy, wrap] = useBusy();
  if (error) return <ConnectorCard space={space} connector="webchat"><ErrorNote>{error}</ErrorNote></ConnectorCard>;
  if (!config) return <ConnectorCard space={space} connector="webchat"><Loading /></ConnectorCard>;
  return (
    <ConnectorCard space={space} connector="webchat" description="Messages are POSTed to a local port; replies go to the callback URL.">
      <form
        className="form"
        key={JSON.stringify(config)}
        onSubmit={e => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          const body: Record<string, unknown> = {
            appId: String(f.get('appId') || '').trim(),
            port: Number(f.get('port')),
            callbackUrl: String(f.get('callbackUrl') || '').trim(),
            ownerId: String(f.get('ownerId') || '').trim(),
            enabled: f.get('enabled') === 'on',
          };
          const secret = String(f.get('secret') || '');
          if (secret) body.secret = secret;
          void wrap(async () => { if (await run(() => api.saveConfig(space, 'webchat', body), 'Saved')) reload(); });
        }}
      >
        <div className="form-grid">
          <Field label="Bot ID"><input name="appId" required defaultValue={String(config.appId || '')} /></Field>
          <Field label="Port"><input name="port" type="number" required defaultValue={String(config.port || '')} /></Field>
          <Field label="Callback URL" wide><input name="callbackUrl" required defaultValue={String(config.callbackUrl || '')} /></Field>
          <SecretField name="secret" label="Shared secret" saved={secretSaved(config, 'secret')} />
          <Field label="Owner's ID on the platform"><input name="ownerId" defaultValue={String(config.ownerId || '')} /></Field>
        </div>
        <Checkbox name="enabled" label="Enabled" defaultChecked={!!config.enabled} />
        <div className="button-row">
          <Button type="submit" busy={busy}>Save</Button>
          {config.configured && <RevokeButton space={space} kind="webchat" onDone={reload} />}
        </div>
      </form>
    </ConnectorCard>
  );
}

export default { connectors: { webchat: WebChatConnector } };
```

### 本地跑起来

按 [development.md](development.md) 在临时数据目录上起服务、拿到看板会话 cookie，然后：

```sh
O=(-H "Origin: http://127.0.0.1:18760" -H "Cookie: herald=$COOKIE" -H 'content-type: application/json')
# 1. 建一个以 webchat 为平台的公司场景
curl -s "${O[@]}" -X POST http://127.0.0.1:18760/api/spaces -d '{"name":"Demo","platform":"webchat"}'
# → {"id":"co-xxxxxxxx"}
# 2. 保存连接（内核会立即启动它）
curl -s "${O[@]}" -X PUT http://127.0.0.1:18760/api/config/co-xxxxxxxx/webchat \
  -d '{"appId":"bot-1","port":18790,"callbackUrl":"http://127.0.0.1:18791/reply","secret":"0123456789abcdef0123","ownerId":"u-owner","enabled":true}'
# 3. 以本人身份发一条消息
curl -s -H 'authorization: Bearer 0123456789abcdef0123' -H 'content-type: application/json' \
  http://127.0.0.1:18790/inbound -d '{"messageId":"m1","chatId":"c-owner","senderId":"u-owner","senderName":"Alex","text":"hi"}'
```

在 18791 端口起一个小服务，打印收到的内容并回 `{"messageId": "…"}`，就扮演了平台。本人说「hi」得到 `greet` 的固定回复；本人说一件正事会建一个已批准的 `work` 任务；别人说话建 `qa` 任务。`GET /api/config/...` 的返回里没有 `secret`，只有 `"saved": ["secret"]`。

## 自查清单

- [ ] `channel.json` 的 `name`、`version` 正确；`id` 等于文件夹名；写了 `herald` 范围。
- [ ] `start` 不抛异常；状态经 `ctx.status` 报告且不含密钥；退避重连。
- [ ] `deliver` 返回平台消息 id；附件只经 `readFileIn(roots, …)` 读；明确拒收时抛 `refused(…)`；只有重发确实不会重复时才声明 `idempotentDelivery`。
- [ ] 处理了私信本人的形式（`chatId: null`、`openId`），或者不声明 `ownerDM`。
- [ ] 密钥字段列在 `config.secrets`；自定义 `save` 校验输入，字段为空时保留原密钥。
- [ ] 有 `web/index.tsx` 且只引用 `web/sdk.ts`；`scripts/check` 输出 `check: OK`。
- [ ] 如有平台工具，在 `run` 里用 `must()` 查权限，`risk()` 如实返回。

## 独立渠道和接入向导

扩展可为现有渠道添加授权向导。新平台也可以在独立目录中实现 `channel.ts`，默认导出 `defineChannel(...)`。将名称与目录一致的 `channel.json` 和可选的 `web/index.tsx` 放在同一目录。在宿主根目录执行以下命令。

```sh
export HERALD_CHANNELS=/absolute/path/to/channels
node scripts/sdk.mjs check-channel "$HERALD_CHANNELS"
pnpm build
```

服务启动时使用相同的 `HERALD_CHANNELS`。可指定单个渠道目录或其父目录。默认拒绝重名。替换内置渠道时，在构建与启动环境都设置 `HERALD_REPLACE_CHANNELS`，以逗号分隔要替换的渠道 ID，每个 ID 必须恰好匹配一个外部目录。扩展的 `slots.channelSetup` 组件接收 `{spaceId, channel}`，可在目标连接卡片里显示按钮、扫码或授权步骤。其他渠道返回 null。请在清单的 `requiresSdk` 中列出所需的 `channel.external`、`channel.setup`。

```ts
import {channelSetup, type Actor, type ChannelSetupTarget} from '@herald/sdk';

function target(spaceId: string): ChannelSetupTarget {
 return {spaceId, channel: 'sample', provider: 'device'};
}

export function begin(actor: Actor, spaceId: string) {
 return channelSetup.begin(actor, target(spaceId));
}

export function complete(actor: Actor, spaceId: string, state: string,
 verified: {appId: string; appSecret: string}) {
 return channelSetup.finish(actor, target(spaceId), state, {...verified, enabled: true});
}
```

在已登录的服务端路由中获取 actor。扩展负责核验平台授权结果，完成后将服务端取得的配置交给宿主。不要把密钥放进 URL、浏览器响应或日志。连接向导与管理员登录、任务授权分别管理。

同一空间和渠道仅保留最后一次请求，state 有效期为十分钟。发起者须为该空间可写的所有者或管理员。涉及所有者身份、私人会话或主管机器人时，只有具备全部空间写权限的所有者可以配置、换绑或撤销。完成或取消时重新校验账号、权限和接入方式。`channelSetup.cancel(actor, target, state)` 终止接入。手工改配或删除连接也会使旧请求失效。`finish` 复用渠道保存规则，返回 `{configured, connected}`。若已保存但未连接，可检查连接状态后重新启动。切换机器人应用时需要新密钥，旧应用的关联凭据会被清除。

### 渠道扩展接口

- `admit(config, senderId, message)` 接收只读消息，支持分别判断群聊、私聊和话题。未获准的消息不会进入任务或合并旁听队列。
- 渠道可实现 `resolveChat(config, spaceId, chatId)` 确认机器人是否在群中，返回 `{member, name?}`，无法确认时返回 null。管理路由通过 `channelSetup.refreshGroup(actor, spaceId, channel, chatId)` 调用。宿主在查询前后校验权限和连接版本。
- `RichMessage` 支持短标签 `tag`、原生图片 `{key, alt}` 或链接 `{url, alt}`。链接只接受无凭据的 HTTPS 地址，飞书将它呈现为按钮，宿主不代为下载。时间轴是 `{label, time?, detail?, badge?, items?}[]`。
- 面向群的只读通知可在 `enqueue` 中指定 `kind: 'message'` 和 `rich.groupCard: true`。附上完整纯文本正文。含回复按钮、表单或审批选择的消息继续使用原有的私聊权限。

### 替换交互卡片

在清单的 `requiresSdk` 中声明 `channel.supersede`，使用 `supportsCard(origin.platform, 'supersede')` 检查通道。飞书私聊支持替换。为同一主题的各版卡片指定相同的 `rich.supersedeKey`（1 至 80 个字符）。

```ts
enqueue(origin, '请选择日期。', {
 kind: 'message', cardIssuer: 'calendar',
 rich: {title: '会议', supersedeKey: 'meeting-42',
  buttons: [{label: '明天', reply: '明天'}]},
});
```

表单自动按 `form.extension` 区分发送方。使用回复按钮时，将扩展名称传入 `cardIssuer`。省略时，按钮只在同一个任务内替换，`send_message` 也遵循此规则。两者都没有时关闭替换功能。各空间、通道连接、私聊接收人和发送方的主题相互独立。审批和提问仍按原有流程处理。

在已确认送达的卡片中，以最后入队的一张为准。消息被拦截、投递失败或降级为文字时，旧卡仍可使用。新卡送达后，队列会跳过更早入队的延迟投递。即使更新显示失败，旧卡的点击和回调重试也会被拒绝。已受理的操作可以继续完成。调用 `redrawSent` 时保持主题、表单所属扩展和回复按钮不变。要改变按钮内容或顺序，请发送新卡片。

通道在 `cards` 中声明 `'supersede'` 后，仅在交互卡片成功投递并拿到平台消息 ID 时调用 `deliver` 的第六个可选参数 `confirmCard?.()`。分发或重放回调前再次检查 `outbox.superseded_by`，该字段有值时应拒绝回调，并在重绘时渲染为只读卡片。

### 主动关闭私聊卡片

在 `requiresSdk` 中声明 `channel.close`。保存 `enqueue` 返回的投递编号和原始私聊目标。回复按钮使用 `cardIssuer`，表单使用 `form.extension`。交互结束后按编号关闭卡片。

```ts
if (supportsCard(origin.platform, 'close')) {
  const result = await closeCards({
    origin, issuer: 'calendar', outboxIds: [outboxId], state: 'expired',
  });
}
```

一次可指定 1–100 个编号。状态取 `expired`、`resolved` 或 `cancelled`。若任务来自其他工作空间，还需传入任务的 `spaceId`。宿主校验原工作空间、通道、应用、接收人和发送方，仅关闭已确认送达且仍有效的交互卡片。`closedIds` 为空表示没有变更。`patched` 和 `patchFailed` 分别统计已确认和未确认的远端更新。首个网络请求发出前，旧卡回调已经失效。关闭不会修改审批决定或影响更新的卡片。

声明 `close` 的通道应按上文确认交付，发现 `outbox.card_closed` 有值时拒绝点击和重试，重绘时移除交互控件。
