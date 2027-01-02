import {createPublicKey, type KeyObject, randomUUID, sign, verify} from 'node:crypto';
import {redact, z} from '@herald/sdk';
import type {DatabaseSync} from 'node:sqlite';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const LIMIT = 50;
const MAX_BYTES = 8192;
const key = z.string().regex(/^[A-Za-z0-9_-]{43}$/).refine(s => Buffer.from(s, 'base64url').toString('base64url') === s);
const uuid = z.uuidv4();
const title = z.string().min(1).max(100).refine(s => s === s.trim() && redact(s) === s && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s));
const decision = z.enum(['accepted', 'declined']);
const proposal = z.strictObject({id: uuid, title, expires: z.int()});
const query = z.discriminatedUnion('op', [
 z.strictObject({op: z.literal('sync')}),
 z.strictObject({op: z.literal('propose'), grant: uuid, proposal}),
]);
const receipt = z.strictObject({
 op: z.literal('receipt'), grant: uuid, mode: z.enum(['team', 'personal']),
 items: z.array(z.strictObject({id: uuid, status: z.enum(['pending', 'accepted', 'declined'])})).max(LIMIT),
});
const envelope = z.strictObject({body: z.string(), signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/)});
const header = z.strictObject({
 protocol: z.literal('herald-fleet/1'), from: key, to: key, at: z.int(), nonce: uuid, data: z.unknown(),
});

export const action = z.discriminatedUnion('op', [
 z.strictObject({op: z.literal('grant'), origin: z.string(), peer: key}),
 z.strictObject({op: z.literal('revoke'), peer: key}),
 z.strictObject({op: z.literal('sync')}),
 z.strictObject({op: z.literal('send'), peer: key, id: uuid, title, reviewed: z.literal(true)}),
 z.strictObject({op: z.literal('decide'), peer: key, id: uuid, status: decision}),
]);

type Peer = {peer: string; origin: string; grant_id: string; mode: string | null; checked: number | null; online: number};
type Proposal = z.infer<typeof proposal>;
type Transport = (origin: string, body: string) => Promise<string>;

function reject(statusCode = 403, message = '授权无效或已撤销'): never {
 throw Object.assign(new Error(message), {statusCode});
}

export function migrate(conn: DatabaseSync) {
 conn.exec(`
  CREATE TABLE fleet_peers (
   peer TEXT PRIMARY KEY, origin TEXT UNIQUE NOT NULL, grant_id TEXT UNIQUE NOT NULL,
   mode TEXT, checked INTEGER, online INTEGER DEFAULT 0
  );
  CREATE TABLE fleet_proposals (
   grant_id TEXT REFERENCES fleet_peers(grant_id) ON DELETE CASCADE,
   direction TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, expires INTEGER NOT NULL, status TEXT NOT NULL,
   PRIMARY KEY (grant_id, direction, id)
  );
  CREATE TABLE fleet_nonces (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL);
 `);
}

// Only deployment-pinned HTTPS origins. No browser-supplied URLs or peer redirects.
export function allowedOrigins(raw = '') {
 return [...new Set(raw.split(',').map(s => s.trim()).filter(s => {
  try { return new URL(s).protocol === 'https:' && new URL(s).origin === s; }
  catch { return false; }
 }))];
}

async function post(origin: string, body: string) {
 const response = await fetch(origin + '/api/hooks/example-fleet/exchange', {
  method: 'POST', headers: {'content-type': 'application/json'}, body, redirect: 'error', signal: AbortSignal.timeout(5000),
 });
 const reader = response.body?.getReader();
 if (!reader) reject();
 try {
  if (!response.ok) reject();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
   const {done, value} = await reader.read();
   if (done) return Buffer.concat(chunks).toString();
   size += value.byteLength;
   if (size > MAX_BYTES) reject();
   chunks.push(value);
  }
 } finally { await reader.cancel(); }
}

export function createFleet(db: DatabaseSync, privateKey: KeyObject, team: boolean, origins: string[], transport: Transport = post, now = Date.now) {
 const mode = team ? 'team' : 'personal';
 const publicKey = createPublicKey(privateKey).export({format: 'jwk'}).x!;
 const peers = () => db.prepare('SELECT * FROM fleet_peers ORDER BY origin').all() as Peer[];
 const authorized = (peer: string) => peers().find(p => p.peer === peer && origins.includes(p.origin)) ?? reject();
 const items = (p: Peer, direction: string) => db.prepare(`SELECT id,title,expires,status FROM fleet_proposals
  WHERE grant_id=? AND direction=? AND expires>? ORDER BY expires DESC`).all(p.grant_id, direction, now()) as (Proposal & {status: string})[];
 function prune() {
  db.prepare('DELETE FROM fleet_nonces WHERE expires<=?').run(now());
  db.prepare('DELETE FROM fleet_proposals WHERE expires<=?').run(now());
 }
 function snapshot() {
  prune();
  return {key: publicKey, mode, origins, peers: peers().map(p => ({
   peer: p.peer, origin: p.origin, allowed: origins.includes(p.origin), mode: p.mode, online: !!p.online, checked: p.checked,
   incoming: items(p, 'in'), outgoing: items(p, 'out'),
  }))};
 }
 function pack(to: string, nonce: string, data: unknown) {
  const body = JSON.stringify({protocol: 'herald-fleet/1', from: publicKey, to, at: now(), nonce, data});
  return JSON.stringify({body, signature: sign(null, Buffer.from(body), privateKey).toString('base64url')});
 }
 function unpack(raw: string) {
  const {body, signature} = envelope.parse(JSON.parse(raw));
  const msg = header.parse(JSON.parse(body));
  const peer = authorized(msg.from);
  const senderKey = createPublicKey({key: {kty: 'OKP', crv: 'Ed25519', x: msg.from}, format: 'jwk'});
  if (msg.to !== publicKey || Math.abs(now() - msg.at) >= MINUTE ||
      !verify(null, Buffer.from(body), senderKey, Buffer.from(signature, 'base64url'))) reject();
  return {msg, peer};
 }
 function record(p: Peer, direction: 'in' | 'out', item: Proposal) {
  const list = items(p, direction);
  const old = list.find(i => i.id === item.id);
  if (old) {
   if (old.title !== item.title || old.expires !== item.expires) reject(409, '同一提案编号不可更改标题或期限');
   return;
  }
  if (list.length >= LIMIT) reject(429, '该实例今日提案已达上限');
  if (item.expires <= now() || item.expires > now() + DAY + MINUTE) reject();
  db.prepare('INSERT INTO fleet_proposals VALUES(?,?,?,?,?,?)')
   .run(p.grant_id, direction, item.id, item.title, item.expires, direction === 'in' ? 'pending' : 'unconfirmed');
 }
 function receive(raw: string) {
  const {msg, peer} = unpack(raw);
  const q = query.parse(msg.data);
  prune();
  if (!db.prepare('INSERT OR IGNORE INTO fleet_nonces VALUES(?,?)').run(msg.nonce, msg.at + MINUTE).changes) reject();
  if (q.op === 'propose') {
   if (q.grant !== peer.grant_id) reject();
   record(peer, 'in', q.proposal);
  }
  return pack(peer.peer, msg.nonce, {
   op: 'receipt', grant: peer.grant_id, mode,
   items: items(peer, 'in').map(({id, status}) => ({id, status})),
  });
 }
 async function exchange(p: Peer, data: z.infer<typeof query>) {
  const nonce = randomUUID();
  const raw = await transport(p.origin, pack(p.peer, nonce, data));
  const {msg, peer} = unpack(raw);
  if (msg.nonce !== nonce || peer.grant_id !== p.grant_id) reject();
  const reply = receipt.parse(msg.data);
  for (const item of reply.items) {
   db.prepare(`UPDATE fleet_proposals SET status=? WHERE grant_id=? AND direction='out' AND id=?
    AND status IN ('unconfirmed','pending')`).run(item.status, p.grant_id, item.id);
  }
  db.prepare('UPDATE fleet_peers SET online=1,checked=?,mode=? WHERE grant_id=?').run(now(), reply.mode, p.grant_id);
  return reply;
 }
 async function sync(p: Peer, item?: Proposal) {
  try {
   const reply = await exchange(p, {op: 'sync'});
   if (item && !reply.items.some(i => i.id === item.id)) {
    // Recheck the local grant after the asynchronous identity challenge.
    if (authorized(p.peer).grant_id !== p.grant_id || item.expires <= now()) reject();
    const ack = await exchange(p, {op: 'propose', grant: reply.grant, proposal: item});
    if (!ack.items.some(i => i.id === item.id)) reject();
   }
  } catch {
   db.prepare('UPDATE fleet_peers SET online=0,checked=? WHERE grant_id=?').run(now(), p.grant_id);
   if (item) reject(502, '未收到确认，请核对双方授权并刷新回执');
  }
 }
 async function apply(a: z.infer<typeof action>) {
  prune();
  if (a.op === 'grant') {
   if (a.peer === publicKey || !origins.includes(a.origin)) reject();
   const added = db.prepare('INSERT OR IGNORE INTO fleet_peers(peer,origin,grant_id) VALUES(?,?,?)').run(a.peer, a.origin, randomUUID());
   if (!added.changes && !peers().some(p => p.peer === a.peer && p.origin === a.origin)) reject(409, '该公钥或地址已授权');
  } else if (a.op === 'revoke') {
   db.prepare('DELETE FROM fleet_peers WHERE peer=?').run(a.peer);
  } else if (a.op === 'sync') {
   const active = peers().filter(p => origins.includes(p.origin));
   await Promise.all(active.map(p => sync(p)));
  } else {
   const p = authorized(a.peer);
   if (a.op === 'decide') {
    const result = db.prepare(`UPDATE fleet_proposals SET status=? WHERE grant_id=? AND direction='in'
     AND id=? AND status IN ('pending',?) AND expires>?`).run(a.status, p.grant_id, a.id, a.status, now());
    if (!result.changes) reject(409, '提案已过期或已有决定');
   } else {
    const existing = items(p, 'out').find(i => i.id === a.id);
    const proposal = {id: a.id, title: a.title, expires: existing?.expires ?? now() + DAY};
    record(p, 'out', proposal);
    if (!existing || existing.status === 'unconfirmed') await sync(p, proposal);
   }
  }
 }
 return {apply, receive, snapshot, prune};
}
