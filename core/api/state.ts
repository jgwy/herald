// Dashboard API: Live updates (SSE) and the dashboard state: scenes, connections, tasks, events, documents, settings.
import {readdirSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {db, root, credential, getSetting, now, monthStart, listeners, listSpaces, collabSettings, type Connector} from '../store.ts';
import {tokenStats} from '../conversation/collab.ts';
import {skillCatalog} from '../knowledge/skills.ts';
import {harnessView, mainHarness, takeover} from '../harness.ts';
import {allChannels, channelOf} from '../channel.ts';
import {TZ} from '../profile.mjs';
import {connectorOf, extensionState} from '../extensions.ts';
import {isSupervisor} from '../access/index.ts';

import type {FastifyInstance} from 'fastify';

const startedAt = now();
export function stateRoutes(app: FastifyInstance) {
// ---------------------------------------------------------------------------------------------
// Live updates: one SSE stream; events are coalesced so a burst triggers one dashboard refresh
// ---------------------------------------------------------------------------------------------

app.get('/api/events', async (req, reply) => {
 reply.hijack();
 reply.raw.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no'});
 const send = (kinds: string[]) => reply.raw.write(`event: update\ndata: ${JSON.stringify({kinds})}\n\n`);
 const kinds = new Set<string>();
 let timer: NodeJS.Timeout | null = null;
 const notify = (kind: string) => {
  kinds.add(kind);
  timer ??= setTimeout(() => { timer = null; send([...kinds]); kinds.clear(); }, 1000);
 };
 listeners.add(notify);
 send([]);
 const heartbeat = setInterval(() => reply.raw.write(': heartbeat\n\n'), 20000);
 req.raw.on('close', () => {
  clearInterval(heartbeat);
  if (timer) clearTimeout(timer);
  listeners.delete(notify);
 });
});

// ---------------------------------------------------------------------------------------------
// Dashboard state
// ---------------------------------------------------------------------------------------------

type ConnectionInfo = {configured: boolean, enabled: boolean, updated?: string, status: 'ok' | 'needs_action' | 'off', detail?: string, [extra: string]: any};

/** One line per connector of each scene, computed server-side so the dashboard never handles credential rows. */
function connectionSummary(spaces: ReturnType<typeof listSpaces>) {
 const updated = new Map((db.prepare('SELECT space_id,kind,updated FROM credentials').all() as any[]).map(r => [`${r.space_id}:${r.kind}`, r.updated]));
 const live = getSetting('connections', {}) || {};

 function summarize(space: string, connector: Connector): ConnectionInfo {
  // A channel's card (channels/<id>/channel.ts card()): the same shape for every platform.
  const ch = channelOf(connector);
  if (ch) {
   const c = credential(space, ch.id), message: string | undefined = live[`${space}:${connector}`]?.message, k = ch.card(c, message);
   if (!k.configured) return {configured: false, enabled: false, status: 'off', detail: k.unconfigured || '未配置'};
   // start() threw (core/conversation/connectors.ts): the connection is down until a start succeeds.
   if (c.enabled && live[`${space}:${connector}`]?.down) return {configured: true, enabled: true, updated: updated.get(`${space}:${connector}`), status: 'needs_action',
    detail: message || '连接启动失败', checked: live[`${space}:${connector}`]?.updated, appId: c.appId, supervisor: isSupervisor(space, connector, c.appId)};
   return {configured: true, enabled: !!c.enabled, updated: updated.get(`${space}:${connector}`), status: !c.enabled ? 'off' : k.problem ? 'needs_action' : 'ok',
    detail: !c.enabled ? '已停用' : k.problem || message || k.idle || '已启用', checked: live[`${space}:${connector}`]?.updated, appId: c.appId, supervisor: isSupervisor(space, connector, c.appId)};
  }
  switch (connector) {
   case 'gitlab': {
    const c = credential(space, 'gitlab');
    if (!c) return {configured: false, enabled: false, status: 'off', detail: '未配置'};
    let host = c.baseUrl;
    try { host = new URL(c.baseUrl).host; } catch {}
    return {configured: true, enabled: !!c.enabled, updated: updated.get(`${space}:gitlab`), status: c.enabled ? 'ok' : 'off',
     detail: c.enabled ? `${host}${c.proxy ? ' · 经代理' : ''}` : '已停用'};
   }
   default: {
    // An extension's or a harness's card: its own status ({configured, enabled, status, detail, …}) plus the label to show.
    const x = connectorOf(connector);
    if (!x) return {configured: false, enabled: false, status: 'off', detail: '未加载'};
    return {configured: false, enabled: false, status: 'off', ...x.status(space), label: x.label};
   }
  }
 }

 const out: Record<string, Partial<Record<Connector, ConnectionInfo>>> = {};
 for (const s of spaces) {
  out[s.id] = {};
  for (const connector of s.connectors) {
   try { out[s.id][connector] = summarize(s.id, connector); }
   catch { out[s.id][connector] = {configured: true, enabled: false, status: 'needs_action', detail: '凭据无法读取'}; }
  }
 }
 return out;
}

// Token totals parse the usage JSON of every task in the month; a minute of staleness is fine.
let tokenCache: {at: number, value: any} | null = null;
function claudeTokens() {
 if (!tokenCache || Date.now() - tokenCache.at > 60000) {
  tokenCache = {at: Date.now(), value: {day: tokenStats(new Date(Date.now() - 86400e3).toISOString()), month: tokenStats(monthStart())}};
 }
 return tokenCache.value;
}

app.get('/api/state', async () => {
 const spaces = listSpaces();
 return {
  // Chat platforms a company scene can be built on: every loaded channel that can be a scene's own (scenes.primary).
  platforms: allChannels().filter(c => c.scenes.primary).map(c => ({id: c.id, label: c.appName, description: c.description || ''})),
  spaces: spaces.map(({id, name, kind, platform, position, connectors}) => ({id, name, kind, platform, position, connectors})),
  connections: connectionSummary(spaces),
  // Tasks sorted into kinds, so overheard chatter and silent rounds don't bury real work: the latest 150 of each kind,
  // at least the latest 30 of each kind in every scene (a quiet scene's page — e.g. the CLI guests' — showed only two
  // old tasks once busier scenes filled the 150), plus every task that still needs attention, however old.
  tasks: db.prepare(`WITH c AS (SELECT id,space_id,title,status,mode,executor,result,error,created,updated,next_wake,attempts,origin,taint,session_key,usage,
     CASE WHEN mode='distill' THEN 'distill'
      WHEN json_extract(origin,'$.implicit') THEN CASE WHEN EXISTS(SELECT 1 FROM outbox o WHERE o.task_id=tasks.id) THEN 'notable' ELSE 'listen' END
      WHEN status='complete' AND NOT EXISTS(SELECT 1 FROM outbox o WHERE o.task_id=tasks.id)
       AND (trim(coalesce(result,''))='' OR trim(result) IN ('静默','[静默]','NO_REPLY') OR rtrim(result) LIKE '%[静默]' OR rtrim(result) LIKE '%NO_REPLY') THEN 'silent'
      ELSE 'task' END category FROM tasks WHERE created>strftime('%Y-%m-%dT%H:%M:%SZ','now','-60 days') OR status IN ('queued','scheduled','running','blocked','awaiting_approval','paused'))
   SELECT * FROM (SELECT *,row_number() OVER (PARTITION BY category ORDER BY created DESC) n,row_number() OVER (PARTITION BY category,space_id ORDER BY created DESC) ns FROM c)
   WHERE n<=150 OR ns<=30 OR status IN ('queued','scheduled','running','blocked','awaiting_approval','paused')
   ORDER BY created DESC`).all(),
  questions: db.prepare('SELECT * FROM questions WHERE answer IS NULL ORDER BY created').all(),
  events: db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT 100').all(),
  // The latest 500 pages, and at least the latest 100 of every scene (so a quiet scene's count and list stay whole).
  documents: db.prepare("SELECT id,space_id,title,source,version,updated,path,summary FROM (SELECT *,row_number() OVER (ORDER BY updated DESC) n,row_number() OVER (PARTITION BY space_id ORDER BY updated DESC) ns FROM documents WHERE kind='page') WHERE n<=500 OR ns<=100 ORDER BY updated DESC").all(),
  claudeTokens: claudeTokens(),
  collab: {
   settings: collabSettings(),
   // Of the latest 60 calls to Herald, those addressed to it that have no task yet and weren't answered another way
   // (a reaction, a canned greeting) — the same rule the 群协作 page counts by.
   pending: (db.prepare(`SELECT COUNT(*) n FROM (SELECT addressed,task_id,handled FROM chat_messages
     WHERE addressed=1 OR for_owner=1 OR implicit=1 ORDER BY created DESC LIMIT 60) WHERE addressed=1 AND task_id IS NULL AND handled IS NULL`).get() as any).n,
   chats: (db.prepare("SELECT COUNT(*) n FROM chats WHERE kind!='p2p'").get() as any).n,
  },
  skills: skillCatalog(),
  // Harnesses as the dashboard shows them (order, readiness, models, each one's own status).
  execution: {provider: mainHarness(), fallback: takeover(mainHarness())},
  harnesses: harnessView(),
  supervisor: getSetting('supervisor'),
  preferences: getSetting('preferences'),
  snapshots: readdirSync(join(root, 'snapshots')).filter(f => f.endsWith('.sqlite')).sort().reverse(),
  runtime: {node: process.version, timezone: TZ, started: startedAt, workerReady: existsSync(join(root, 'control', 'worker-ready'))},
  // Loaded extensions → their state() (absent without extensions); the dashboard shows only these extensions' components.
  extensions: extensionState(),
 };
});

}
