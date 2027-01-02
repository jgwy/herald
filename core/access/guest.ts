// The fence around CLI tasks (CLI members and visitors run in the isolated `guest` scene): which broker endpoints and
// tools they may reach. Visitors only ask; friends also get the extension tools and routes whose audience includes
// guests (each tool's run() fences further: whose jobs, which commands) and their harness's model relay.
import {OWNER} from '../profile.mjs';
import {guestAllowed, guestRoutes} from '../extensions.ts';
import {harnessRelayRoutes} from '../harness-registry.ts';
import {activeCliTier, tierOfUser} from './who.ts';

const URLS = new Set(['/result', '/failure', '/progress', '/checkpoint', '/shell', '/image', '/guide', '/skills',
 '/idle', '/tool', '/tools', '/recall', '/web-search']);
const TOOLS = new Set(['guide', 'skills']);
const FRIEND_URLS = new Set(['/send', '/schedule']);
/** The core MCP tools a guest task can actually use (null: all of them); the others are left out of its tool list so
 *  they are never called (otherwise guest tasks keep calling tools that are then refused). */
export function guestCoreTools(t: any): string[] | null {
 if (t.space_id !== 'guest') return null;
 const base = ['bash', 'view_image', 'read_guide', 'recall', 'list_skills', 'read_skill', 'web_search'];
 return tierOfUser(cliUserOf(t) || '') === 'visitor' ? base : [...base, 'send_message', 'schedule_wake'];
}
const cliUserOf = (t: any): string | null => { try { return JSON.parse(t.origin || '{}').cliUser || null; } catch { return null; } };
/** A harness's own model relay (its task's harness only: the relay itself checks the executor). */
const relay = (url: string) => harnessRelayRoutes().some(p => p.endsWith('/') ? url.startsWith(p) : url === p);

/** Why a guest task may not make this broker call, or null when it may. */
export function guestBlock(t: any, url: string, b: any): string | null {
 if (t.space_id !== 'guest') return null;
 const user = cliUserOf(t);
 if (!user) return '访客任务缺少身份';
 const tier = activeCliTier(user);
 if (!tier) return '命令行账号已停用';
 const visitor = tier === 'visitor';
 if (visitor && !URLS.has(url) && !relay(url)) return `访客账号只能问问题，不能使用这个功能`;
 // Friends (not visitors) send progress to their own terminal and wake their task later (e.g. when a job ends).
 if (FRIEND_URLS.has(url)) return null;
 if (!URLS.has(url) && !relay(url) && !guestRoutes().has(url)) return `命令行短请求不能使用这个功能（知识库、聊天、群消息只对${OWNER}本人开放）`;
 if (url !== '/tool') return null;
 const tool = String(b?.tool || '');
 // Extension tools whose audience includes 'guest'; their run() fences further (whose jobs, which commands).
 if (visitor && !TOOLS.has(tool)) return `访客账号不能使用 ${tool || '该'} 工具（扩展工具只对成员开放）`;
 if (!TOOLS.has(tool) && !guestAllowed(t, tool)) return `命令行短请求不能使用 ${tool || '该'} 工具`;
 return null;
}
