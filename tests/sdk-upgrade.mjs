// Runs from scripts/check packages, after the installed developer toolkit has built
// the old application outside the host checkout. Only the host sets up identities.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import Fastify from 'fastify';
import {build} from 'vite';

const dir=mkdtempSync(join(tmpdir(),'herald-upgrade-'));
process.env.HERALD_EXTENSIONS=process.argv[2];
process.env.HERALD_PROFILE=JSON.stringify({mode:'team',extensions:[]});
process.env.HERALD_DATA=join(dir,'data');
process.env.HERALD_KEY=join(dir,'key');
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
const {db,now,setActor,requireService}=await import('../core/sdk.ts');
const {loadExtensions,mountRoutes,startExtensions,stopExtensions}=await import('../core/extensions.ts');
const app=Fastify();
try {
 const loaded=await loadExtensions();
 assert.deepEqual(loaded.map(e=>e.name),['team-portal']);
 const member={role:'member',userId:'reader',spaces:['shared'],isOwner:false};
 db.prepare("INSERT INTO users(id,display_name,role,created,updated) VALUES('reader','Reader','member',?,?)").run(now(),now());
 db.prepare("INSERT INTO space_members VALUES('shared','reader','member',?)").run(now());
 app.addHook('onRequest',async req=>{if(req.headers['x-fixture'])setActor(req,member);});
 mountRoutes(app);
 await startExtensions();
 const request=path=>app.inject({url:'/api/team-portal/'+path,headers:{'x-fixture':'reader'}});
 assert.equal((await app.inject('/api/team-portal/summary')).statusCode,401);
 assert.deepEqual((await request('summary')).json(),{spaces:1});
 assert.deepEqual(requireService('team-portal','summary','^1.0').summary(member),{spaces:1});
 assert.deepEqual((await request('workspace')).json(),{sharedSpaces:[],conversations:[],active:[]});
 db.prepare("UPDATE users SET status='disabled' WHERE id='reader'").run();
 assert.equal((await request('workspace')).statusCode,403);
 const bundle=await build({configFile:resolve('web/vite.config.ts'),logLevel:'error',build:{write:false,minify:false}});
 assert.ok(bundle.output.some(chunk=>chunk.type==='chunk'&&chunk.code.includes('Visible spaces:')));
 console.log('v0.2.2 portal passed on the current host: dashboard, routes, service and account revocation');
} finally {
 await app.close();
 await stopExtensions();
 db.close();
 rmSync(dir,{recursive:true,force:true});
}
