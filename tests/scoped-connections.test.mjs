import {test,after} from 'node:test';
import Fastify from 'fastify';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const dir=mkdtempSync(join(tmpdir(),'connection-test-'));
process.env.HERALD_DATA=dir;
process.env.HERALD_KEY=join(dir,'key');
process.env.HERALD_PROFILE=JSON.stringify({mode:'team',extensions:[],owner:{name:'PrivateOwner'},github:{account:'private-account'}});
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
const {actorForUserId,db,hash,now,externalConnections:api,ownerSpoke,requestSource,taskAuthority,
 ownerPrivateSeat,sessionHome,workspaceOf,taskVisibility,withLocale,taint,disclosable}=await import('../core/sdk.ts');
const {readableScopes,readSpace,writableScopes}=await import('../core/access/disclosure.ts');
const {worker}=await import('../core/broker/context.ts');
const {tools,toolManifest}=await import('../core/extensions.ts');
const {recallScopes}=await import('../core/knowledge/memory.ts');
const {mcpServersFor}=await import('../core/container/mcp.ts');
const {webTaskVisible}=await import('../core/auth/web-task.ts');
const {startTask}=await import('../core/tasks/start.ts');
const {lifecycleRoutes}=await import('../core/broker/routes/lifecycle.ts');
const {taskLanguages}=await import('../core/i18n/server.ts');
const app=Fastify();
lifecycleRoutes(app);
const task=id=>db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
for (const role of ['admin','owner']) {
 db.prepare('INSERT INTO users(id,role,display_name,created,updated) VALUES(?,?,?,?,?)').run('test-'+role,role,role,now(),now());
}
const owner=actorForUserId('test-owner'),admin=actorForUserId('test-admin');
const grant={extension:'receiver',connection:'a',senderId:'peer',conversation:'one',spaceId:'private',expiresAt:Date.now()+600000};
const request={requestId:'msg1',locale:'en',replyLocale:'zh-CN',title:'Review',prompt:'Details'};
function attach(id) {
 const key=randomUUID();
 db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(id);
 db.prepare('INSERT INTO worker_tokens VALUES(?,?,?,?)').run(hash(key),id,'private',Date.now()+60000);
 const headers={'x-api-key':key};
 return Object.assign((url,body)=>worker({headers,url,body}),{headers});
}
const denied={statusCode:403};
after(async()=>{
 // Let the dispatch callback see the empty queue before closing its database.
 db.prepare("UPDATE tasks SET status='cancelled' WHERE status='queued'").run();
 await new Promise(resolve=>setImmediate(resolve));
 await app.close();
 db.close();
 rmSync(dir,{recursive:true,force:true});
});

test('owner binds a verified peer, separate conversations never resume each other or another receiver',async()=>{
 assert.throws(()=>api.bind(admin,grant),denied);
 assert.throws(()=>api.bind(owner,{...grant,expiresAt:Date.now()-1}),{statusCode:400});
 assert.throws(()=>api.bind(owner,{...grant,isOwner:true}),{statusCode:400});
 const ref=api.bind(owner,grant);
 const id=await api.submit(ref,request);
 assert.equal(await api.submit(ref,request),id);
 await assert.rejects(api.submit(ref,{...request,prompt:'changed'}),{statusCode:409});
 await assert.rejects(api.submit(ref,{...request,origin:{platform:'dashboard'}}),{statusCode:400});
 const row=task(id);
 const {extensions}=await import('../core/extensions.ts');
 const {deploymentPrompt}=await import('../core/tasks/start.ts');
 const {profileEnv}=await import('../core/profile.mjs');
 const {continuity}=await import('../core/tasks/continuity.ts');
 const sentinel=()=> 'private-extension-text';
 extensions.push({name:'sentinel',prompt:{system:sentinel,turn:sentinel,privacy:sentinel},continuity:()=>({extra:sentinel()})});
 try {
  const presentation=deploymentPrompt({},true,false);
  const packet=JSON.stringify([presentation,profileEnv('en','zh-CN',true),continuity(row,row.session_key)]);
  assert.doesNotMatch(packet,/PrivateOwner|private-account|private-extension-text/);
  assert.equal(deploymentPrompt({},false,false).extensionSystem,sentinel());
  assert.match(profileEnv('en').HERALD_PROFILE,/PrivateOwner/);
 } finally { extensions.pop(); }
 assert.deepEqual(taskLanguages(row),{locale:'en',replyLocale:'zh-CN'});
 assert.equal(requestSource(row),'hook');
 assert.equal(taskAuthority(row),'read');
 assert.equal(ownerSpoke(row),false);
 assert.equal(ownerPrivateSeat(row),false);
 assert.deepEqual(readableScopes(readSpace(row)),[]);
 assert.deepEqual(writableScopes(row),[]);
 assert.deepEqual(recallScopes(row),[]);
 assert.deepEqual(mcpServersFor(row),[]);
 const again=await api.submit(ref,{...request,requestId:'msg2'});
 assert.equal(sessionHome(row),sessionHome(task(again)));
 for(const edit of [{senderId:'second'},{connection:'b'},{conversation:'other'},{extension:'another'}]) {
  await assert.rejects(api.submit({...ref,...edit},request),denied);
  const other=api.bind(owner,{...grant,...edit});
  const separate=task(await api.submit(other,request));
  assert.notEqual(workspaceOf(separate),workspaceOf(row));
  assert.notEqual(sessionHome(separate),sessionHome(row));
  assert.throws(()=>api.get(other,id),denied);
  assert.equal(disclosable(row,JSON.parse(separate.origin)),false);
  assert.ok(await api.revoke(owner,other.bindingId));
 }
 const broker=attach(id);
 for(const path of ['/knowledge/read','/knowledge/write','/request','/send','/recall','/schedule','/task-history']) {
  assert.throws(()=>broker(path),denied);
 }
 assert.equal(broker('/result').task.id,id);
 const completed=await app.inject({method:'POST',url:'/result',headers:broker.headers,payload:{text:'done'}});
 assert.equal(completed.statusCode,200,completed.body);
 assert.throws(()=>broker('/result'),denied);
 assert.equal(db.prepare('SELECT 1 FROM outbox WHERE task_id=?').get(id),undefined);
 assert.equal(db.prepare('SELECT 1 FROM episodes WHERE task_id=?').get(id),undefined);
 assert.deepEqual(api.get(ref,id),{id,status:'complete',result:'done'});
 assert.equal(webTaskVisible({space_id:'private',origin:'{"platform":"dashboard"}'},id),false);
 const visible=taskVisibility(admin);
 assert.equal(db.prepare('SELECT 1 FROM tasks WHERE id=? AND '+visible.sql).get(id,...visible.params),undefined);
 taint(id,['private']);
 await assert.rejects(api.submit(ref,{...request,requestId:'next'}),denied);
 assert.throws(()=>api.get(ref,id),denied);
 await assert.rejects(api.revoke(admin,ref.bindingId),denied);
 assert.ok(await api.revoke(owner,ref.bindingId));
 assert.equal(task(again).status,'cancelled');
 assert.equal(await api.revoke(owner,ref.bindingId),false);
 await assert.rejects(api.submit(ref,request),denied);
});

test('work policy binds tools and knowledge and loses access at expiry, on revocation or on issuer removal', async t=>{
 const ref=api.bind(owner,{...grant,mode:'work',knowledge:'shared',tools:['status_probe']});
 const id=await api.submit(ref,request);
 for (const name of ['status_probe','different']) {
  tools.set(name,{ext:{name:'receiver'},tool:{hookOnly:true,description:'Read',inputSchema:{type:'object'}}});
  t.after(()=>tools.delete(name));
 }
 const broker=attach(id);
 const row=broker('/knowledge/read').task;
 assert.equal(taskAuthority(row),'service');
 assert.deepEqual(readableScopes(readSpace(row)),['shared']);
 assert.deepEqual(writableScopes(row),[]);
 assert.deepEqual(toolManifest(row).tools.map(tool=>tool.name),['status_probe']);
 assert.throws(()=>broker('/tool',{tool:'different'}),denied);
 assert.equal(broker('/tool',{tool:'status_probe'}).task.id,id);
 db.prepare("UPDATE users SET status='disabled' WHERE id=?").run(owner.userId);
 assert.throws(()=>broker('/knowledge/read'),denied);
 db.prepare("UPDATE users SET status='active' WHERE id=?").run(owner.userId);
 const stale=await api.submit(ref,{...request,requestId:'queued'});
 db.prepare('UPDATE connection_bindings SET expires=0 WHERE id=?').run(ref.bindingId);
 for (const locale of ['en','zh-CN']) withLocale(locale,()=>{
  assert.throws(()=>broker('/result'),e=>e.code==='CONNECTION_UNAVAILABLE' && (locale==='en'?/Connection/:/连接/).test(e.message));
 });
 assert.equal(await startTask('private',task(stale)),false);
 assert.equal(task(stale).status,'cancelled');
 assert.ok(await api.revoke(owner,ref.bindingId));
 assert.throws(()=>broker('/tools'),{statusCode:401});
 assert.equal(task(id).status,'cancelled');
});

test('opt-in hook intake deduplicates across retries, binds peer, connection and request content',async()=>{
 const {taskCreate,hookOrigin}=await import('../core/sdk.ts');
 const origin=(peer='peer',connection='alpha')=>hookOrigin('receiver',{id:peer},'delivery-one',connection,{deduplicate:true});
 const submit=(o,prompt='request',mode='qa')=>taskCreate('private','intake',prompt,mode,o,true,'inbound');
 const [id,retry]=await Promise.all([submit(origin()),submit(origin())]);
 assert.equal(id,retry);
 assert.equal(task(id).mode,'qa');
 assert.equal(ownerSpoke(task(id)),false);
 await assert.rejects(submit(origin(),'modified'),{code:'HOOK_REQUEST_CONFLICT'});
 await assert.rejects(submit(origin(),'request','work'),{code:'INVALID_HOOK_REQUEST'});
 assert.notEqual(await submit(origin('another')),id);
 assert.notEqual(await submit(origin('peer','other')),id);
 db.prepare("UPDATE tasks SET status='complete' WHERE id=?").run(id);
 assert.equal(await submit(origin()),id);
});
