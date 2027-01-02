import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync, existsSync, utimesSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'herald-fences-'));
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'test.key');
writeFileSync(process.env.HERALD_KEY, randomBytes(32));
const {db} = await import('../core/store.ts');
test.after(() => { db.close(); rmSync(dir, {recursive: true, force: true}); });

// A task started by an outside service's webhook reaches only the broker routes and tools on its allowlist.
test('a webhook task is fenced to its allowlist', async () => {
 const {hookBlock} = await import('../core/access/hook.ts');
 const {hookOrigin} = await import('../core/access/who.ts');
 const t = {id: 'h1', space_id: 'private', origin: JSON.stringify(hookOrigin('acme', {id: 'svc'}, 'ev1'))};
 assert.equal(hookBlock(t, '/result', {}), null);
 assert.equal(hookBlock(t, '/tool', {tool: 'guide'}), null);
 assert.ok(hookBlock(t, '/tool', {tool: 'owner-config'}));
 assert.ok(hookBlock(t, '/send', {text: 'hi'}));
 assert.ok(hookBlock(t, '/knowledge/write', {}));
 assert.ok(hookBlock(t, '/%73end', {}));
 // Any other task is not fenced here.
 assert.equal(hookBlock({id: 'o1', origin: JSON.stringify({platform: 'dashboard'})}, '/send', {}), null);
});

test('event tools are discoverable and callable only on active tasks of their receiving extension', async t=>{
 const {tools,hookToolAllowed,extensionCall,toolManifest}=await import('../core/extensions.ts');
 const {hookOrigin}=await import('../core/sdk.ts');
 const {hookBlock}=await import('../core/access/hook.ts');
 const tool='receiver_reply';
 const regular='regular_read';
 tools.set(regular,{ext:{name:'other'},tool:{description:'read'}});
 t.after(()=>tools.delete(regular));
 const receiver={name:'receiver'};
 const req={tool};
 tools.set(tool,{ext:receiver,tool:{hookOnly:true,description:'Reply',inputSchema:{type:'object'}}});
 t.after(()=>tools.delete(tool));
 const o=hookOrigin('receiver',{id:'agent'},'event','lab');
 const task={id:'sample',space_id:'private',status:'running',mode:'qa',origin:JSON.stringify(o)};
 const listed=task=>toolManifest(task).tools.some(item=>item.name===tool);
 assert.ok(listed(task));
 assert.ok(!toolManifest(task).tools.some(item=>item.name===regular));
 assert.deepEqual(toolManifest(task).ownerActions,[]);
 assert.equal(hookBlock(task,'/tool',req),null);
 assert.equal(extensionCall(task,req).name,tool);
 for(const changed of [{hook:'elsewhere'},{hookConnection:'*'},{test:true},{senderType:'user'},{messageId:''},{isOwner:true}]){
  const denied={...task,origin:JSON.stringify({...o,...changed})};
  assert.ok(!listed(denied));
  assert.ok(hookBlock(denied,'/tool',req));
  assert.throws(()=>extensionCall(denied,req),{statusCode:403});
 }
 for(const other of [{status:'complete'},{space_id:'guest'},{mode:'distill'},{origin:'{"platform":"dashboard"}'}]){
  assert.equal(hookToolAllowed({...task,...other},tool),false);
  assert.throws(()=>extensionCall({...task,...other},req),{statusCode:403});
 }
});

// Files a task names are read only from inside its own folders: no "..", no symlink out (Linux: needs /proc).
test('file reads stay inside the task folders', {skip: !existsSync('/proc/self/fd')}, async () => {
 const {readFileIn} = await import('../core/container/files.ts');
 const root = join(dir, 'ws'); mkdirSync(root);
 writeFileSync(join(root, 'ok.txt'), 'ok');
 writeFileSync(join(dir, 'secret.txt'), 'secret');
 symlinkSync(join(dir, 'secret.txt'), join(root, 'link.txt'));
 assert.equal(String(readFileIn([root], join(root, 'ok.txt'))), 'ok');
 assert.throws(() => readFileIn([root], join(root, '..', 'secret.txt')));
 assert.throws(() => readFileIn([root], join(root, 'link.txt')));
});

test('scratch cleanup rejects redirected folders and preserves external targets',async()=>{
 const {workScratchArgs}=await import('../core/tasks/container-env.ts');
 const ws=join(dir,'scratch-work'),other=join(dir,'scratch-external');
 mkdirSync(ws);mkdirSync(other);
 const marker=join(other,'marker');
 writeFileSync(marker,'keep');
 utimesSync(marker,1,1);
 symlinkSync(other,join(ws,'.tmp'),'dir');
 assert.deepEqual(workScratchArgs(ws),[]);
 assert.ok(existsSync(marker));
 rmSync(join(ws,'.tmp'));
 assert.deepEqual(workScratchArgs(ws),['-e','TMPDIR=/workspace/.tmp']);
 const old=join(ws,'.tmp','old');
 mkdirSync(old);
 symlinkSync(other,join(old,'external'),'dir');
 utimesSync(old,1,1);
 workScratchArgs(ws);
 assert.ok(existsSync(marker));
 if (process.platform==='linux') assert.equal(existsSync(old),false);
});
