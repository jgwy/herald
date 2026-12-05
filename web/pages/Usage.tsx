import { useApp } from '../context';
import { tokens } from '../format';
import type { TokenStats } from '../types';
import { Card, Facts, Stat } from '../components/ui';
import { PageHeader } from './PageHeader';
import { loadedExtensions } from '../extensions';
import { UsageScenes } from './UsageScenes';

function TokenBreakdown({ stats }: { stats?: TokenStats }) {
  if (!stats) return <p className="muted small">暂无数据</p>;
  return (
    <Facts
      items={[
        ['轮次', stats.runs],
        ['新输入', tokens(stats.input + stats.cacheWrite)],
        ['缓存读取', tokens(stats.cacheRead)],
        ['输出', tokens(stats.output)],
        ['最大上下文', tokens(stats.maxContext)],
        ['按 API 价折合', `$${stats.apiEquivalentUsd}`],
      ]}
    />
  );
}

export function Usage() {
  const { state } = useApp();
  const day = state.claudeTokens?.day;
  const month = state.claudeTokens?.month;

  return (
    <>
      <PageHeader title="用量" subtitle="Claude Code 走账号订阅，不按 token 计费；折合金额仅供参考，订阅余量请在 claude.ai 查看。" />
      <div className="stats">
        <Stat label="Claude 近 24 小时" value={tokens(day?.total)} foot={`${day?.runs || 0} 轮`} />
        <Stat label="Claude 本月" value={tokens(month?.total)} foot={`${month?.runs || 0} 轮 · 折合 $${month?.apiEquivalentUsd ?? 0}`} />
      </div>
      <div className="columns">
        <Card title="Claude 近 24 小时"><TokenBreakdown stats={day} /></Card>
        <Card title="Claude 本月"><TokenBreakdown stats={month} /></Card>
      </div>
      <UsageScenes />
      {loadedExtensions(state).map(([name, web]) => web.usage && <web.usage key={name} />)}
    </>
  );
}
