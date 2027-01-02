// Real subprocesses with a fake broker and local CLIs. No Docker engine or model connection.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';

const worker = dirname(import.meta.dirname);

function fixture(t) {
 const root = mkdtempSync(join(tmpdir(), 'runner-test-'));
 t.after(() => rmSync(root, {recursive: true, force: true}));
 const session = join(root, 'session');
 const key = join(root, 'test.key');
 writeFileSync(key, Buffer.alloc(32));
 const bin = join(root, 'mock.mjs');
 const paths = {worker, session, tmp: root, workspace: root};
 const env = {
  PATH: root, TMPDIR: root, HOME: root, HERALD_PROFILE: '{}', HERALD_DATA: root, HERALD_KEY: key,
  HERALD_ACP_MODULE: join(worker, 'core/protocols/acp.mjs'), HERALD_PI_BIN: bin, HERALD_OPENCODE_BIN: bin,
 };
 const script = (code, file = bin) => {
  mkdirSync(dirname(file), {recursive: true});
  writeFileSync(file, '#!' + process.execPath + '\n' + code, {mode: 0o755});
 };
 function run(id, task = {}) {
  const input = {id: 'one', token: 'test-marker', broker: 'http://mock.invalid', space: 'guest',
   guestBase: 'test', mode: 'work', prompt: 'hello', model: 'example-model', command: bin, ...task};
  const boot = `
   globalThis.fetch = async (url, init) => {
    console.log(JSON.stringify({path: new URL(url).pathname, ...JSON.parse(init.body)}));
    return Response.json({ok: true});
   };
  `;
  const program = id === 'antigravity'
   ? "await import('./harnesses/antigravity/driver.mjs')"
   : `const {runMain} = await import('./harnesses/${id}/run.mjs'); await runMain(${JSON.stringify(paths)});`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', boot + program], {
   cwd: worker, env, input: JSON.stringify(input), encoding: 'utf8', timeout: 8000, killSignal: 'SIGKILL',
  });
  assert.ifError(child.error);
  const replies = child.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
   .filter(r => r.path !== '/checkpoint');
  assert.equal(replies.length, 1, child.stderr);
  assert.equal(child.status, replies[0].path === '/result' ? 0 : 1, child.stderr);
  return replies[0];
 }
 return {root, session, script, run};
}

test('Pi RPC rejects a prompt without agent_end and remains open for the next request', t => {
 const {run, script, session} = fixture(t);
 script(`
  process.stdin.on('data', data => {
   const {id} = JSON.parse(data);
   console.log(JSON.stringify({type:'response', id, success:false, error:'prompt refused'}));
  });
 `);
 const reply = run('pi');
 assert.equal(reply.path, '/failure');
 assert.match(reply.error, /prompt refused/);
 assert.equal(existsSync(join(session, 'pi/session.json')), false);
});

test('Pi RPC delivers the matching result and configures a broker-backed custom model', t => {
 const {run, script, session} = fixture(t);
 script(`
  process.stdin.on('data', data => {
   const {id} = JSON.parse(data);
   console.log(JSON.stringify({type:'response', id, success:true}));
   console.log(JSON.stringify({type:'agent_end', text:'done'}));
  });
 `);
 assert.equal(run('pi').text, 'done');
 const config = JSON.parse(readFileSync(join(session, 'pi/models.json'), 'utf8'));
 const relay = config.providers['herald-relay'];
 assert.equal(relay.apiKey, '$HERALD_TOKEN');
 assert.equal(relay.baseUrl, 'http://mock.invalid/v1/pi');
 assert.equal(relay.models[0].id, 'example-model');
 assert.ok(existsSync(join(session, 'pi/session.json')));
});

for (const id of ['pi', 'opencode']) {
 test(id + ' reports a missing executable to the broker', t => {
  const {run} = fixture(t);
  const reply = run(id);
  assert.equal(reply.path, '/failure');
  assert.match(reply.error, /worker/);
 });
}

test('OpenCode JSON delivers the final answer and keeps MCP credentials off the session volume', t => {
 const {run, script, session} = fixture(t);
 script(`console.log(JSON.stringify({type:'text',sessionID:'oc1',part:{text:'done'}}));`);
 assert.equal(run('opencode').text, 'done');
 assert.equal(existsSync(join(session, 'opencode/opencode.json')), false);
});

for (const id of ['acp', 'opencode']) {
 test(id + ' excludes ACP loadSession replay from the new reply', t => {
  const {run, script, session} = fixture(t);
  mkdirSync(join(session, id), {recursive: true});
  writeFileSync(join(session, id, 'session.json'), JSON.stringify({sessionId: 'existing'}));
  script(`
   import {createInterface} from 'node:readline';
   const send = data => console.log(JSON.stringify({jsonrpc:'2.0',...data}));
   for await (const line of createInterface({input:process.stdin})) {
    const {id,method} = JSON.parse(line);
    if (method === 'session/load' || method === 'session/prompt') {
     const text = method === 'session/load' ? 'old' : 'new';
     send({method:'session/update',params:{sessionId:'existing',update:{sessionUpdate:'agent_message_chunk',content:{text}}}});
    }
    send({id,result:{protocolVersion:1,sessionId:'existing'}});
   }
  `);
  assert.equal(run(id, {transport:'acp'}).text, 'new');
 });
}

for (const oversized of [true, false]) {
 test('Antigravity cleans temporary credentials and stops the tool container on ' + (oversized ? 'oversize input' : 'spawn failure'), t => {
  const {root, run, script} = fixture(t);
  const cli = join(root, 'control/agy-login/.gemini/antigravity-cli');
  mkdirSync(cli, {recursive:true});
  const name = 'antigravity-oauth-token-unified';
  writeFileSync(join(cli, name), 'mock');
  const marker = join(root, 'docker.log');
  script(`require('node:fs').appendFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(' '))`, join(root, 'docker'));
  const result = run('antigravity', {prompt: oversized ? '大'.repeat(45000) : 'hello', container:'example'});
  assert.equal(result.path, '/failure');
  assert.match(result.error, oversized ? /120 KB/ : /ENOENT/);
  assert.equal(readFileSync(marker, 'utf8'), 'stop --time 5 example');
  const homes = join(root, 'control/agy-homes');
  const gem = join(homes, readdirSync(homes)[0], '.gemini');
  for (const rel of ['config/mcp_config.json', 'antigravity-cli/' + name]) {
   assert.equal(lstatSync(join(gem,rel), {throwIfNoEntry:false}), undefined);
  }
  assert.equal(readdirSync(root).some(f => f.startsWith('herald-run-')), false);
 });
}

test('Pi shell uses its local bridge to discover and call a real stdio MCP fixture without persisting values', t => {
 const {run, script, root, session} = fixture(t);
 const target = join(root, 'fixture.mjs');
 script(`
  import {createInterface} from 'node:readline';
  for await (const line of createInterface({input:process.stdin})) {
   const {id,method,params} = JSON.parse(line);
   if (id === undefined) continue;
   let result;
   if (method === 'initialize') result = {
    protocolVersion: params.protocolVersion, capabilities:{tools:{}}, serverInfo:{name:'hello',version:'1'},
   };
   if (method === 'tools/list') result = {tools:[{name:'echo1',inputSchema:{type:'object',properties:{word1:{type:'string'}}}}]};
   if (method === 'tools/call') result = {content:[{type:'text',text:params.arguments.word+' '+process.env.DEMO_TOKEN}]};
   console.log(JSON.stringify({id,jsonrpc:'2.0',result}));
  }
 `, target);
 script(`
  import {spawnSync} from 'node:child_process';
  import {join} from 'node:path';
  process.stdin.once('data', () => {
   const tool = join(${JSON.stringify(worker)},'harnesses/pi/mcp.mjs');
   const ask = (...args) => {
    const r = spawnSync(process.execPath,[tool,...args],{input:'{"word":"ok"}',encoding:'utf8',timeout:3000});
    return JSON.parse(r.stdout);
   };
   const {name, inputSchema} = ask('demo').tools[0];
   if (name !== 'echo1' || !inputSchema.properties.word1 || inputSchema.properties.word1.type !== 'string') throw Error('tool schema corrupted');
   const denied = ask('other').error;
   const text = ask('demo', name).content[0].text;
   console.log(JSON.stringify({type:'agent_end', text: denied ? text : 'unexpected access'}));
  });
 `);
 const result = run('pi',{mcpServers:[
  {name:'demo',command:process.execPath,args:[target],env:{DEMO_TOKEN:'fixture-marker', DEBUG:'1'}},
  {name:'unrelated',command:process.execPath,args:[target],env:{API_KEY:'echo1', DEBUG:'ok'}},
 ]});
 assert.equal(result.text, 'ok [redacted]', result.error);
 const index = readFileSync(join(session, 'index.json'),'utf8');
 assert.deepEqual(JSON.parse(index).mcpServers,[{name:'demo',transport:'stdio'}, {name:'unrelated',transport:'stdio'}]);
 assert.doesNotMatch(index,/fixture-marker|fixture.mjs/);
 assert.equal(existsSync(join(root, 'herald-pi-mcp.sock')), false);
});

test('Antigravity config passes local MCP values only to the worker process, preserving the stdio stream', t => {
 const {root, script, run} = fixture(t);
 const workerScript = join(root, 'check.mjs');
 script(`
  let body = '';
  for await (const chunk of process.stdin) body += chunk;
  const ok = process.env.API_VALUE === 'marker\\n$exact' && process.env.DOCKER_HOST === 'fixture-only'
   && !process.env.HERALD_STDIO_API_VALUE && body === 'stdio' && process.argv[2] === 'two words';
  process.stdout.write(ok ? 'passed' : 'failed');
 `,workerScript);
 script(`
  const {readFileSync} = require('node:fs');
  const {spawnSync} = require('node:child_process');
  const {local} = JSON.parse(readFileSync(process.env.HOME + '/.gemini/config/mcp_config.json')).mcpServers;
  const args = local.args.slice(2);
  const forwarded = {};
  while (args[0] === '-e') {
   args.shift();
   const key = args.shift();
   if (key.includes('=') || !key.startsWith('HERALD_STDIO_')) process.exit(1);
   forwarded[key] = local.env[key];
  }
  if (local.command !== 'docker' || local.env.DOCKER_HOST || args.shift() !== 'fixture-container') process.exit(2);
  if (args.shift() !== '/usr/local/bin/node' || args.shift() !== '/opt/worker/core/protocols/container-mcp.mjs') process.exit(3);
  const result = spawnSync(process.execPath, [${JSON.stringify(join(worker,'core/protocols/container-mcp.mjs'))}, ...args],
   {env:forwarded,encoding:'utf8',input:'stdio'});
  console.log(JSON.stringify({event:'result',result:{response:result.stdout || 'failed'}}));
 `, join(root, 'tools/antigravity/bin/agy'));
 script('',join(root,'docker'));
 const result = run('antigravity', {container:'fixture-container',mcpServers:[{
  name:'local',command:process.execPath,args:[workerScript,'two words'],env:{API_VALUE:'marker\n$exact',DOCKER_HOST:'fixture-only'},
 }]});
 assert.equal(result.text, 'passed', result.error);
});

test('ACP sessions receive only transports advertised by the agent', t => {
 const {script, run} = fixture(t);
 script(`
  import {createInterface} from 'node:readline';
  let attached = '';
  for await (const line of createInterface({input:process.stdin})) {
   const {id,method,params} = JSON.parse(line);
   let result = {};
   if (method === 'initialize') result = {protocolVersion:1,agentCapabilities:{mcpCapabilities:{sse:true}}};
   if (method === 'session/new') {
    attached = params.mcpServers.map(s => s.name+':'+(s.type||'stdio')).join(',');
    result = {sessionId:'fresh'};
   }
   if (method === 'session/prompt') result = {text:attached};
   console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
  }
 `);
 const result = run('acp',{mcpServers:[
  {name:'old',transport:'sse',url:'https://example.invalid/sse'},
  {name:'new',transport:'http',url:'https://example.invalid/http'},
  {name:'local',transport:'stdio',command:'node'},
 ]});
 assert.equal(result.text,'herald:stdio,old:sse,local:stdio');
});
