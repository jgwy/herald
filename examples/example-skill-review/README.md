# 团队技能评审示例

将 `HERALD_EXTENSIONS` 设为 `examples/example-skill-review` 的绝对路径。构建看板和启动服务时使用同一配置。在团队模式中创建工作空间，分配作者和另一位有发布权限的评审人。打开 `/#/team-skills` 进入技能库。

1. 作者创建个人技能。编辑时传入当前 revision，避免覆盖另一窗口的修改。
2. 作者指定工作空间和评审人。提案保存提交时的内容，后续个人编辑不会改变待审版本。
3. 评审人可发布或退回，作者可撤回。发布时重新检查权限。空间技能在下一次任务启动后可用。

`index.ts` 挂载 `/api/team-skills` 并注册版本为 `1.0.0` 的 `review` 服务。`review.ts` 处理提案，`web/index.tsx` 提供界面。扩展自行管理提案表。已有评审流程可以只调用 `@herald/sdk` 中的 `savePersonalSkill`、`readPersonalSkill` 和 `publishSpaceSkill`，保留原有的表和页面。
