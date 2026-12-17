// Friends' short requests run in the "guest" scene: people the owner invites to the CLI send one-shot requests that run
// in an isolated `guest` space. This is the broker-side fence for those tasks: only the endpoints and tools listed here are reachable.
import {db} from '../../core/store.ts';

// SSH machines a friend authorised Herald to use. Guest containers have no internet route except through these
// per-machine TCP forwards on the guest gateway; the key and connection config live in that friend's /workspace/.ssh.
// File: control/guest-forwards.json  [{"user":"u…","name":"friend-box","listen":2301,"host":"1.2.3.4","port":22}]
import {readFileSync as readF, existsSync as hasF} from 'node:fs';
import net from 'node:net';
import {join as pjoin} from 'node:path';
import {root} from '../../core/store.ts';
const FORWARDS = pjoin(root, 'control', 'guest-forwards.json');
export const guestForwards = (user?: string): any[] => {
 try { const all = hasF(FORWARDS) ? JSON.parse(readF(FORWARDS, 'utf8')) : []; return user ? all.filter((f: any) => f.user === user) : all; } catch { return []; }
};
const listening = new Map<number, net.Server>();
export function startGuestForwards(gateway: string) {
 for (const f of guestForwards()) {
  if (listening.has(f.listen)) continue;
  const s = net.createServer(c => { const up = net.connect(Number(f.port), String(f.host)); c.pipe(up); up.pipe(c); const close = () => { c.destroy(); up.destroy(); }; c.on('error', close); up.on('error', close); });
  s.on('error', () => { listening.delete(f.listen); });
  s.listen(Number(f.listen), gateway); listening.set(f.listen, s);
 }
}

// CLI accounts: the owner (id 'owner') and friends. Keys are stored hashed; a friend has no access until approved.
// A CLI account and the same person's chat identity (owner 12-17: his chat account and CLI key should recognise each other): in chat
// Herald knows the sender is that CLI friend, and in a CLI request it knows where the person is on chat.
db.exec(`CREATE TABLE IF NOT EXISTS cli_links(platform TEXT NOT NULL, app_id TEXT NOT NULL, sender_id TEXT NOT NULL, user_id TEXT NOT NULL,
 created TEXT NOT NULL, PRIMARY KEY(platform, app_id, sender_id))`);
db.exec(`CREATE TABLE IF NOT EXISTS cli_users(id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'friend',
 status TEXT NOT NULL DEFAULT 'pending', open_id TEXT UNIQUE, daily INTEGER NOT NULL DEFAULT 100,
 note TEXT NOT NULL DEFAULT '', created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cli_keys(hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, label TEXT NOT NULL, prefix TEXT NOT NULL,
 created TEXT NOT NULL, last_used TEXT);`);

// Tiers (owner, friend, visitor) and the broker fence for CLI tasks: core/access/who.ts and core/access/guest.ts.
export const cliUserOf = (t: any): string | null => { try { return JSON.parse(t.origin || '{}').cliUser || null; } catch { return null; } };

