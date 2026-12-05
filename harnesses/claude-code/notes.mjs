// What this harness adds after the core rules: the rules name Herald's tools by their short names (send_message,
// recall, bash …); under Claude Code they carry the MCP prefix once. Without this line Claude called bare names
// ("No such tool available: send_message") or doubled the prefix (mcp__herald__mcp__herald__bash).
export const notes=()=>`工具名：规则里的 bash、send_message、recall、knowledge 等是 Herald 的工具，在你的工具列表里全名是 mcp__herald__<短名>，例如 mcp__herald__bash、mcp__herald__send_message。调用时照工具列表里的全名写，前缀只有一个，不要写成 mcp__herald__mcp__herald__bash，也不要只写短名。`;
