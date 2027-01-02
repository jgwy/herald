// Spliced into the served `herald` CLI at its extensions marker; api, die, parse, human, cfg and server come from the core CLI.
const exampleText = typeof cliT === 'function' ? cliT : en => en;
commands.example = {help: exampleText('example                   example extension: greeting and server time', 'example                   示例扩展，显示问候语和服务器时间'), run: async () => {
 const r = await api('/api/cli/example');
 const greeting = r.greeting === '你好' ? exampleText('Hello', r.greeting) : r.greeting;
 console.log(exampleText(`${greeting}, ${r.name} (${r.now})`, `${greeting}，${r.name}（${r.now}）`));
}};
