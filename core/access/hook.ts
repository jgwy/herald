// The fence around a webhook's task (origin.platform 'hook', who.ts hookOrigin): an outside agent pushed it, and
// whatever the task reads can leave through that agent's own tools (an MCP server the broker never sees). So the
// broker refuses, at call time and keyed on the origin, everything that reads the owner's or the companies' data or
// speaks for him. The tool list stays the same as every other task's (refuse at call time, don't vary the list).
// Reads that stay allowed are narrowed where the data is read: knowledge and memories to the
// shared scope (disclosure.ts readSpace, memory.ts recallScopes), task history to the task itself (library.ts).
import {harnessRelayRoutes} from '../harness.ts';
import {fromHook} from './who.ts';

/** Broker paths a webhook's task may call: its own run, its container, guides and skills, web search, request_work,
 *  its own wake, and the narrowed reads. Everything else (send_message, inbox, owner_config, usage, company_context,
 *  question, writing knowledge, extension routes) is refused. */
const URLS = new Set(['/result', '/failure', '/progress', '/checkpoint', '/idle', '/shell', '/image', '/tools', '/tool',
 '/guide', '/skills', '/web-search', '/request', '/schedule', '/recall', '/knowledge/read', '/task-history']);
/** /tool names it may call; every other one (lark, inbox, company, history of other tasks, ops, git, GitHub, GitLab,
 *  every extension tool: search, documents, jobs…) is refused. */
const TOOLS = new Set(['guide', 'skills', 'knowledge-search', 'knowledge-read', 'history']);

const REFUSED = '外部推送（webhook）建的任务不能使用这个功能：它只能查共享知识、公开网页，在自己的会话里做事；要本人的资料、聊天或权限，用 request_work 登记给本人';

/** A harness's own model relay (the relay itself checks the executor). */
function relay(url: string) {
 return harnessRelayRoutes().some(p => p.endsWith('/') ? url.startsWith(p) : url === p);
}

/** Why a webhook's task may not make this broker call, or null when it may (or the task is not a webhook's). */
export function hookBlock(t: any, url: string, b: any): string | null {
 let origin: any = {};
 try { origin = JSON.parse(t?.origin || '{}'); } catch {}
 if (!fromHook(origin)) return null;
 if (relay(url)) return null;
 if (!URLS.has(url)) return REFUSED;
 if (url === '/tool' && !TOOLS.has(String(b?.tool || ''))) return REFUSED;
 return null;
}
