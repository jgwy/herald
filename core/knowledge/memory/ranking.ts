// Host-side scoring happens after the query applies visibility and candidate limits.
// Only field matches cross this boundary. The caller retains the original episode.
type Hit = Readonly<{
 length: number;
 title: boolean;
 request: boolean;
 outcome: boolean;
 traces: boolean;
 people: boolean;
}>;
type Purpose = 'search' | 'attach' | 'hint';
export type MemoryRanker = (signals: Readonly<{
 hits: readonly Hit[];
 sameChat: boolean;
 ageDays: number;
 purpose: Purpose;
}>) => number;

let ranker: MemoryRanker | undefined;
export function registerMemoryRanker(fn: MemoryRanker) {
 if (ranker && ranker !== fn) throw Error('A memory ranker is already active');
 ranker = fn;
}

type Episode = {
 title: string; request: string; outcome: string; traces: string;
 asker: string; place: string; created: string; chat_id: string | null;
};

export function scoreEpisode(e: Episode, terms: string[], chatId: string | null, purpose: Purpose) {
 const lower = (x: string) => String(x || '').toLowerCase();
 const title = lower(e.title), request = lower(e.request), outcome = lower(e.outcome);
 const traces = lower(e.traces), people = lower(e.asker) + ' ' + lower(e.place);
 const hits: Hit[] = [];
 for (const k of terms) {
  const hit = {length: k.length, title: title.includes(k), request: request.includes(k),
   outcome: outcome.includes(k), traces: traces.includes(k), people: people.includes(k)};
  if (hit.title || hit.request || hit.outcome || hit.traces || hit.people) hits.push(hit);
 }
 if (!hits.length) return 0;

 // Prefer coverage of distinct terms and title matches, retaining retrieval order on ties.
 const base = hits.length + hits.filter(h => h.title).length;
 const fallback = purpose === 'hint' && base < 2 ? 0 : base;
 if (!ranker) return fallback;
 try {
  const elapsed = Date.now() - Date.parse(e.created);
  const ageDays = Number.isFinite(elapsed) ? Math.max(0, elapsed / 86400e3) : 0;
  const score = ranker({hits, sameChat: !!chatId && e.chat_id === chatId, ageDays, purpose});
  return Number.isFinite(score) ? score : fallback;
 } catch {
  return fallback;
 }
}
