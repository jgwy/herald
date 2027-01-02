// Reclaim idle scratch space while retaining memory.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, mkdirSync, existsSync, utimesSync, symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes, randomUUID} from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'herald-sweep-'));
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'test.key');
writeFileSync(process.env.HERALD_KEY, randomBytes(32));
const {db} = await import('../core/store.ts');
const {sweepSessionScratch} = await import('../core/tasks/maintenance.ts');

for (const id of ['co-a', 'co-b']) db.prepare('INSERT OR IGNORE INTO spaces(id,name,kind,created) VALUES(?,?,?,?)').run(id, id, 'company', new Date().toISOString());
const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString();
function session(space, key, {status, updated} = {}) {
 const s = join(dir, 'spaces', space, 'sessions', key);
 for (const d of ['home/.cache', 'work/repo', 'gopath', 'trace', 'harness']) mkdirSync(join(s, d), {recursive: true});
 for (const f of ['notes.md', 'context.json', 'trace/1.jsonl', 'home/.cache/x', 'work/repo/a.bin', 'gopath/p']) writeFileSync(join(s, f), 'x');
 if (status) {
  db.prepare("INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,session_key) VALUES(?,?,?,?,?,'work','{}',?,?,?)")
   .run(randomUUID(), space, 't', 'p', status, updated, updated, key);
 } else {
  const old = (Date.now() - 30 * 864e5) / 1000;
  for (const f of ['', 'notes.md', 'context.json', 'trace', 'harness', 'home', 'work', 'gopath']) utimesSync(join(s, f), old, old);
 }
 return s;
}

test('idle sessions lose their scratch and keep their memory; active ones are untouched', async () => {
 const idle = session('co-a', 'idle1', {status: 'complete', updated: daysAgo(20)});
 const recent = session('co-a', 'recent1', {status: 'complete', updated: daysAgo(3)});
 const asleep = session('co-a', 'asleep1', {status: 'scheduled', updated: daysAgo(30)});
 const orphan = session('co-b', 'orphan1');
 const n = await sweepSessionScratch();
 assert.equal(n, 2);
 for (const s of [idle, orphan]) {
  for (const kept of ['notes.md', 'context.json', 'trace/1.jsonl', 'harness']) assert.ok(existsSync(join(s, kept)), kept);
  for (const gone of ['home', 'work', 'gopath']) assert.ok(!existsSync(join(s, gone)), gone);
 }
 for (const s of [recent, asleep]) assert.ok(existsSync(join(s, 'work/repo/a.bin')));
});

// Superseded scratch expires after one day, current generations after fourteen.
test('superseded generations lose their scratch after a day; the newest generation keeps it', async () => {
 const old = session('co-b', 'chat9-g3', {status: 'complete', updated: daysAgo(2)});
 const fork = session('co-b', 'chat9-g4~p1', {status: 'complete', updated: daysAgo(2)});
 const newest = session('co-b', 'chat9-g4', {status: 'complete', updated: daysAgo(2)});
 const fresh = session('co-b', 'chat9-g2', {status: 'complete', updated: new Date().toISOString()});
 await sweepSessionScratch();
 for (const s of [old, fork]) assert.ok(!existsSync(join(s, 'work')), s);
 for (const s of [newest, fresh]) assert.ok(existsSync(join(s, 'work/repo/a.bin')), s);
});

test('dependency caches follow the authenticated audience across sessions', async () => {
 const {depCacheArgs} = await import('../core/tasks/dep-cache.ts');
 const mount = (space,origin={},task={}) => depCacheArgs(space,{origin,id:randomUUID(),space_id:space,...task})[1];
 const chat={platform:'chat',appId:'app',chatId:'room',senderId:'alice'};
 assert.equal(mount('co-a',chat), mount('co-a',chat));
 const work={mode:'work',approved:true};
 const authorized=flags=>mount('co-a',{...chat,...flags},work);
 const direct=mount('co-a',chat);
 for(const passive of [{implicit:true},{ambient:true},{escalated:true}])
  assert.notEqual(authorized(passive),direct);
 assert.equal(new Set([direct,authorized({}),authorized({delegated:true}),authorized({ownerApproved:true})]).size,4);
 assert.notEqual(mount('co-a',{...chat,isOwner:true}),authorized({isOwner:true}));
 assert.equal(authorized({isOwner:true}),authorized({isOwner:true}));
 assert.notEqual(mount('co-a',chat), mount('co-b',chat));
 for(const change of [{senderId:'bob'},{isPrivate:true},{chatId:'other'},{appId:'b'},{ownerAnswerId:'answer'}])
  assert.notEqual(mount('co-a',chat),mount('co-a',{...chat,...change}));
 assert.notEqual(mount('guest',{cliUser:'alice'}),mount('guest',{cliUser:'bob'}));
 assert.equal(mount('guest',{cliUser:'alice'}),mount('guest',{cliUser:'alice'}));
 assert.equal(mount('co-a',{connectionGrantId:'scoped'}),undefined);
 const web={platform:'web',userId:'alice'};
 assert.equal(mount('co-a',web),mount('co-a',{...web,webThread:'new'}));
 assert.notEqual(mount('co-a',web),mount('co-a',{...web,sharedThread:true,webThread:'room'}));
 assert.notEqual(mount('co-a'), mount('private'));
 assert.notEqual(mount('co-a'), mount('guest'));
 assert.ok(depCacheArgs('co-a').includes('GOMODCACHE=/cache/go/mod'));
});

test('a host driver cannot reuse a cache after an authority change within the same session',async()=>{
 const {depCacheHostEnv,driverCacheKey}=await import('../core/tasks/dep-cache.ts');
 const task={space_id:'co-a',mode:'work',approved:true,origin:{senderId:'a',chatId:'g',isOwner:true}};
 const env=(extra={},session='one')=>depCacheHostEnv('co-a',driverCacheKey('co-a',{
  ...task,origin:{...task.origin,...extra},
 },session));
 assert.ok(env().NODE_COMPILE_CACHE);
 assert.equal(env().NODE_COMPILE_CACHE,env().NODE_COMPILE_CACHE);
 assert.notEqual(env().NODE_COMPILE_CACHE,env({implicit:true}).NODE_COMPILE_CACHE);
 assert.notEqual(env().NODE_COMPILE_CACHE,env({},'two').NODE_COMPILE_CACHE);
 assert.deepEqual(env({connectionGrantId:'restricted'}),{});
});

test('cache trimming includes legacy pools, skips live work and does not follow symlinks',async()=>{
 const {cacheRoots,depCacheArgs}=await import('../core/tasks/dep-cache.ts');
 const {trimDepCaches}=await import('../core/tasks/upkeep.ts');
 const {running}=await import('../core/tasks/scheduler.ts');
 const {legacy}=cacheRoots('shared');
 const sample=join(legacy,'old');
 mkdirSync(sample,{recursive:true});
 writeFileSync(join(sample,'artifact'),Buffer.alloc(65536));
 const external=join(dir,'unrelated');
 mkdirSync(external);
 writeFileSync(join(external,'keep'),'untouched');
 symlinkSync(external,join(legacy,'link'));
 running.set('work',{space:'co-b'});
 try{await trimDepCaches(1,0);assert.ok(existsSync(sample));}
 finally{running.delete('work');}
 await trimDepCaches(1,0);
 assert.equal(existsSync(sample),false);
 assert.ok(existsSync(join(external,'keep')));
 assert.ok(depCacheArgs('co-a')[1]);
});
