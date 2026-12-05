# 示例扩展

这是 `extensions/example` 的 guide，演示扩展如何给智能体加说明。

- 工具 `example_clock`：返回当前时间和问候语。参数 `text` 可选，会原样带回。
- 问候语用 `owner_config action=settings key=example.greeting value=<新问候语>` 修改。
- 技能 `example-skill` 在容器里的 `/opt/worker/skills/example-skill/SKILL.md`。
