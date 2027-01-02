import {TZ_LABEL, defineExtension, getSetting, localTime, setSetting, t} from '../../core/sdk.ts';
// A minimal extension: copy this folder to extensions/<your-name>/ and customize it (docs/en/extensions.md).
// optIn: loaded only when config/profile.json lists it ("extensions": ["example"]) or $HERALD_EXTENSIONS points here.

const greeting = () => String(getSetting('exampleGreeting', '') || t('Hello', '你好'));

export default defineExtension({
 name: 'example',
 optIn: true,
 tools: {
  // MCP tool `example_clock` for every executor; `echo '{"text":"hi"}' | herald-tool example_clock` in the container.
  example_clock: {
   get description() {
    return t('Example extension: return the current time and a greeting (demonstrates extension tools).',
     '示例扩展：返回当前时间和一句问候（演示扩展工具）。');
   },
   inputSchema: {type: 'object', properties: {text: {type: 'string', maxLength: 200}}, additionalProperties: false},
   audience: ['owner', 'member', 'guest'],
   run: async (w, args) => ({greeting: greeting(), text: String(args.text || ''), now: `${TZ_LABEL} ${localTime()}`, space: w.space_id}),
  },
 },
 settings: {
  'example.greeting': {
   get desc() { return t('Greeting returned by the example extension', '示例扩展的问候语'); },
   check: v => {
    const s = String(v).trim();
    if (!s || s.length > 40) throw Object.assign(new Error(t('Must be 1–40 characters', '须为 1–40 个字')), {statusCode: 400});
    return s;
   },
   get: greeting,
   set: v => setSetting('exampleGreeting', v),
  },
 },
 guides: [{id: 'example', get title() { return t('Example extension', '示例扩展'); }, file: 'library/example.md'}],
 connectors: {
  example: {
   get label() { return t('Example extension', '示例扩展'); },
   scenes: ['private'],
   status: () => ({configured: true, enabled: true, status: 'ok', detail: t('Greeting: {greeting}', '问候语：{greeting}', {greeting: greeting()})}),
  },
 },
 state: () => ({greeting: greeting()}),
 status: () => [t('Example extension: greeting "{greeting}"', '示例扩展：问候语「{greeting}」', {greeting: greeting()})],
 // `herald example` (cli.mjs) calls this with the user's CLI key.
 cliRoutes: (app, {cliUser}) => {
  app.get('/api/cli/example', async (req: any) => {
   const u = cliUser(req);
   return {greeting: greeting(), name: u.name, now: `${TZ_LABEL} ${localTime()}`};
  });
 },
});
