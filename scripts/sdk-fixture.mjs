// Test data only. Access decisions belong to the host under test.
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

export function fixtureActor({userId='reader', role='member', spaces=['shared'], locale='en'}={}) {
 return {userId, displayName:userId, role, isOwner:role==='owner', spaces:[...spaces], locale};
}

// The same environment can be used for multiple launches to test recovery.
export async function withTestInstance(run, locale='en') {
 const root=mkdtempSync(join(tmpdir(),'herald-fixture-'));
 try {
  const key=join(root,'key');
  writeFileSync(key,randomBytes(32),{mode:0o600});
  return await run({
   HERALD_TEST:'1',HERALD_DATA:join(root,'data'),HERALD_KEY:key,
   HERALD_PROFILE:JSON.stringify({extensions:[],defaultLocale:locale}),
   HOME:root,TMPDIR:root,PATH:process.env.PATH,
  });
 } finally { rmSync(root,{recursive:true,force:true}); }
}
