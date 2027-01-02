import { useApp } from '../context';
import { formatCount, formatMoney, formatRate, tokens } from '../format';
import type { TokenStats } from '../types';
import { Badge, Card, Facts, Stat } from '../components/ui';
import { PageHeader } from './PageHeader';
import { loadedExtensions } from '../extensions';
import { UsageScenes } from './UsageScenes';

import { createTranslator } from '../i18n';
import messages from '../locales/overview';

const tr = createTranslator(messages);

function hitRateBadge(rate?: number | null) {
  if (rate == null || !Number.isFinite(rate)) return '—';
  const pct = formatRate(rate);
  const tone = rate >= 0.7 ? 'ok' : rate >= 0.35 ? 'warn' : 'muted';
  return <Badge tone={tone}>{pct}</Badge>;
}

function TokenBreakdown({ stats }: { stats?: TokenStats }) {
  if (!stats) return <p className="muted small">{tr('noData')}</p>;
  return (
    <Facts
      items={[
        [tr('turns'), formatCount(stats.runs)],
        [tr('fresh'), tokens(stats.input + stats.cacheWrite)],
        [tr('cacheRead'), tokens(stats.cacheRead)],
        [tr('cacheHit'), hitRateBadge(stats.cacheHitRate)],
        [tr('output'), tokens(stats.output)],
        [tr('maxContext'), tokens(stats.maxContext)],
        [tr('equivalent'), formatMoney(stats.apiEquivalentUsd)],
      ]}
    />
  );
}

export function Usage() {
  const { state } = useApp();
  const summary = state.usageSummary || state.claudeTokens;
  const day = summary?.day;
  const month = summary?.month;
  const multiHarness = (state.harnesses?.length || 0) > 1;
  const dayLabel = multiHarness ? tr('dayUsage') : tr('dayPrimary');
  const monthLabel = multiHarness ? tr('monthUsage') : tr('monthPrimary');
  const subtitle = tr('usageHint');

  return (
    <>
      <PageHeader title={tr('usage')} subtitle={subtitle} />
      <div className="stats">
        <Stat
          label={dayLabel}
          value={tokens(day?.total)}
          foot={tr('cacheFoot', { count: formatCount(day?.runs || 0), rate: formatRate(day?.cacheHitRate) })}
        />
        <Stat
          label={monthLabel}
          value={tokens(month?.total)}
          foot={tr('monthFoot', { count: formatCount(month?.runs || 0), rate: formatRate(month?.cacheHitRate), amount: formatMoney(month?.apiEquivalentUsd ?? 0) })}
        />
      </div>
      <div className="columns">
        <Card title={dayLabel}><TokenBreakdown stats={day} /></Card>
        <Card title={monthLabel}><TokenBreakdown stats={month} /></Card>
      </div>
      <UsageScenes />
      {loadedExtensions(state).map(([name, web]) => web.usage && <web.usage key={name} />)}
    </>
  );
}
