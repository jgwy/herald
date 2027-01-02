// What this harness adds after the core rules: the rules name Claude Code's tools; this maps them onto agy's.
// Runs in the container and on the host (prompt checks), so it takes the agent name instead of importing the profile.
export const notes=(task={},{AGENT}={})=>task.locale === 'en' ?
 `Use built-in web search, page reading and subagents when available. Use curl for public read-only page requests. Use the herald MCP server for ${AGENT} tools. Shell commands run inside the task container. Return your final answer in the last message.` : `本执行器（Antigravity）的工具对照
- 规则里的 WebSearch / WebFetch 用你自带的联网搜索和网页读取工具（读不到时用 curl，可只读访问公网）。${AGENT} 的工具在 MCP 服务 herald 里，参数见工具描述；shell 在本任务的隔离容器里执行。
- 规则里的 Agent（子代理）用你自带的子代理能力；没有就自己按步骤做。
- 最终答复就是你最后一条消息。`;
