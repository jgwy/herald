// Isolated session and membership lookup, no transport or model calls.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const dir=mkdtempSync(join(tmpdir(),'member-load-'));
process.env.HERALD_DATA=dir;
process.env.HERALD_KEY=join(dir,'key');
process.env.HERALD_PROFILE='{"mode":"team","extensions":[]}';
writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
const {db,hash,now}=await import('../core/store.ts');
const {authenticated}=await import('../core/api/auth.ts');
const {writableSpaces}=await import('../core/auth/guard.ts');
try {
 const accounts=5000, groups=8, samples=400;
 const addUser=db.prepare("INSERT INTO users(id,display_name,role,created,updated) VALUES(?,?,'member',?,?)");
 const addSession=db.prepare("INSERT INTO sessions(token,user_id,expires) VALUES(?,?,?)");
 const addMember=db.prepare("INSERT INTO space_members VALUES(?,?,'member',?)");
 const timestamp=now(), expiry=Date.now()+300000;
 const ids=Array.from({length:accounts},(_,i)=>'member'+i);
 const tokens=ids.map(()=>randomBytes(16).toString('hex'));
 db.exec('BEGIN');
 for (let i=0;i<groups;i++) db.prepare("INSERT INTO spaces(id,name,kind,created) VALUES(?,?,'company',?)").run('s'+i,'group'+i,timestamp);
 for (const [i,id] of ids.entries()) {
  addUser.run(id,id,timestamp,timestamp);
  addSession.run(hash(tokens[i]),id,expiry);
  for (let j=0;j<groups;j++) addMember.run('s'+j,id,timestamp);
 }
 db.exec('COMMIT');
 const read=i=>{
  const req={cookies:{herald:tokens[i]}};
  assert.equal(authenticated(req),true);
  return writableSpaces(req.actor).length;
 };
 const times=[];
 for(let i=0;i<samples+20;i++){
  const start=performance.now();
  assert.equal(read(i*97%accounts),groups);
  if(i>=20) times.push(performance.now()-start);
 }
 db.prepare("DELETE FROM space_members WHERE user_id=? AND space_id='s0'").run(ids[0]);
 assert.equal(read(0),groups-1);
 times.sort((a,b)=>a-b);
 console.log(JSON.stringify({accounts,memberships:accounts*groups,samples,medianMs:times[samples/2],p95Ms:times[samples*0.95]}));
} finally {db.close();rmSync(dir,{recursive:true,force:true});}
