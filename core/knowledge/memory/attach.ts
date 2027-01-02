// Default automatic memory and knowledge-page attachment for Herald.
// Deployments can customize candidate scoring via registerMemoryRanker() or replace composition via registerHostMemory().
import {t as tr} from '../../i18n/context.ts';
import {readSpace} from '../../access/disclosure.ts';
import {kbSearch} from '../kb.ts';
import {keywords, searchCandidates} from './recall.ts';
import {clip, origin, sg} from './episodes.ts';
import {scoreEpisode} from './ranking.ts';

export const episodeLine = (e: any) => {
 const who = e.asker ? ' · ' + e.asker : '';
 const trace = String(e.traces || '').split('；', 1)[0];
 const detail = trace && !/^(?:用到|链接)：/.test(trace) ? `（${clip(trace, 60)}）` : '';
 return `- [${sg(e.created)} · ${e.place}${who}] ${clip(e.title, 50)} → ${clip(e.outcome, 110)}${detail}（#${e.task_id.slice(0, 8)}）`;
};

const MAX_RELEVANT = 5;

/** Memory block attached to a message plus matching knowledge pages. */
export function relatedMemory(t: any, scopes: string[]) {
 const o = origin(t);
 const kws = keywords(`${t.title || ''}\n${t.prompt || ''}`);
 const pool = searchCandidates(scopes, t, kws, {limit: 120});
 const relevant = pool.map(e => ({e, s: scoreEpisode(e, kws, o.chatId || null, 'attach')}))
   .filter(x => x.s > 0)
   .sort((a, b) => b.s - a.s)
   .slice(0, MAX_RELEVANT)
   .map(x => x.e);
 const relevantIds = new Set(relevant.map(e => e.task_id));
 const parts: string[] = [];
 if (relevant.length) parts.push(`${tr('[Related memories] Prior answers may be outdated. Use recall id=<id> to read details.','【相关记忆】你以前做过的、和这条有关的事（是你当时的答复，可能已被纠正；细节用 recall id=<#编号> 读全文）：')}\n${relevant.map(episodeLine).join('\n')}`);
 if (kws.length) {
  try {
   const pages = (kbSearch(readSpace(t), kws.slice(0, 6).join(' '), 6) as any[])
    .filter((p: any) => scopes.includes(p.scope) || p.scope === 'shared')
    .slice(0, 3);
   if (pages.length) parts.push(`${tr('[Related pages] Read these before answering.','【相关知识页】先读再答，别凭印象说不知道：')}\n${pages.map(p => `- ${p.path || p.id}：${clip(p.title, 60)}${p.summary ? `——${clip(p.summary, 120)}` : ''}`).join('\n')}`);
  } catch {}
 }
 return {text: parts.join('\n'), relevantIds, kws};
}
