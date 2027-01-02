// Local, trusted control processes share launch slots. The database holds no task,
// account or instance data. A transaction is never held while starting a worker.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {isAbsolute} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

export const WORKER_SLOT='io.herald.worker-slot';
export const isWorkerSlot=(id:unknown):id is string=>
 typeof id==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id);
const execute=promisify(execFile);

export async function activeWorkerSlots(endpoint:string[]=[]){
 const {stdout}=await execute('docker',[...endpoint,'ps','-a','--filter','label='+WORKER_SLOT,
  '--format','{{.Label "'+WORKER_SLOT+'"}} {{.State}}'],{timeout:2500});
 const live=new Set<string>();
 for(const line of stdout.trim().split('\n')){
  if(!line)continue;
  const match=/^([a-f0-9-]{36}) (\w+)$/.exec(line);
  if(!match||!isWorkerSlot(match[1]))throw Error('Invalid worker inventory');
  if(!['exited','dead'].includes(match[2]))live.add(match[1]);
 }
 return live;
}

// Snapshot only reservations whose launch has ended. Never use an old Docker
// response to delete a reservation issued or still starting during the query.
async function reconcileWorkers(db:DatabaseSync,list:()=>Promise<Set<string>>){
 const rows=db.prepare(`SELECT ticket FROM worker_slots
   WHERE ticket NOT IN (SELECT ticket FROM start_tickets WHERE active=1 AND deadline>?)`).all(Date.now());
 if(!rows.length)return false;
 const live=await list();
 const stale=rows.map(r=>String(r.ticket)).filter(id=>!live.has(id));
 if(!stale.length)return false;
 return !!db.prepare('DELETE FROM worker_slots WHERE ticket IN (SELECT value FROM json_each(?))')
  .run(JSON.stringify(stale)).changes;
}

const WAIT_MS=5000, LEASE_MS=30000;
export type StartLease={workerSlot?:string;valid:()=>boolean;release:()=>void};

export function startPool(config:{file:string;slots:number;maxWorkers?:number},listWorkers?:()=>Promise<Set<string>>) {
 if(!config || typeof config.file!=='string' || !isAbsolute(config.file) ||
    !Number.isSafeInteger(config.slots) || config.slots<1)throw Error('Invalid scheduler.startPool');
 const {file,slots,maxWorkers}=config;
 if(maxWorkers!==undefined&&(!Number.isSafeInteger(maxWorkers)||maxWorkers<1))
  throw Error('Invalid scheduler.startPool.maxWorkers');
 const owner=randomUUID();
 let db:DatabaseSync|undefined;
 let waiting:string|undefined;
 let retryMs=0;
 let atCapacity=false,probe=false,nextProbe=0,capacityWait=0;

 function open(){
  if(db)return db;
  const sql=new DatabaseSync(file,{timeout:10});
  try{
   sql.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS start_tickets(
     seq INTEGER PRIMARY KEY, ticket TEXT UNIQUE NOT NULL, owner TEXT NOT NULL,
     slots INTEGER NOT NULL, active INTEGER NOT NULL, deadline INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS worker_slots(ticket TEXT PRIMARY KEY, capacity INTEGER NOT NULL)`);
  }catch(e){sql.close();throw e;}
  db=sql;
  return db;
 }

 function remove(ticket:string,until:number){
  try{db?.prepare('DELETE FROM start_tickets WHERE ticket=?').run(ticket);}
  catch{
   // A busy writer can outlast the short host-side timeout. Expiry is the final fallback.
   if(Date.now()<until)setTimeout(()=>remove(ticket,until),250).unref();
  }
 }

 function lease(ticket:string,deadline:number):StartLease {
  let done=false;
  const issuedBy=db!;
  const valid=()=>!done && db===issuedBy && Date.now()<deadline;
  const pulse=setInterval(()=>{
   if(!valid()){clearInterval(pulse);return;}
   const next=Date.now()+LEASE_MS;
   try{
    if(issuedBy.prepare('UPDATE start_tickets SET deadline=? WHERE ticket=? AND deadline>?')
      .run(next,ticket,Date.now()).changes)deadline=next;
    else done=true;
   }catch{/* Keep the previous deadline until the next renewal. */}
  },LEASE_MS/4).unref();
  return {valid,workerSlot:maxWorkers?ticket:undefined,release(){
   clearInterval(pulse);
   if(!done)remove(ticket,deadline);
   done=true;
  }};
 }

 function backoff(ahead:number){
  retryMs=Math.min(1000,12+35*Math.floor((ahead-slots)/slots));
  return null;
 }

 function waitForWorker(first:boolean,now:number){
  atCapacity=true;
  probe=first&&now>=nextProbe;
  capacityWait=Math.min(1000,Math.max(100,capacityWait*2));
  retryMs=capacityWait;
  return null;
 }

 function acquire():StartLease|null {
  // One FIFO waiter per process. Active leases and earlier waiters reserve
  // capacity, so a fast poller cannot skip a process waiting for its turn.
  probe=atCapacity=false;
  const prior=waiting;
  const ticket=waiting??=randomUUID();
  retryMs=150;
  try{
   const sql=open();
   // A blocked waiter with time left on its ticket needs only a WAL snapshot.
   // Claiming, renewing and recovering stale rows still serialize and recheck below.
   if(prior){
    const at=Date.now();
    const row=sql.prepare(`SELECT (SELECT COUNT(*) FROM start_tickets ahead
      WHERE ahead.deadline>? AND (ahead.active=1 OR ahead.seq<me.seq)) AS n
      FROM start_tickets me WHERE me.ticket=? AND me.deadline>?`).get(at,ticket,at+WAIT_MS/2);
    if(row&&maxWorkers&&Number(sql.prepare('SELECT count(*) n FROM worker_slots').get()!.n)>=maxWorkers){
     const first=sql.prepare('SELECT ticket FROM start_tickets WHERE active=0 AND deadline>? ORDER BY seq LIMIT 1').get(at);
     return waitForWorker(first?.ticket===ticket,at);
    }
    if(row && Number(row.n)>=slots)return backoff(Number(row.n));
   }
   sql.exec('BEGIN IMMEDIATE');
   const now=Date.now();
   sql.prepare('DELETE FROM start_tickets WHERE deadline<=?').run(now);
   if(sql.prepare('SELECT 1 FROM start_tickets WHERE slots<>? LIMIT 1').get(slots))
    throw Error('Conflicting scheduler.startPool.slots');
   const capacity=sql.prepare('SELECT capacity FROM worker_slots LIMIT 1').get()?.capacity;
   if((capacity!==undefined&&capacity!==maxWorkers)||
      (maxWorkers&&capacity===undefined&&sql.prepare('SELECT 1 FROM start_tickets WHERE active=1').get()))
    throw Error('Conflicting scheduler.startPool.maxWorkers');
   sql.prepare(`INSERT INTO start_tickets(ticket,owner,slots,active,deadline) VALUES(?,?,?,0,?)
    ON CONFLICT(ticket) DO UPDATE SET deadline=excluded.deadline WHERE deadline<?`)
    .run(ticket,owner,slots,now+WAIT_MS,now+WAIT_MS/2);
   const ahead=Number(sql.prepare(`SELECT COUNT(*) n FROM start_tickets WHERE active=1
    OR seq<(SELECT seq FROM start_tickets WHERE ticket=?)`).get(ticket)!.n);
   if(ahead>=slots){
    sql.exec('COMMIT');
    return backoff(ahead);
   }
   if(maxWorkers){
    // Earlier waiters reserve the next free worker positions, even if a later
    // process polls first. Only the head may request a Docker inventory.
    const earlier=ahead-Number(sql.prepare('SELECT count(*) n FROM start_tickets WHERE active=1').get()!.n);
    const occupied=Number(sql.prepare('SELECT count(*) n FROM worker_slots').get()!.n);
    if(occupied+earlier>=maxWorkers){
     sql.exec('COMMIT');
     return waitForWorker(earlier===0,now);
    }
    sql.prepare('INSERT INTO worker_slots(ticket,capacity) VALUES(?,?)').run(ticket,maxWorkers);
   }
   sql.prepare('UPDATE start_tickets SET active=1,deadline=? WHERE ticket=?').run(now+LEASE_MS,ticket);
   sql.exec('COMMIT');
   waiting=undefined;
   capacityWait=retryMs=0;
   return lease(ticket,now+LEASE_MS);
  }catch(e:any){
   if(db?.isTransaction)db.exec('ROLLBACK');
   if([5,6].includes(e?.errcode&255))return null; // SQLite busy or locked
   throw e;
  }
 }
 function refresh(){
  if(!probe||!db)return;
  probe=false;
  nextProbe=Date.now()+retryMs;
  return reconcileWorkers(db,listWorkers??activeWorkerSlots);
 }
 function withdraw(){
  probe=atCapacity=false;
  if(waiting)remove(waiting,Date.now()+WAIT_MS);
  waiting=undefined;
  capacityWait=retryMs=0;
 }
 function close(){
  probe=atCapacity=false;
  try{db?.prepare('DELETE FROM start_tickets WHERE owner=?').run(owner);}
  catch{/* An interrupted process leaves only expiring tickets. */}
  db?.close();
  db=undefined;
  waiting=undefined;
  capacityWait=retryMs=0;
 }
 return {acquire,refresh,withdraw,close,get atCapacity(){return atCapacity;},get retryMs(){return retryMs;}};
}
