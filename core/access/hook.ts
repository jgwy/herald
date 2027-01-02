// The fence around a webhook's task (origin.platform 'hook', who.ts hookOrigin): an outside agent pushed it, and
// whatever the task reads can leave through that agent's own tools (an MCP server the broker never sees). So the
// broker refuses, at call time and keyed on the origin, everything that reads the owner's or the companies' data or
// speaks for him. An extension may explicitly expose an event-bound tool to its own webhook tasks.
// Reads that stay allowed are narrowed where the data is read: knowledge and memories to the
// shared scope (disclosure.ts readSpace, memory.ts recallScopes), task history to the task itself (library.ts).
import {hookToolAllowed} from '../extension-hooks.ts';
import {taskOrigin} from './authority.ts';
import {harnessRelayRoutes} from '../harness-registry.ts';
import {t as text} from '../i18n/context.ts';
import {fromHook} from './who.ts';

/** Broker paths a webhook's task may call: its own run, its container, guides and skills, web search, request_work,
 *  its own wake, and the narrowed reads. Everything else (send_message, inbox, owner_config, usage, company_context,
 *  question, writing knowledge, extension routes) is refused. */
const URLS = new Set(['/result', '/failure', '/progress', '/checkpoint', '/idle', '/shell', '/image', '/tools', '/tool',
 '/guide', '/skills', '/web-search', '/request', '/schedule', '/recall', '/knowledge/read', '/task-history']);
/** /tool names it may call; every other one (lark, inbox, company, history of other tasks, ops, git, GitHub, GitLab,
 *  extension tools without an explicit binding to this hook) is refused. */
const TOOLS = new Set(['guide', 'skills', 'knowledge-search', 'knowledge-read', 'history']);

// Public MCP names corresponding to the broker paths above.
export const hookCoreTools = ['bash','view_image','read_guide','knowledge','recall','task_history',
 'list_skills','read_skill','schedule_wake','request_work','web_search'];

const BOUND_ROUTES = new Set(['/result','/failure','/progress','/checkpoint','/idle','/shell','/image','/tools']);
export function hookTools(origin:any) {
 if (!origin.connectionGrantId) return hookCoreTools;
 return ['bash','view_image',...(origin.knowledge==='shared'?['knowledge']:[])];
}

const REFUSED = '外部推送（webhook）建的任务不能使用这个功能：它只能查共享知识、公开网页，在自己的会话里做事；要本人的资料、聊天或权限，用 request_work 登记给本人';

/** A harness's own model relay (the relay itself checks the executor). */
function relay(url: string) {
 return harnessRelayRoutes().some(p => p.endsWith('/') ? url.startsWith(p) : url === p);
}

/** Why a webhook's task may not make this broker call, or null when it may (or the task is not a webhook's). */
export function hookBlock(t: any, url: string, b: any): string | null {
 const origin = taskOrigin(t);
 if (!fromHook(origin)) return null;
 if (relay(url)) return null;
 if (origin.connectionGrantId) {
  if (BOUND_ROUTES.has(url)) return null;
  if (origin.knowledge==='shared' && (url==='/knowledge/read' ||
    (url==='/tool' && ['knowledge-search','knowledge-read'].includes(b?.tool)))) return null;
  if (url==='/tool' && typeof b?.tool==='string' && hookToolAllowed(t,b.tool)) return null;
  return text('This connection cannot use that feature.','当前连接无权使用该功能。');
 }
 if (!URLS.has(url)) return REFUSED;
 if (url === '/tool') {
  const name = typeof b?.tool === 'string' ? b.tool : '';
  if (!TOOLS.has(name) && !hookToolAllowed(t, name)) return REFUSED;
 }
 return null;
}
