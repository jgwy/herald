import assert from 'node:assert/strict';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import fastify from 'fastify';

test('backup APIs discard an archive overlapping a knowledge edit, including an edit that rolls back', async t => {
 const root = fs.mkdtempSync(join(tmpdir(), 'herald-backup-race-'));
 t.after(() => fs.rmSync(root, {recursive:true, force:true}));
 process.env.HERALD_DATA = join(root, 'data');
 process.env.HERALD_KEY = join(root, 'key');
 process.env.HERALD_PROFILE = '{}';
 process.env.GIT_CONFIG_GLOBAL = join(root,'test-gitconfig');
 process.env.GIT_CONFIG_NOSYSTEM = '1';
 fs.writeFileSync(process.env.HERALD_KEY, Buffer.alloc(32,1));
 const {db} = await import('../core/store.ts');
 const {kbSync, kbRead} = await import('../core/knowledge/kb.ts');
 const {backupRoutes} = await import('../core/api/backup.ts');
 const {documentsRoutes} = await import('../core/api/documents.ts');
 const {setActor} = await import('../core/auth/guard.ts');
 const {actorForUserId} = await import('../core/auth/actor.ts');
 t.after(() => db.close());
 kbSync();
 const app = fastify();
 app.addHook('onRequest', async (req) => {
  setActor(req,actorForUserId('owner'));
 });
 t.after(() => app.close());
 backupRoutes(app);
 documentsRoutes(app);
 const body = {spaceId:'private', title:'Shared procedure', body:'original'};
 const page = (await app.inject({method:'POST',url:'/api/documents',payload:body})).json();
 assert(page.id);
 const bin = join(root,'bin');
 fs.mkdirSync(bin);
 const realTar = execFileSync('which',['tar'],{encoding:'utf8'}).trim();
 const originalPath = process.env.PATH;
 process.env.PATH = bin + ':' + originalPath;
 t.after(() => { process.env.PATH = originalPath; });
 process.env.HERALD_BACKUP_TEST_TAR = realTar;
 const started = join(root,'started'), proceed = join(root,'proceed');
 process.env.HERALD_BACKUP_TEST_STARTED = started;
 process.env.HERALD_BACKUP_TEST_PROCEED = proceed;
 // Pause the external archiver after SQLite was copied. The application still handles edits.
 fs.writeFileSync(join(bin,'tar'), `#!/bin/sh
touch "$HERALD_BACKUP_TEST_STARTED"
while [ ! -e "$HERALD_BACKUP_TEST_PROCEED" ]; do sleep 0.02; done
exec "$HERALD_BACKUP_TEST_TAR" "$@"
`,{mode:0o700});
 // Replace the Linux-only priority/compressor options; tar still reads the real source files.
 fs.writeFileSync(join(bin,'nice'), `#!/bin/sh
while [ "$1" != "-cf" ]; do shift; done
shift
exec tar -czf "$@"
`,{mode:0o700});
 const disk = t.mock.method(fs,'statfsSync',() => ({bavail:50000000,blocks:60000000,bsize:4096}));
 syncBuiltinESMExports();
 t.after(() => {disk.mock.restore();syncBuiltinESMExports();});

 for (const kind of ['snapshot','export']) {
  fs.rmSync(started,{force:true});
  fs.rmSync(proceed,{force:true});
  const response = app.inject({method:'POST',url:'/api/backup/'+kind,payload:kind==='export'?{passphrase:'synthetic backup passphrase'}:undefined})
   .then(r=>r,e=>e);
  try {
   const deadline = Date.now()+5000;
   while (!fs.existsSync(started) && Date.now()<deadline) await delay(15);
   if(!fs.existsSync(started)) throw new Error(kind+' failed to start tar: '+(await response).body);
   if(kind==='export') db.exec("CREATE TEMP TRIGGER fail_edit BEFORE INSERT ON events WHEN NEW.kind='knowledge' BEGIN SELECT RAISE(ABORT,'injected rollback'); END;");
   const edit = await app.inject({method:'PUT',url:'/api/documents/'+page.id,payload:{...body,body:kind}});
   assert.equal(edit.statusCode,kind==='export'?500:200);
   assert.equal(kbRead('private',{id:page.id}).body,'snapshot');
  } finally {
   db.exec('DROP TRIGGER IF EXISTS fail_edit');
   fs.writeFileSync(proceed,'');
  }
  const result = await response;
  if(kind==='snapshot'){
   assert.equal(result.statusCode,409);
   assert(!fs.readdirSync(join(process.env.HERALD_DATA,'snapshots')).some(n=>n.includes('.tar.gz')));
  }else{
   // The client may receive ciphertext before the late conflict. It must never receive a valid tag.
   if(result instanceof Error) assert.match(result.message,/closed|destroy|reset|error/i);
   else {
    const enc=join(root,'discarded.enc'), dest=join(root,'decoded');
    fs.writeFileSync(enc,result.rawPayload);
    assert.throws(()=>execFileSync(process.execPath,['deploy/decrypt-backup.mjs',enc,dest],{input:'synthetic backup passphrase\n',stdio:['pipe','pipe','pipe']}));
    assert(!fs.existsSync(join(dest,'backup.tar.gz')));
   }
   assert(db.prepare("SELECT id FROM events WHERE kind='error' AND message LIKE '%备份期间知识库发生变更%'").get());
  }
 }
});
