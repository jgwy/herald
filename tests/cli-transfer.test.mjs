import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {randomBytes, createHash} from 'node:crypto';
import fs from 'node:fs';
import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';

const tmp = fs.mkdtempSync(join(tmpdir(), 'cli-transfer-'));
process.env.HERALD_DATA = join(tmp, 'data');
process.env.HERALD_KEY = join(tmp, 'key');
process.env.HERALD_PROFILE = JSON.stringify({agent:{name:'Demo'}, owner:{name:'Owner'}, extensions:[]});
fs.writeFileSync(process.env.HERALD_KEY, randomBytes(32), {mode:0o600});
const {db, now} = await import('../core/store.ts');
const {issueKey, ensureWorkspace, duBytes, capOf, MB} = await import('../channels/cli/accounts.ts');
const {fileRoutes} = await import('../channels/cli/files.ts');
const {requestRoutes} = await import('../channels/cli/requests.ts');
const app = Fastify();
fileRoutes(app);
let ask;
app.addHook('onRoute', route => {
 if (route.url === '/api/cli/ask') ask = route.handler;
});
requestRoutes(app);
after(async () => {
 await app.close();
 db.close();
 fs.rmSync(tmp, {recursive:true, force:true});
});

function fixture(id, role = 'friend') {
 db.prepare("INSERT OR IGNORE INTO cli_users(id,name,role,status,daily,created) VALUES(?,?,?,'active',100,?)")
  .run(id, id, role, now());
 const token = issueKey(id, 'local test');
 const base = ensureWorkspace({id, role});
 const put = (path, offset, total, payload) => app.inject({
  url:'/api/cli/upload?'+new URLSearchParams({path,offset,total}),
  method:'PUT', headers:{authorization:'Bearer '+token,'content-type':'application/octet-stream'}, payload,
 });
 return {base, put, headers: {authorization:'Bearer '+token}};
}

test('concurrent chunks reserve their full suffix and a stale account view cannot admit a new file', async () => {
 const {base, put} = fixture('quota');
 const cap = capOf({role:'friend'});
 let free = 30 * MB;
 let scans = 0;
 // Real files and locking, with a virtual baseline so this test needs only 10 MiB.
 const exec = cp.execFile;
 cp.execFile = (command, args, _opts, cb) => {
  assert.equal(command,'du');
  assert.equal(args[1],base);
  scans++;
  const used = fs.readdirSync(base).reduce((n, name) => n + fs.statSync(join(base,name)).size, cap-free);
  setImmediate(() => cb(null, String(args[0] === '-skA' ? used / 1024 : used) + '\t' + base));
 };
 syncBuiltinESMExports();
 try {
  assert.equal(await duBytes(base),cap-free);
  free = 12 * MB;
  const paths = ['a','b'];
  const start = await Promise.all(paths.map(path => put(path,0,10 * MB,Buffer.alloc(8 * MB))));
  assert.deepEqual(start.map(r => r.statusCode).sort(), [200,507]);
  const path = paths[start.findIndex(r => r.statusCode === 200)];
  // The first 8 MiB alone would leave room for 3 MiB. The promised last 2 MiB must also count.
  assert.equal((await put('extra',0,3 * MB,Buffer.from('x'))).statusCode,507);
  assert.equal((await put(path,0,10 * MB,Buffer.from('x'))).statusCode,409);
  const before = scans;
  assert.equal((await put(path,8 * MB,10 * MB,Buffer.alloc(2 * MB))).statusCode,200);
  assert.equal(scans,before,'a reserved continuation should not rerun du');
  assert.equal(fs.statSync(join(base,path)).size,10 * MB);
  fs.writeFileSync(join(base,'old.part'),Buffer.alloc(MB));
  assert.equal((await put('old',MB,3 * MB,Buffer.alloc(2 * MB))).statusCode,507);
  assert.equal((await put('old',MB,2 * MB,Buffer.alloc(MB))).statusCode,200);
 } finally {
  cp.execFile = exec;
  syncBuiltinESMExports();
 }
});

test('short writes are completed before publishing, stalled writes cannot replace a previous file', async () => {
 const {base, put} = fixture('owner','owner');
 const path = join(base,'sample');
 const body = Buffer.from('entire input');
 const write = fs.writeSync;
 let stalled = false;
 fs.writeSync = (fd, buffer, offset, length) => {
  if (fd < 3 || !Buffer.isBuffer(buffer)) return write(fd, buffer, offset, length);
  if (stalled && offset > 0) return 0;
  return write(fd, buffer, offset || 0, Math.min(4, length ?? buffer.length));
 };
 syncBuiltinESMExports();
 try {
  const result = await put('sample',0,body.length,body);
  assert.equal(result.statusCode,200);
  assert.deepEqual(fs.readFileSync(path),body);
  assert.equal(result.json().sha256,createHash('sha256').update(body).digest('hex'));
  stalled = true;
  const updated = Buffer.from('replacement');
  assert.equal((await put('sample',0,updated.length,updated)).statusCode,503);
  assert.deepEqual(fs.readFileSync(path),body);
  assert.equal(fs.statSync(path+'.part').size,4);
  stalled = false;
  assert.equal((await put('sample',4,updated.length,updated.subarray(4))).statusCode,200);
  assert.deepEqual(fs.readFileSync(path),updated);
 } finally {
  fs.writeSync = write;
  syncBuiltinESMExports();
 }
});

test('status <id> --json prints one complete snapshot from the task route, including progress', async () => {
 const xdg = join(tmp,'xdg');
 const dir = join(xdg,'herald');
 fs.mkdirSync(dir,{recursive:true});
 fs.writeFileSync(join(dir,'config.json'), JSON.stringify({key:'test-only', role:'owner'}));
 const id = '12345678';
 const ts = now();
 const token = issueKey('owner','test');
 const origin = JSON.stringify({cli:true,cliUser:'owner',platform:'dashboard'});
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,origin,status,mode,created,updated) VALUES(?,'private','sample','text',?,'running','work',?,?)")
  .run(id,origin,ts,ts);
 db.prepare("INSERT INTO events(space_id,task_id,kind,message,created) VALUES('private',?,'cli_message','progress',?)").run(id,ts);

 async function run(args, code) {
  const response = await app.inject({url:'/api/cli/tasks/'+id,headers:{authorization:'Bearer '+token}});
  assert.equal(response.statusCode,200);
  const input = response.json();
  assert.equal(input.messages[0].text,'progress');
  const before = `
  const task = JSON.parse((await import('node:fs')).readFileSync(0,'utf8'));
  globalThis.fetch = async url => {
   const path = new URL(url).pathname;
   if (path === '/cli/version') return Response.json({latest:true});
   if (path === '/api/cli/client') return Response.json({id:'owner',role:'owner'});
   if (path === '/api/cli/tasks/'+task.id) return Response.json(task);
   throw Error('Unexpected endpoint: ' + path);
  };
  await import('./channels/cli/herald.mjs');
 `;
  const result = cp.spawnSync(process.execPath,['--input-type=module','-e',before,'channels/cli/herald.mjs','status',input.id,'--json',...args],
   {input:response.body,encoding:'utf8', timeout:5000, env:{HERALD_LANG:'en',XDG_CONFIG_HOME:xdg,PATH:process.env.PATH}});
  assert.equal(result.status,code,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),code === 124 ? {...input, timedOut:true} : input);
 }
 await run([],0);
 await run(['--timeout','0.02'],124);
 db.prepare("UPDATE tasks SET status='complete', result=? WHERE id=?").run('done'.repeat(30000),id);
 await run(['-t','1'],0);
 db.prepare("UPDATE tasks SET status='blocked', error='stopped' WHERE id=?").run(id);
 await run(['-t','1'],1);
});

test('visitor can follow and cancel only their own tasks via Fastify route templates', async () => {
 const {headers} = fixture('reader','visitor');
 const peer = fixture('peer','visitor');
 const id = 'a0000000';
 const origin = JSON.stringify({cli:true,cliUser:'reader',platform:'cli'});
 db.prepare("INSERT INTO tasks(id,space_id,title,prompt,origin,status,mode,created,updated) VALUES(?,'guest','request','text',?,'queued','work',?,?)")
  .run(id,origin,now(),now());
 const url = '/api/cli/tasks/'+id;
 assert.equal((await app.inject({url,headers:peer.headers})).statusCode,404);
 assert.equal((await app.inject({method:'POST',url:url+'/cancel',headers:peer.headers})).statusCode,404);
 assert.equal((await app.inject({url,headers})).json().status,'queued');
 assert.equal((await app.inject({method:'POST',url:url+'/cancel',headers})).statusCode,200);
 assert.equal((await app.inject({url,headers})).json().status,'cancelled');
 assert.equal((await app.inject({url:'/api/cli/files',headers})).statusCode,403);
});

test('removing partial uploads by either spelling releases both disk and remaining reservation', async () => {
 const {committedBytes} = await import('../channels/cli/quota.ts');
 const {base, put, headers} = fixture('remove');
 const remove = path => app.inject({method:'DELETE',url:'/api/cli/files?path='+path,headers});
 const initial = await committedBytes(base);
 for (const name of ['sample','sample.part']) {
  assert.equal((await put('sample',0,MB,Buffer.from('data'))).statusCode,200);
  assert.ok(await committedBytes(base) >= initial + MB - 4);
  assert.equal((await remove(name)).statusCode,200);
  assert.ok(!fs.existsSync(join(base,'sample.part')));
  assert.ok(await committedBytes(base) < initial + 1024);
  assert.equal((await remove(name)).statusCode,404);
 }
 fs.writeFileSync(join(base,'sample'),'previous');
 assert.equal((await put('sample',0,MB,Buffer.from('data'))).statusCode,200);
 assert.equal((await remove('sample.part')).statusCode,200);
 assert.equal(fs.readFileSync(join(base,'sample'),'utf8'),'previous');
});

test('FIFO and directory upload targets are rejected before opening or publishing', async () => {
 const {base, put} = fixture('owner','owner');
 const fifo = join(base,'pipe.part');
 cp.execFileSync('mkfifo',[fifo]);
 fs.mkdirSync(join(base,'folder'));
 // A regression cannot block this test waiting for the FIFO's read end.
 const reader = fs.openSync(fifo,fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
 try {
  assert.equal((await put('pipe',0,1,Buffer.from('x'))).statusCode,403);
  assert.equal((await put('folder',0,1,Buffer.from('x'))).statusCode,403);
  assert.ok(!fs.existsSync(join(base,'folder.part')));
 } finally {
  fs.closeSync(reader);
 }
});

test('CLI reconciles a complete partial, refuses an oversized partial and bounds 409 retries', () => {
 const xdg = join(tmp,'resume');
 fs.mkdirSync(join(xdg,'herald'),{recursive:true});
 fs.writeFileSync(join(xdg,'herald','config.json'), JSON.stringify({key:'local',role:'owner'}));
 const src = join(tmp,'payload');
 fs.writeFileSync(src,'correct');
 const simulate = `
  import assert from 'node:assert/strict';
  import {createHash} from 'node:crypto';
  const mode = process.env.CASE;
  let puts = 0;
  globalThis.fetch = async (url, opts={}) => {
   const {pathname,searchParams} = new URL(url);
   if (pathname === '/cli/version') return Response.json({latest:true});
   if (pathname === '/api/cli/client') return Response.json({id:'owner',role:'owner'});
   assert.equal(pathname,'/api/cli/upload');
   if (opts.method !== 'PUT') return Response.json({partial:mode === 'stall' ? 0 : mode === 'large' ? 8 : 7});
   if (++puts > 5) process.exit(99);
   if (mode !== 'equal' || puts === 1) return Response.json({}, {status:409});
   assert.equal(searchParams.get('offset'),'7');
   assert.equal(opts.body.length,0);
   return Response.json({path:'payload',sha256:createHash('sha256').update('correct').digest('hex')});
  };
  await import('./channels/cli/herald.mjs');
 `;
 for (const mode of ['equal','large','stall']) {
  const result = cp.spawnSync(process.execPath,['--input-type=module','-e',simulate,'channels/cli/herald.mjs','put',src],
   {timeout:5000,encoding:'utf8',env:{HERALD_LANG:'en',XDG_CONFIG_HOME:xdg,CASE:mode,PATH:process.env.PATH}});
  assert.equal(result.status,mode === 'equal' ? 0 : 1,result.stderr);
  if (mode === 'equal') assert.match(result.stdout,/resumed/);
  else assert.match(result.stderr,mode === 'large' ? /larger than/ : /no progress/);
 }
});

test('file ranges require the validator of the open file, including after same-size replacement',async()=>{
 const {base,headers}=fixture('download');
 const get=extra=>app.inject({url:'/api/cli/files?path=report',headers:{...headers,...extra}});
 fs.writeFileSync(join(base,'report'),'abcdef');
 const full=await get();
 assert.equal(full.statusCode,200);
 assert.match(full.headers.etag,/^"[a-f0-9]{64}"$/);
 const range={range:'bytes=3-','if-range':full.headers.etag};
 const tail=await get(range);
 assert.equal(tail.statusCode,206);
 assert.equal(tail.body,'def');
 assert.equal(tail.headers.etag,full.headers.etag);
 assert.equal(tail.headers['content-range'],'bytes 3-5/6');
 assert.equal((await get({range:'bytes=3-'})).statusCode,200);
 fs.writeFileSync(join(base,'replacement'),'123456');
 fs.renameSync(join(base,'replacement'),join(base,'report'));
 const changed=await get(range);
 assert.equal(changed.statusCode,200);
 assert.notEqual(changed.headers.etag,full.headers.etag);
 assert.equal(changed.body,'123456');
});

test('get only appends a verified suffix of the same download and never publishes a short response',()=>{
 const xdg=join(tmp,'download-cli'),dir=join(xdg,'herald'),out=join(xdg,'report');
 fs.mkdirSync(dir,{recursive:true});
 fs.writeFileSync(out,'existing');
 const script=`
  const {account,reply}=JSON.parse(process.env.SCENARIO);
  globalThis.fetch=async(url,opts)=>{
   const path=new URL(url).pathname;
   if(path==='/cli/version')return Response.json({latest:true});
   if(path==='/api/cli/client'||path==='/api/cli/me')return Response.json({id:account,role:'friend'});
   if(path!=='/api/cli/files')process.exit(99);
   const h=new Headers(opts.headers);
   console.log(JSON.stringify([h.get('range'),h.get('if-range')]));
   return new Response(reply.body,reply);
  };
  await import('./channels/cli/herald.mjs');
 `;
 const tag='"'+'a'.repeat(64)+'"';
 const full={body:'123456',headers:{etag:tag,'content-length':'6'}};
 const partial={status:206,body:'def',headers:{etag:tag,'content-range':'bytes 3-5/6','content-length':'3'}};
 function run(reply,{account='user-a',remote='private/report',server='http://127.0.0.1:18760',fail=false,resume=false}={}){
  fs.writeFileSync(join(dir,'config.json'),JSON.stringify({key:'fixture-only',server,role:'friend'}));
  const result=cp.spawnSync(process.execPath,['--input-type=module','-e',script,'channels/cli/herald.mjs','get',remote,'-o',out],
   {timeout:5000,encoding:'utf8',env:{HERALD_LANG:'en',XDG_CONFIG_HOME:xdg,PATH:process.env.PATH,SCENARIO:JSON.stringify({account,reply})}});
  assert.equal(result.status,fail?1:0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.split('\n')[0]),resume?['bytes=3-',tag]:[null,null]);
 }
 const interrupt=()=>run({...full,body:'abc'},{fail:true});
 fs.writeFileSync(out+'.part','unrelated');
 interrupt();
 assert.equal(fs.readFileSync(out,'utf8'),'existing');
 const meta=join(dir,fs.readdirSync(dir).find(name=>name.startsWith('download-')));
 assert.doesNotMatch(fs.readFileSync(meta,'utf8'),/user-a|private|fixture-only|127\.0\.0\.1/);
 for(const bad of [{'content-range':'bytes 2-4/6'},{'content-range':'bytes 3-5/7'},{etag:'"other"'},{'content-length':'2'}]){
  run({...partial,headers:{...partial.headers,...bad}},{fail:true,resume:true});
  assert.equal(fs.readFileSync(out+'.part','utf8'),'abc');
  assert.equal(fs.readFileSync(out,'utf8'),'existing');
 }
 run(partial,{resume:true});
 assert.equal(fs.readFileSync(out,'utf8'),'abcdef');
 assert.ok(!fs.existsSync(meta));
 for(const opts of [{remote:'other/report'},{account:'user-b'},{server:'https://example.invalid'},{resume:true}]){
  interrupt();
  run(full,opts);
  assert.equal(fs.readFileSync(out,'utf8'),'123456');
 }
 interrupt();
 fs.writeFileSync(out+'.new','xyz');
 fs.renameSync(out+'.new',out+'.part');
 run(full);
 run({body:'abc',headers:{'content-length':'6'}},{fail:true});
 run(full);
 assert.equal(fs.readFileSync(out,'utf8'),'123456');
});

test('inline visitor files obey the decoded byte limit, and unknown continuations create no inbox', async () => {
 const {base, headers, put} = fixture('inline','visitor');
 const url = '/api/cli/ask';
 const first = {name:'tiny.txt',data:Buffer.from('tiny').toString('base64')};
 const rejected = await app.inject({url,method:'POST',headers,payload:{prompt:'test',continue:'missing',files:[first]}});
 assert.equal(rejected.statusCode,404);
 assert.equal(fs.existsSync(join(base,'inbox')),false);

 const bytes = 50 * MB + 1;
 assert.equal((await put('inbox/large.bin',0,bytes,Buffer.from('a'))).statusCode,413);
 // Exercise the registered handler directly to avoid duplicating a 67 MiB base64 string in JSON.
 const tooLarge = {name:'large.bin',data:'A'.repeat(4 * bytes / 3)};
 await assert.rejects(ask({url,headers,body:{prompt:'test',files:[first,tooLarge]}}),{statusCode:413});
 assert.equal(fs.existsSync(join(base,'inbox')),false);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM tasks WHERE json_extract(origin,'$.cliUser')='inline'").get().n,0);
});

test('continuations stay in their original workspace and ambiguous prefixes cannot select a task', async () => {
 const {quiescent} = await import('../core/tasks/scheduler.ts');
 const {workspaceOf} = await import('../core/container/files.ts');
 const {headers,base} = fixture('owner','owner');
 const submit = payload => app.inject({url:'/api/cli/ask',method:'POST',headers,payload:{prompt:'check',test:true,...payload}});
 const insert = db.prepare("INSERT INTO tasks(id,space_id,title,prompt,origin,status,mode,created,updated,session_key) VALUES(?,'lab','test','text',?,'paused','work',?,?,'lab-session')");
 db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES('lab','lab','company',?)").run(now());
 const origin = JSON.stringify({platform:'dashboard',cli:true,cliUser:'owner',test:true});
 for (const suffix of ['-aaaa','-bbbb']) insert.run('ab123456'+suffix,origin,now(),now());
 for (const [id,code] of [['ab123456',409],['ab1234%',400],['ab1234_',400]]) {
  const url = '/api/cli/tasks/'+encodeURIComponent(id);
  assert.equal((await app.inject({url,headers})).statusCode, code);
  assert.equal((await app.inject({url:url+'/cancel',method:'POST',headers})).statusCode, code);
  assert.equal((await submit({continue:id})).statusCode,code);
 }
 assert.equal(db.prepare("SELECT count(*) n FROM tasks WHERE session_key='lab-session' AND status='paused'").get().n,2);
 const id = 'ab123456-aaaa';
 assert.equal((await submit({executor:'undefined-runner'})).statusCode,400);
 assert.equal((await submit({uploaded:Array(51).fill('missing')})).statusCode,400);
 assert.equal((await submit({continue:id,space:'private'})).statusCode,409);
 const plan = await app.inject({url:'/api/cli/ask/prepare',method:'POST',headers,payload:{continue:id}});
 assert.deepEqual(plan.json(),{space:'lab',previousId:id});
 const path = 'inbox/report.pdf';
 fs.mkdirSync(join(base,'inbox'),{recursive:true});
 fs.writeFileSync(join(base,path),'private');
 assert.equal((await submit({continue:id,uploaded:[path]})).statusCode,409);
 const put = await app.inject({url:'/api/cli/upload?space=lab&path='+path+'&total=3&offset=0',method:'PUT',
  headers:{...headers,'content-type':'application/octet-stream'},payload:Buffer.from('lab')});
 assert.equal(put.statusCode,200);
 await quiescent(async () => {
  const res = await submit({continue:id,uploadSpace:'lab',uploaded:[put.json().path]});
  assert.equal(res.statusCode,200);
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(res.json().id);
  assert.equal(task.space_id,'lab');
  assert.equal(task.session_key,'lab-session');
  assert.equal(fs.readFileSync(join(workspaceOf(task),path),'utf8'),'lab');
  assert.equal(fs.readFileSync(join(base,path),'utf8'),'private');
  await new Promise(setImmediate);
 });
 assert.equal((await app.inject({url:'/api/cli/tasks/'+id+'/cancel',method:'POST',headers})).json().status,'cancelled');
});

test('CLI rejects incomplete attachment sets before upload, stops for paused tasks and enforces the polling deadline', () => {
 const xdg = join(tmp,'check-cli');
 const dir = join(xdg,'herald');
 fs.mkdirSync(dir,{recursive:true});
 fs.writeFileSync(join(dir,'config.json'),JSON.stringify({key:'test-only',role:'owner'}));
 const script = `
  globalThis.fetch = async (url, opts) => {
   const path = new URL(url).pathname;
   if (path === '/cli/version') return Response.json({latest:true});
   if (path === '/api/cli/client') return Response.json({id:'owner',role:'owner'});
   if (path !== '/api/cli/tasks/ab123456') process.exit(99);
   if (process.env.MODE === 'retry') return new Response('',{status:429,headers:{'retry-after':'30'}});
   if (process.env.MODE === 'slow') return new Promise((_, reject) => {
    const timer = setTimeout(() => process.exit(99),1500);
    opts.signal.addEventListener('abort', () => { clearTimeout(timer); reject(opts.signal.reason); });
   });
   return Response.json({id:'ab123456-aaaa',status:process.env.MODE});
  };
  await import('./channels/cli/herald.mjs');
 `;
 function run(mode, args, code) {
  const r = cp.spawnSync(process.execPath,['--input-type=module','-e',script,'channels/cli/herald.mjs',...args],
   {encoding:'utf8',timeout:4000,env:{HERALD_LANG:'en',XDG_CONFIG_HOME:xdg,PATH:process.env.PATH,MODE:mode}});
  assert.equal(r.status,code,r.stderr);
  return r.stdout+r.stderr;
 }
 for (const d of ['a','b','many','empty']) fs.mkdirSync(join(xdg,d));
 for (const d of ['a','b']) fs.writeFileSync(join(xdg,d,'report.pdf'),'one');
 for (let i=0;i<51;i++) fs.writeFileSync(join(xdg,'many',String(i)),'x');
 assert.match(run('', ['ask','test','-f',join(xdg,'empty')],1),/No uploadable/);
 assert.match(run('', ['ask','test','-f',join(xdg,'many')],1),/At most 50/);
 assert.match(run('', ['ask','test','-f',join(xdg,'a','report.pdf'),'-f',join(xdg,'b','report.pdf')],1),/Duplicate upload/);
 assert.match(run('paused',['status','ab123456'],1),/cancel ab123456-aaaa/);
 assert.match(run('blocked',['status','ab123456'],1),/ask -c ab123456-aaaa/);
 for (const mode of ['slow','retry']) assert.match(run(mode,['status','ab123456','-t','0.08'],124),/Timed out/);
 assert.deepEqual(JSON.parse(run('slow',['status','ab123456','--json','-t','0.08'],124)),
  {id:'ab123456', status:'unknown', timedOut:true});
});

test('a full guest can delete but cannot publish files, resume a partial, or attach data until usage falls',async()=>{
 const {base,put,headers}=fixture('storage-full');
 const limit=10*1024**3;
 for(const role of ['guest','friend']) assert.equal(capOf({role}),limit);
 assert.equal(capOf({role:'visitor'}),1024**3);
 // Use a sparse file so the real usage probe sees an over-limit workspace on either platform.
 fs.writeFileSync(join(base,'existing'),'');
 fs.truncateSync(join(base,'existing'),limit+1);
 fs.writeFileSync(join(base,'upload.part'),'abc');
 const remove=path=>app.inject({method:'DELETE',url:'/api/cli/files?path='+path,headers});
 assert.equal((await put('new',0,1,Buffer.from('x'))).statusCode,507);
 assert.equal((await put('empty',0,0,Buffer.alloc(0))).statusCode,507);
 assert.equal((await put('existing',0,1,Buffer.from('x'))).statusCode,507);
 assert.equal((await put('upload',3,4,Buffer.from('d'))).statusCode,507);
 const inline=await app.inject({method:'POST',url:'/api/cli/ask',headers,
  payload:{prompt:'pending',files:[{name:'tiny',data:'YQ=='}]}});
 assert.equal(inline.statusCode,507);
 assert.deepEqual(fs.readdirSync(base).sort(),['existing','upload.part']);
 assert.equal(fs.statSync(join(base,'existing')).size,limit+1);
 assert.equal(fs.readFileSync(join(base,'upload.part'),'utf8'),'abc');
 assert.equal((await app.inject({url:'/api/cli/files',headers})).statusCode,200);
 assert.equal((await fixture('storage-other').put('new',0,1,Buffer.from('x'))).statusCode,200);
 assert.equal((await remove('existing')).statusCode,200);
 assert.equal((await put('upload',3,4,Buffer.from('d'))).statusCode,200);
 assert.equal(fs.readFileSync(join(base,'upload'),'utf8'),'abcd');
 const {requireSpace}=await import('../channels/cli/quota.ts');
 assert.throws(()=>requireSpace(limit,0,limit),{statusCode:507});
 assert.doesNotThrow(()=>requireSpace(limit-1,1,limit));
});
