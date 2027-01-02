// Offline tests for MCP management store, ${secret:...} interpolation, audience/space filtering,
// JSON import, SSRF-safe live HTTP probe, REST API (/api/mcp), and owner_config action=mcp.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';

const dataDir = mkdtempSync(join(tmpdir(), 'herald-mcp-mgmt-'));
const keyFile = join(dataDir, 'master.key');
writeFileSync(keyFile, randomBytes(32));
process.env.HERALD_DATA = dataDir;
process.env.HERALD_CONFIG = join(dataDir, 'profile.json');
process.env.HERALD_PROFILE = JSON.stringify({defaultLocale:'zh-CN'});
process.env.HERALD_KEY = keyFile;

const {db, getSetting} = await import('../core/store.ts');
const {setActor} = await import('../core/auth/guard.ts');
const {saveSecret} = await import('../core/broker/secrets.ts');
const {
 enabledMcpCount, invalidateMcpCache, importMcpJson, listMcpServers, mcpServersFor, probeMcpServer, removeMcpServer, saveMcpServer, toggleMcpServer,
} = await import('../core/container/mcp.ts');
const {mcpRoutes} = await import('../core/api/mcp.ts');
const {mcpAction} = await import('../core/broker/mcp.ts');

test.after(() => {
 try { db.close(); } catch {}
 rmSync(dataDir, {recursive: true, force: true});
});

test('MCP CRUD seals secrets, interpolates ${secret:...}, filters audience/spaces, and rejects reserved names', () => {
 assert.throws(() => saveMcpServer({name: 'herald', url: 'https://example.com/mcp'}), /保留名/);
 assert.throws(() => saveMcpServer({name: 'bad-meta', url: 'http://169.254.169.254/latest/meta-data'}), /元数据/);

 saveSecret('my-mcp-tok', {value: 'super-secret-value-123'});

 assert.throws(() => saveMcpServer({
  name: 'private-ref', url: 'https://example.invalid/mcp', headers: {Authorization: '${secret:my-mcp-tok}'},
  audience: ['owner', 'member'],
 }), /仅限本人/);
 const saved = saveMcpServer({
  name: 'ctx7',
  label: 'Context7',
  transport: 'http',
  url: 'https://mcp.example.com/mcp',
  headers: {Authorization: 'Bearer ${secret:my-mcp-tok}', 'X-Raw': 'raw-header-secret-999'},
  audience: ['owner'],
  spaces: ['private', 'c1'],
 }, 'test');
 assert.equal(saved.source, 'managed');
 assert.deepEqual(saved.headerKeys, ['Authorization', 'X-Raw']);
 assert.equal('headers' in saved, false);

 // Plaintext secrets must NEVER appear in settings table or listMcpServers()
 const rawSettings = JSON.stringify(getSetting('mcpServers', {}));
 assert.ok(!rawSettings.includes('raw-header-secret-999'));
 assert.ok(!JSON.stringify(listMcpServers()).includes('raw-header-secret-999'));

 // Updating with empty header value preserves previously saved secret
 saveMcpServer({name: 'ctx7', headers: {'X-Raw': ''}}, 'test');

 // Owner in allowed space sees interpolated secrets
 const ownerServers = mcpServersFor({space_id: 'private', mode: 'work', origin: JSON.stringify({isOwner: true})});
 const ctx7 = ownerServers.find(s => s.name === 'ctx7');
 assert.ok(ctx7);
 assert.equal(ctx7.headers?.Authorization, 'Bearer super-secret-value-123');
 assert.equal(ctx7.headers?.['X-Raw'], 'raw-header-secret-999');

 // Disallowed space or guest audience is filtered out
 assert.equal(mcpServersFor({space_id: 'other', mode: 'work', origin: JSON.stringify({isOwner: true})}).find(s => s.name === 'ctx7'), undefined);
 assert.equal(mcpServersFor({space_id: 'guest', mode: 'work', origin: JSON.stringify({isOwner: false})}).find(s => s.name === 'ctx7'), undefined);

 // Disabled server disappears from task injection
 toggleMcpServer('ctx7', false, 'test');
 assert.equal(mcpServersFor({space_id: 'private', mode: 'work', origin: JSON.stringify({isOwner: true})}).find(s => s.name === 'ctx7'), undefined);
 toggleMcpServer('ctx7', true, 'test');
 assert.ok(mcpServersFor({space_id: 'private', mode: 'work', origin: JSON.stringify({isOwner: true})}).find(s => s.name === 'ctx7'));

 removeMcpServer('ctx7', 'test');
 assert.equal(listMcpServers().servers.find(s => s.name === 'ctx7'), undefined);
});

test('importMcpJson handles Claude/Cursor/Antigravity formats and skips invalid entries', () => {
 const res = importMcpJson(JSON.stringify({
  mcpServers: {
   herald: {url: 'https://bad.example.com'},
   docs_http: {serverUrl: 'https://docs.example.com/mcp', headers: {'X-Key': 'abc'}},
   fs_local: {command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'], env: {ROOT: '/workspace'}},
  },
 }), {audience: ['owner'], how: 'test'});
 assert.deepEqual(res.imported.sort(), ['docs_http', 'fs_local']);
 assert.equal(res.skipped.length, 1);
 assert.equal(res.skipped[0].name, 'herald');

 const list = listMcpServers().servers;
 assert.equal(list.find(s => s.name === 'docs_http')?.transport, 'http');
 assert.equal(list.find(s => s.name === 'fs_local')?.transport, 'stdio');
 removeMcpServer('docs_http', 'test');
 removeMcpServer('fs_local', 'test');
});

test('probeMcpServer probes real HTTP MCP initialize + tools/list and blocks metadata IPs', async (t) => {
 let seenAuth = '';
 const methods = [];
 const srv = createServer((req, res) => {
  seenAuth = String(req.headers.authorization || '');
  let body = '';
  req.on('data', d => { body += d; });
  req.on('end', () => {
   const rpc = JSON.parse(body || '{}');
   methods.push(rpc.method);
   if (rpc.method === 'notifications/initialized') {
    res.writeHead(202).end();
    return;
   }
   if (req.method === 'GET') return res.writeHead(405).end();
   res.setHeader('Content-Type', 'application/json');
   res.setHeader('Mcp-Session-Id', 'sess-1');
   if (rpc.method === 'initialize') {
    res.end(JSON.stringify({jsonrpc: '2.0', id: rpc.id, result: {protocolVersion: '2025-03-26', capabilities: {tools: {}}, serverInfo: {name: 'mock-mcp', version: '1.2.3'}}}));
    return;
   }
   if (rpc.method === 'tools/list') {
    res.end(JSON.stringify({jsonrpc: '2.0', id: rpc.id, result: {tools: [{name: 'search_docs', description: 'Search documentation', inputSchema: {type: 'object'}}]}}));
    return;
   }
   res.statusCode = 404;
   res.end('{}');
  });
 });
 await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
 t.after(() => srv.close());
 const port = srv.address().port;

 const r = await probeMcpServer({
  url: `http://127.0.0.1:${port}/mcp`,
  transport: 'http',
  headers: {Authorization: 'Bearer test-probe-tok'},
 });
 assert.equal(r.ok, true);
 assert.deepEqual(methods.filter(Boolean), ['initialize', 'notifications/initialized', 'tools/list']);
 assert.equal(seenAuth, 'Bearer test-probe-tok');
 assert.equal(r.serverInfo?.name, 'mock-mcp');
 assert.equal(r.toolsCount, 1);
 assert.equal(r.tools?.[0]?.name, 'search_docs');

 // Editing a different header must test the same credentials the saved server will use.
 const url = `http://127.0.0.1:${port}/mcp`;
 saveMcpServer({name:'draft-test', url, headers:{Authorization:'Bearer fixture'}});
 await probeMcpServer({name:'draft-test', url, headers:{'X-Extra':'other'}});
 assert.equal(seenAuth, 'Bearer fixture');
 await probeMcpServer({name:'draft-test', url, removeHeaderKeys:['Authorization']});
 assert.equal(seenAuth, '');
 await probeMcpServer({name:'draft-test', url:url + '-new'});
 assert.equal(seenAuth, '');
 assert.equal(mcpServersFor({space_id:'private', mode:'work', origin:'{"isOwner":true}'})[0].headers.Authorization, 'Bearer fixture');
 removeMcpServer('draft-test');

 await assert.rejects(() => probeMcpServer({url: 'http://169.254.169.254/mcp'}), /元数据/);
});

test('/api/mcp REST routes and owner_config mcpAction work end-to-end', async () => {
 const app = Fastify();
 app.addHook('preHandler', async req => {
  const role = req.headers['x-test-role'] || 'owner';
  setActor(req, {userId: role, displayName: role, role, spaces: ['private'], isOwner: role === 'owner'});
 });
 mcpRoutes(app);
 await app.ready();

 for (const role of ['admin', 'member', 'guest']) {
  for (const [method, url] of [['GET', '/api/mcp'], ['POST', '/api/mcp'], ['POST', '/api/mcp/test'], ['POST', '/api/mcp/import'], ['POST', '/api/mcp/example/test'], ['DELETE', '/api/mcp/example']]) {
   const response = await app.inject({method, url, headers:{'x-test-role': role}});
   assert.equal(response.statusCode, 403);
  }
 }
 const created = await app.inject({
  method: 'POST',
  url: '/api/mcp',
  payload: {name: 'api_test', transport: 'http', url: 'https://api.example.com/mcp', headers: {'X-Tok': 'topsecret'}},
 });
 assert.equal(created.statusCode, 200);
 assert.equal(created.json().servers.find(s => s.name === 'api_test')?.headerKeys?.[0], 'X-Tok');

 const toggled = await app.inject({method: 'PATCH', url: '/api/mcp/api_test/toggle', payload: {enabled: false}});
 assert.equal(toggled.statusCode, 200);
 assert.equal(toggled.json().server.enabled, false);

 // owner_config action=mcp list + toggle + remove
 const worker = {task: {mode:'work', approved:new Date().toISOString(), space_id:'private', origin:'{"isOwner":true}'}};
 await assert.rejects(mcpAction({task:{mode:'work', origin:'{"ownerApproved":true}'}}, {op:'list'}), /仅限本人/);
 const listed = await mcpAction(worker, {op: 'list'});
 assert.ok(listed.servers.some(s => s.name === 'api_test'));
 assert.equal((await mcpAction(worker, {op: 'toggle', name: 'api_test', on: true})).server.enabled, true);
 assert.equal((await mcpAction(worker, {op: 'remove', name: 'api_test'})).removed, 'api_test');
 await mcpAction(worker, {op: 'save', name: 'worker-docs', command: 'node', mcpArgs: ['docs.js'], audience: ['member']});
 assert.deepEqual(mcpServersFor({space_id:'alpha', mode:'work', origin:'{"delegated":true}'})[0].args, ['docs.js']);
 assert.deepEqual(mcpServersFor({space_id:'alpha', mode:'work', origin:'{"escalated":true}'}), []);
 removeMcpServer('worker-docs');

 await app.close();
});

test('managed disables shadow lower-priority definitions, even after a cache reload', t => {
 const path = join(dataDir, 'mcp.json');
 writeFileSync(path, JSON.stringify({servers: {docs: {url: 'https://docs.example/mcp'}}}));
 invalidateMcpCache();
 t.after(() => { rmSync(path); invalidateMcpCache(); });
 const actor = {mode: 'work', space_id: 'private', origin: '{"isOwner":true}'};
 saveMcpServer({name: 'docs', command: 'node', args: ['server.js']});
 assert.equal(enabledMcpCount(), 1);
 assert.equal(mcpServersFor(actor, ['stdio'])[0].command, 'node');
 assert.deepEqual(mcpServersFor(actor, ['http']), []);
 toggleMcpServer('docs', false);
 invalidateMcpCache();
 assert.equal(listMcpServers().servers[0].enabled, false);
 assert.deepEqual(mcpServersFor(actor), []);
 assert.equal(enabledMcpCount(), 0);
 removeMcpServer('docs');
 assert.equal(listMcpServers().servers[0].proxyDeclared, true);
 assert.deepEqual(mcpServersFor({...actor, mode: 'distill'}), []);
 assert.equal(mcpServersFor(actor, ['http'])[0].url, 'https://docs.example/mcp');
 assert.deepEqual(mcpServersFor(actor, []), []);
});

test('MCP errors, invalid HTTP success pages and unverified commands never pass as connected', async t => {
 const local = await probeMcpServer({command:'node',args:['unused.js']});
 assert.equal(local.ok, false);
 assert.equal(local.stage, 'unverified');
 const srv = createServer((req, res) => {
  let body = '';
  req.on('data', d => { body += d; });
  req.on('end', () => {
   const rpc = JSON.parse(body || '{}');
   if (req.url === '/html') return res.writeHead(200, {'Content-Type':'text/html'}).end('<body>Login</body>');
   if (req.method !== 'POST') return res.writeHead(405).end();
   if (rpc.method === 'notifications/initialized') return res.writeHead(202).end();
   res.setHeader('Content-Type', 'application/json');
   const message = {jsonrpc: '2.0', id: rpc.id};
   if (rpc.method === 'initialize' && req.url === '/tools-error') {
    message.result = {protocolVersion:'2025-03-26', capabilities:{tools:{}}, serverInfo:{name:'Test',version:'1'}};
   } else {
    message.error = {code:-32601, message: 'untrusted-echo'};
   }
   res.end(JSON.stringify(message));
  });
 });
 await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
 t.after(() => srv.close());
 for (const [route, stage] of [['init-error', 'initialize'], ['html', 'initialize'], ['tools-error', 'tools']]) {
  const result = await probeMcpServer({url: 'http://127.0.0.1:' + srv.address().port + '/' + route});
  assert.equal(result.ok, false);
  assert.equal(result.stage, stage);
  assert.doesNotMatch(JSON.stringify(result), /untrusted-echo/);
 }
});

test('legacy SSE follows its endpoint, initializes, and discovers tools over the stream', async t => {
 let stream;
 const methods = [];
 const srv = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/sse') {
   stream = res;
   res.writeHead(200, {'Content-Type': 'text/event-stream'});
   res.write('event: endpoint\ndata: /messages\n\n');
   return;
  }
  if (!stream || req.url !== '/messages' || req.method !== 'POST') return res.writeHead(404).end();
  let body = '';
  req.on('data', d => { body += d; });
  req.on('end', () => {
   const rpc = JSON.parse(body);
   methods.push(rpc.method);
   res.writeHead(202).end();
   if (rpc.method === 'notifications/initialized') return;
   const result = rpc.method === 'initialize'
    ? {protocolVersion:'2025-03-26', capabilities:{tools:{}}, serverInfo:{name:'Test',version:'1'}}
    : {tools:[{name:'stream-tool',inputSchema:{type:'object'}}]};
   stream.write('event: message\ndata: ' + JSON.stringify({jsonrpc:'2.0', id:rpc.id, result}) + '\n\n');
  });
 });
 await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
 t.after(() => { stream?.end(); srv.close(); });
 const r = await probeMcpServer({url: 'http://127.0.0.1:' + srv.address().port + '/sse', transport:'sse'});
 assert.equal(r.ok, true);
 assert.equal(r.tools[0].name, 'stream-tool');
 assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/list']);
});

test('external MCP for CLI guests follows the current active friend tier, even for a queued request', async t => {
 await import('../channels/cli/guest.ts');
 db.prepare("INSERT INTO cli_users(id,name,role,status,created) VALUES('fixture','Fixture','visitor','active',?)").run(new Date().toISOString());
 saveMcpServer({name:'guest-demo', audience:['guest'], command:'node'});
 t.after(() => removeMcpServer('guest-demo'));
 const task = {mode:'work', space_id:'guest', origin:JSON.stringify({cli:true, cliUser:'fixture', cliTier:'friend'})};
 assert.deepEqual(mcpServersFor(task, ['stdio']), []);
 db.exec("UPDATE cli_users SET role='friend' WHERE id='fixture'");
 assert.deepEqual(mcpServersFor(task, ['stdio']).map(s => s.name), ['guest-demo']);
 db.exec("UPDATE cli_users SET status='disabled' WHERE id='fixture'");
 assert.deepEqual(mcpServersFor(task, ['stdio']), []);
});

test('URL services from files and extensions cannot be injected through a stdio-only harness', async t => {
 const {extensions} = await import('../core/extensions.ts');
 const path = join(dataDir, 'mcp.json');
 writeFileSync(path, JSON.stringify({servers:{remote:{type:'stdio', url:'https://mcp.example/mcp'}}}));
 const fixture = {name:'fixture', mcpServers: () => [{name:'stream', transport:'stdio', url:'https://mcp.example/sse'}]};
 extensions.push(fixture);
 invalidateMcpCache();
 t.after(() => {
  extensions.splice(extensions.indexOf(fixture), 1);
  rmSync(path);
  invalidateMcpCache();
 });
 const task = {mode:'work', space_id:'private', origin:'{"isOwner":true}'};
 assert.deepEqual(mcpServersFor(task, ['stdio']), []);
 assert.deepEqual(mcpServersFor(task, ['http']).map(s => s.name), ['remote']);
 assert.deepEqual(mcpServersFor(task, ['sse']).map(s => s.name), ['stream']);
 assert.deepEqual(listMcpServers().servers.map(s => s.transport), ['http','sse']);
});

test('REST creation, edits and import protect the existing target, scope, state and masked credentials', async t => {
 const app = Fastify();
 app.addHook('onRequest', async req => {
  setActor(req, {userId: 'owner', displayName:'Owner', role:'owner', spaces:['private'], isOwner:true});
 });
 mcpRoutes(app);
 t.after(() => app.close());
 const send = (method, url, payload) => app.inject({method, url: '/api/mcp' + url, payload});
 const url = 'https://service.example/mcp';
 const cfg = {name:'audit', url, audience:['owner'], spaces:['private'], headers:{Authorization:'Bearer fixture'}};
 assert.equal((await send('POST','',cfg)).statusCode, 200);
 assert.equal((await send('POST','',{...cfg, name:'AUDIT', disabled:true})).statusCode, 409);
 assert.equal((await send('PUT','/missing',cfg)).statusCode, 404);
 const actor = {space_id:'private',mode:'work',origin:'{"isOwner":true}'};
 const service = () => mcpServersFor(actor).find(m => m.name === cfg.name);
 assert.equal(service().headers.Authorization, cfg.headers.Authorization);
 const replacement = {url, audience:['guest'], spaces:[], replaceSecrets:true, removeHeaderKeys:['Authorization'], label:'New'};
 const parsed = {mcpServers:{audit:replacement, docs:{url, disabled:true}}};
 const defaults = await send('POST','/import',{json: parsed, audience:['guest']});
 assert.deepEqual(defaults.json().imported, ['docs']);
 assert.equal(defaults.json().skipped[0].name,'audit');
 assert.equal(defaults.json().servers.find(s=>s.name==='docs').enabled,false);
 const data = (await send('POST','/import',{json:parsed, overwrite:true, audience:['guest']})).json();
 const audit = data.servers.find(s=>s.name==='audit');
 assert.equal(audit.label, 'New');
 assert.deepEqual(audit.spaces,['private']);
 assert.deepEqual(audit.audience,['owner']);
 assert.equal(service().headers.Authorization, cfg.headers.Authorization);
 assert.equal(JSON.stringify(data).includes(cfg.headers.Authorization), false);
 const nextUrl = url + '-changed';
 const changed = (await send('POST','/import',{json:{mcpServers:{audit:{url:nextUrl, confirmReset:true}}}, overwrite:true})).json();
 assert.equal(changed.skipped.length,1);
 assert.equal((await send('PUT','/audit',{url:nextUrl})).statusCode,409);
 assert.equal(service().url,url);
 assert.equal((await send('PUT','/audit',{url:nextUrl, confirmReset:true})).statusCode,200);
 assert.equal(service().url,nextUrl);
 assert.equal(service().headers.Authorization,undefined);
 removeMcpServer('audit');
 removeMcpServer('docs');
});

test('MCP editor explains CLI audience, credential reset and each import result in both locales', async t => {
 const {getLanguage, setLanguage, selectLanguage} = await import('../web/i18n.ts');
 const original = getLanguage();
 t.after(() => setLanguage(original));
 const {AUDIENCE_LABEL, describeImport, willResetCredentials} = await import('../web/lib/mcp-editor.ts');
 selectLanguage('zh-CN');
 assert.equal(AUDIENCE_LABEL.guest, 'CLI 成员');
 const command = {command:'node',args:['a'],headerKeys:[],envKeys:['AUTH']};
 assert.equal(willResetCredentials(command,{command:'node',args:['a']}), false);
 assert.equal(willResetCredentials(command,{command:'node',args:['b']}), true);
 const outcome = {
  imported:['new'], updated:['old'], skipped:[{name:'other',reason:'原服务保留'}],
  servers:[{name:'new',enabled:false},{name:'old',enabled:true}],
 };
 const rows = describeImport(outcome);
 assert.deepEqual(rows.map(r=>r.name), ['new','old','other']);
 assert.ok(rows[0].status.includes('已停用'));
 assert.ok(rows[1].status.includes('已更新'));
 assert.ok(rows[2].skipped && rows[2].status.includes('原服务保留'));
 selectLanguage('en');
 assert.equal(AUDIENCE_LABEL.guest, 'CLI members');
 assert.deepEqual(describeImport(outcome).map(r => r.status), ['Added · Disabled', 'Updated', 'Skipped · 原服务保留']);
});

test('MCP grants intersect origin, audience, space and transport across file, managed and extension servers', async t => {
 const {extensions} = await import('../core/extensions.ts');
 const {hookOrigin} = await import('../core/access/who.ts');
 const conn = hookOrigin('desk',{id:'device'},'item','lab');
 const task = (origin, space_id='lab') => ({space_id,mode:'qa',origin:JSON.stringify(origin)});
 const names = (origin,space='lab',transports=['http']) => mcpServersFor(task(origin,space), transports).map(s=>s.name).sort();
 const url = 'https://service.example/mcp';
 const audience = ['member'];
 const legacy = {url, audience};
 const allow = {...legacy, sources:['hook:desk:lab'], spaces:['lab']};
 const file = join(dataDir,'mcp.json');
 writeFileSync(file, JSON.stringify({servers:{
  general:legacy, file:allow, chat:{...legacy, sources:['chat']}, invalid:{...legacy,sources:[]},
  broken:{...allow,spaces:'lab'}, private:{...allow,headers:{Authorization:'${secret:example}'}},
 }}));
 const plugin = {name:'desk', mcpServers:()=>[
  {...legacy,name:'other'}, {...allow,name:'extension'}, {...allow,name:'invalid'},
  {...allow,name:'empty',sources:['hook:desk:lab','*']}, {...allow,name:'upper',sources:['hook:Desk-lab']},
 ]};
 extensions.push(plugin);
 invalidateMcpCache();
 t.after(()=>{
  extensions.splice(extensions.indexOf(plugin),1);
  rmSync(file);
  for(const name of ['managed','old','portal']) removeMcpServer(name);
  invalidateMcpCache();
 });
 const owner = {task:{mode:'work',approved:'yes',space_id:'private',origin:'{"isOwner":true}'}};
 await mcpAction(owner,{op:'save', name:'managed', ...allow});
 saveMcpServer({name:'old',...legacy});
 saveMcpServer({name:'portal',...legacy,sources:['web']});
 assert.deepEqual(names(conn),['extension','file','managed']);
 assert.deepEqual(names(hookOrigin('desk',{id:'device'},'item')),[]);
 assert.deepEqual(names({...conn,hookConnection:'lab2'}),[]);
 assert.deepEqual(names(conn,'remote'),[]);
 assert.deepEqual(names(conn,'lab',['stdio']),[]);
 assert.deepEqual(names({platform:'web',userId:'member'}),['general','old','other','portal']);
 assert.deepEqual(names({platform:'im',senderId:'u'}),['chat','general','old','other']);
 assert.deepEqual(names({platform:'im',senderId:'u',implicit:true}),[]);
 assert.deepEqual(names({platform:'im',senderId:'u',hook:'desk-lab'}),[]);
 for (const extra of [{hook:null},{hookConnection:null},{hookConnection:''},{hook:'desk:lab',hookConnection:undefined},{test:true},{senderType:'user'},{isOwner:true},{cli:true},{implicit:true},{messageId:''}]) {
  assert.deepEqual(names({...conn,...extra}),[]);
 }
 assert.deepEqual(mcpServersFor({...task(conn),origin:'{invalid'}),[]);
 assert.deepEqual(mcpServersFor({...task(conn),mode:'distill'}),[]);
 assert.equal(listMcpServers().servers.find(s=>s.name==='invalid').enabled,false);
 for (const sources of [[],['hook'],['hook:*'],null,'hook:desk:lab',['hook:desk:lab','other']]) {
  assert.throws(()=>saveMcpServer({...allow,name:'bad',sources}), /MCP 请求来源/);
 }
 assert.throws(()=>saveMcpServer({...allow,name:'bad',audience:['owner']}), /MCP 请求来源/);
 assert.throws(()=>saveMcpServer({...allow,name:'bad',headers:{Authorization:'${secret:example}'}}),/仅限本人/);
 // Re-evaluate on resume. Keep previously selected scopes if only the label is edited.
 saveMcpServer({name:'managed',label:'New label'});
 assert.deepEqual(names(conn),['extension','file','managed']);
 saveMcpServer({name:'managed',sources:['hook:desk:remote']});
 assert.deepEqual(names(conn),['extension','file']);
 assert.deepEqual(names({...conn,hookConnection:'remote'}),['managed']);
 plugin.mcpServers=()=>[];
 assert.deepEqual(names(conn),['file']);
});

test('MCP import needs explicit webhook consent and cannot widen existing source grants',async t=>{
 const {languageHooks}=await import('../core/api/languages.ts');
 const app=Fastify();
 languageHooks(app);
 app.setErrorHandler((err,req,reply)=>reply.code(err.statusCode||500).send({error:err.message}));
 app.addHook('onRequest',async req=>setActor(req,{userId:'owner',displayName:'Owner',role:'owner',spaces:['private'],isOwner:true}));
 mcpRoutes(app);
 t.after(async()=>{await app.close(); removeMcpServer('imported'); removeMcpServer('existing');});
 const post=async (path,payload,locale='en')=>app.inject({
  method:'POST',url:'/api/mcp'+path,headers:{'accept-language':locale},payload,
 });
 const def={command:'node',name:'imported',audience:['member'],sources:['hook:desk']};
 const raw=await post('/import',def);
 assert.equal(raw.json().skipped[0].code,'MCP_HOOK_IMPORT');
 const json={servers:{imported:def}};
 for(const lang of ['en','zh-CN']){
  const bad=await post('',{...def,sources:['hook:*']},lang);
  assert.equal(bad.statusCode,400);
  assert.equal(bad.json().code,'MCP_SOURCE_INVALID');
  assert.equal(/\p{Script=Han}/u.test(bad.json().error),lang==='zh-CN');
 }
 const saved=await post('/import',{json,sources:['hook:desk']});
 assert.deepEqual(saved.json().imported,['imported']);
 saveMcpServer({name:'existing',command:'node',audience:['member']});
 const updated=await post('/import',{
  json:{servers:{imported:{...def,sources:['web']},existing:def}},sources:['hook:other'],overwrite:true,
 });
 const servers=updated.json().servers;
 assert.deepEqual(servers.find(s=>s.name==='imported').sources,['hook:desk']);
 const {hookOrigin}=await import('../core/access/who.ts');
 const receivers=origin=>mcpServersFor({origin,space_id:'private',mode:'qa'}).map(s=>s.name);
 assert.deepEqual(receivers(hookOrigin('desk',{id:'source'},'event')),['imported']);
 assert.deepEqual(receivers(hookOrigin('desk',{id:'source'},'event','east')),[]);
 assert.equal(servers.find(s=>s.name==='existing').sources,undefined);
});
