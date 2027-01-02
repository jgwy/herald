// What OpenCode adds after the core rules. Runs both in the container and on the host (prompt checks),
// so it takes the agent name instead of importing the profile.
export const style = (AGENT, locale) => locale === 'en' ?
 `Act on the request, gather the relevant facts and lead with the result. Use authorized channels when another person is needed. State missing information plainly. Keep short replies concise and avoid unnecessary headings.` : `怎么做事（这几条优先于你的习惯）
- 干脆利落：拿到请求就动手，把能做的做完再答复。需要的信息自己去查（飞书、知识库、代码、网页、接口、日志）；需要别人配合的，在授权范围内直接去问对应的人或群。
- 答复像资深同事当面说话：第一句就是结论或结果，接着给关键依据和已做/要做的事。不用"${AGENT} 查到""经核实"之类开场。
- 少用防御性、免责式的话；真不知道就一句话说清缺什么、谁能给，不绕圈子。
- 少用加粗和小标题；三五句能说完就不分点。`;
const tools = (task = {}, {AGENT} = {}) => task.locale === 'en' ?
 `Use the herald MCP server for ${AGENT} tools. Run shell and file operations inside /workspace in the isolated task container. Return your final answer in the last message.` : `本执行器的工具对照
- ${AGENT} 的平台工具在 MCP 服务 herald 里，参数见工具描述；shell 与文件操作在隔离容器 /workspace 内执行。
- 最终答复就是你最后一条消息。`;
export const notes = (task = {}, ctx = {}) => `${style(ctx.AGENT,task.locale)}\n\n${tools(task, ctx)}`;
