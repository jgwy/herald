# 处理所有者的待办

服务端扩展可用 `@herald/sdk` 的 `decisions` 列出待办、查看详情和提交决定。在 `extension.json` 的 `requiresSdk` 中声明 `team.decisions`。

## 身份与范围

从已认证的服务端请求取得当前账号。设备接入由扩展验证设备身份并检查绑定、撤销状态和会话有效期。每次操作都要重新取得调用者，禁止从请求正文读取账号、角色或可访问空间。SDK 会复查账号、所有者角色和空间读写权限，保留调用者已有的范围限制，回执重试也会复查。

```ts
import {decisions, defineExtension, requireRole, type DecisionInput} from '@herald/sdk';

export default defineExtension({
  routes(app) {
    app.get('/api/review/pending', async req =>
      decisions.list(requireRole(req, ['owner']), {limit: 20}));
    app.post<{Body: DecisionInput}>('/api/review/submit', async req =>
      decisions.submit(requireRole(req, ['owner']), req.body));
  },
});
```

## 阅读与确认

`decisions.list(actor, {spaceId?, limit?, before?})` 按创建时间从新到旧返回 `{items, next}`。默认 40 条，每页可取 1 至 100 条。下一页将 `next` 原样传给 `before`，直到返回 `null`。每项含 `kind`、`id`、`taskId`、`spaceId`、`title`、`created`、`summary`、`tool`。列表摘要最多 600 个字符。

确认前用 `decisions.get(actor, {kind, id})` 读取完整的已存请求文本。展示对应任务、空间、工具和确切操作内容。原始操作摘要若已截短，先核对完整目标与参数，信息不足时保持待定。保留用户原文。应用按界面语言翻译按钮标签，向 SDK 传入固定标识。

| kind | action | 效果 |
|---|---|---|
| `task` | `approve` 或 `reject` | 批准当前请求并记录批准人，或拒绝并取消请求。原有只读模式和任务来源继续生效。 |
| `operation` | `approve` 或 `reject` | 处理指定操作的审批。原有工具、参数指纹、有效期和一次性使用约束继续生效。已结束的任务可按宿主规则发起续办。 |
| `question` | `answer`，另传 `answer` 文本 | 保存答案并保留原有授权。回答“批准”也只作为文字。 |

自定义卡片走独立的 `ChoiceKind` 或表单回调。每个待办使用完整的 `kind` 和 `id`，没有前缀匹配和默认批准。状态变更后刷新列表。

## 重试与审计

客户端在用户明确选择时生成一个 `requestId`，例如 UUID。支持 1 至 128 个英文字母、数字、下划线、连字符、点或冒号。服务器会校验整个请求。答复去掉首尾空白后长度应为 1 至 10,000 个字符。

```ts
const receipt = decisions.submit(actor, {
  kind: 'operation', id: item.id, action: 'reject', requestId,
});
```

同一账号重试时原样提交请求，包括初次使用的 `requestId`。任务保留期间，相同请求返回原回执，包含 `actorId`、`requestId`、`taskId`、`kind`、`id`、`action` 和 `decidedAt`。回执记录当时的决定。要了解后续执行结果，请另查任务状态。回执与决定一起提交，并随任务删除。回执不存储答复正文。

参数无效返回 400，登录或权限失效返回 401 或 403，找不到可查看的待办详情返回 404，待办已失效或将同一编号用于不同决定时提交返回 409。发生冲突时刷新待办，由用户重新选择。
