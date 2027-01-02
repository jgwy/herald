// Claude Code exposes each server tool with one MCP prefix.
export const notes=(task={})=>task.locale === 'en' ?
 `Use the exact MCP tool names from the tool list, such as mcp__herald__bash or mcp__herald__send_message. Use the mcp__herald__ prefix exactly once. Return your final answer in the last message.` : `工具名：规则里的 bash、send_message、recall、knowledge 等是 Herald 的工具，在你的工具列表里全名是 mcp__herald__<短名>，例如 mcp__herald__bash、mcp__herald__send_message。调用时照工具列表里的全名写，前缀只有一个，不要写成 mcp__herald__mcp__herald__bash，也不要只写短名。`;
