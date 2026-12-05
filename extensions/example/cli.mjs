// Spliced into the served `herald` CLI at its extensions marker; api, die, parse, human, cfg and server come from the core CLI.
commands.example = {help: 'example                   example extension: greeting and server time', run: async () => {
 const r = await api('/api/cli/example');
 console.log(`${r.greeting}, ${r.name} (${r.now})`);
}};
