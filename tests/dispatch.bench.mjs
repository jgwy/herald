// Measure queue selection without launching any task. Use a fresh process per sample.
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const dir=mkdtempSync(join(tmpdir(),'queue-'));
process.env.HERALD_KEY=join(dir,'key');
process.env.HERALD_DATA=dir;
process.env.HERALD_PROFILE='{"extensions":[]}';
try {
 writeFileSync(process.env.HERALD_KEY,randomBytes(32),{mode:0o600});
 const {db,now}=await import('../core/store.ts');
 try {
  const {pickNext}=await import('../core/tasks/scheduler.ts');
  const insert=db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated)
   VALUES(?,'private','Sample',?,'queued','work','{}',?,?)`);
  const prompt='a'.repeat(24*1024),stamp=now();
  db.exec('BEGIN');
  for(let i=0;i<1500;i++) insert.run('task'+i,prompt,stamp,stamp);
  db.exec('COMMIT');
  const times=[];
  for(let i=0;i<15;i++){
   const start=performance.now();
   const task=pickNext(new Set());
   if(task?.id!=='task0'||task.prompt!==prompt) throw Error('Unexpected selection');
   times.push(performance.now()-start);
  }
  console.log(JSON.stringify({medianMs:times.sort((a,b)=>a-b)[7],peakRssMiB:process.resourceUsage().maxRSS/1024}));
 } finally { db.close(); }
} finally { rmSync(dir,{force:true,recursive:true}); }
