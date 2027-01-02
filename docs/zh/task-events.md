# 任务事件

在扩展清单中声明 `"requiresSdk": ["tasks.events"]`，使用已通过身份验证的请求所携带的操作者。每次读取都会重新检查账号状态、角色、工作空间权限和当前任务可见性。同进程扩展应当来自可信来源。对于不受信任的组件，使用单独服务并限制访问范围。

## 选择接收方式

| API | 行为 |
|---|---|
| `onEvent` | 接收实时通知和自定义消息。自定义消息也可使用与生命周期事件相同的类型。 |
| `onTaskEvent` | 接收 Herald 产生的实时任务摘要，适合即时刷新界面。 |
| `taskEvents.read(actor, query)` | 按提交顺序读取一个工作空间的宿主记录，每次返回一页。 |
| `taskEvents.follow(actor, query, signal)` | 异步迭代非空页面。读完积压事件后每秒查询一次。退出登录或停止扩展时需取消订阅。 |

## 重启后续订

```ts
import {taskEvents, type Actor, type TaskFact} from '@herald/sdk';

export async function followSpace(
  actor: Actor, spaceId: string, after: string | undefined, signal: AbortSignal,
  applyOnce: (fact: TaskFact) => Promise<void>,
  checkpoint: (cursor: string) => Promise<void>
) {
  for await (const page of taskEvents.follow(actor, {spaceId, after, limit: 50}, signal)) {
    for (const fact of page.items) await applyOnce(fact);
    await checkpoint(page.cursor);
  }
}
```

按实例、消费方、操作者和工作空间分别保存游标。在执行操作前按稳定的事件 `id` 去重。处理完成后、保存游标前如果发生中断，重启时可能再次读到同一页。会话过期时停止消费，单独保留操作者对象无法感知浏览器退出登录。

使用 SDK 时先提交当前数据库事务。在事务内读取将返回 `EVENT_TRANSACTION_OPEN`（409），以免回滚后此前保存的游标指向错误的位置。

独立应用可轮询 `GET /api/v1/events?spaceId=team&limit=50`。后续请求把返回的 `cursor` 作为 `after` 传入。游标绑定操作者和工作空间，应原样使用。每页默认 50 条，范围 1 至 200 条。`hasMore` 为真时可以立即继续读取。空页同样携带有效游标。

宿主从安装事件日志时开始记录，每个工作空间最多保留最近 4,096 条。删除任务时一并删除相关记录。收到 HTTP 410（`EVENT_CURSOR_EXPIRED`）后，先重新读取当前任务状态，再省略 `after` 读取保留的窗口并去重。收到 403 时停止订阅并检查权限。游标格式无效或作用域不匹配时返回 400。

## 记录的含义

每条记录包含 `id`、`type`、`taskId`、`spaceId`、`ts` 和当时的任务状态 `status`。日志排除提示词、工具参数、结果正文和技能正文。

- 创建任务及状态变更会产生 `task.queued`、`task.running`、`task.completed` 等事件。完成事件只说明任务状态，工具结果和使用者评价需要单独的证据。
- 所有者还可以读取经过宿主写操作记录接口的 `operation.finished`。`outcome` 可以是 `done`、`failed` 或 `unknown`。最后一种表示结果尚未确认。`tool` 仅保留格式简单的工具标识。
- 所有者可收到 `skill.read`，表示代理服务为运行中的任务读取了技能。`skill` 是实际解析的技能标识，`revision` 是 Markdown 正文的 SHA-256 摘要。此记录无法覆盖容器直接读取挂载文件的情况，单次读取也无法证明成功使用。
- 所有者对已完成任务明确表达评价时，可信界面可以调用 `taskEvents.feedback(actor, {spaceId, taskId, feedback: 'up'})`，也可传入 `'down'`。重复提交当前选择返回 `{changed:false}`。仅所有者可见 `task.feedback`。不要向模型暴露评价写入工具。

缺少证据时保留未知状态。向工作空间外发送活动信息前，应独立取得授权并按允许范围筛选字段。

## 恢复忙闲显示

宿主声明 `tasks.activity` 时，调用 `taskEvents.activity(actor,{spaceId})` 或 `client.activity(spaceId)`（GET `/api/v1/activity?spaceId=...`），一次读取当前可见的运行中数量、排队数量及同一时刻的事件游标，不返回任务正文。用 `after: snapshot.cursor` 接续事件。收到相关事件、权限变更或游标过期时重新读取。一个任务结束时可能还有其他任务在运行。统计值仅表示任务状态。
