import { summarizeHistory, type UsageHistorySnapshot, type UsageSnapshot } from '@94ai/core';
import { historyForDisplay } from '../history-display';

function tokenLabel(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

export function UsageSummaryCard({ items, usageItems = [], now, onOpen }: { items: UsageHistorySnapshot[]; usageItems?: UsageSnapshot[]; now: Date; onOpen: () => void }) {
  const canonicalItems = historyForDisplay(items, usageItems, now.getTime());
  const conflicts = canonicalItems.filter((item) => item.hasConflict || item.uncertainCoverage);
  const summaries = canonicalItems.map((item) => summarizeHistory(item, '7d', now)).filter((item) => item.daysWithData > 0 || item.tokens > 0);
  const tokens = summaries.reduce((sum, item) => sum + item.tokens, 0);
  const costComplete = summaries.length > 0 && summaries.every((item) => item.costComplete);
  const cost = costComplete ? summaries.reduce((sum, item) => sum + (item.estimatedCostUsd ?? 0), 0) : undefined;

  const conflictNotice = conflicts.length > 0
    ? (conflicts.some((c) => c.conflictReason === 'payload_mismatch')
        ? '歷史資料存在版本衝突，未確認用量已暫停計入'
        : '歷史資料存在涵蓋範圍未明，已閉合保護')
    : undefined;

  return <section className={`usage-summary-card${conflicts.length ? ' usage-summary-card--conflict' : ''}`} aria-label="近 7 天 AI 使用">
    <div className="usage-summary-card__icon" aria-hidden="true"><span /><span /><span /></div>
    <div className="usage-summary-card__body">
      <span>近 7 天 AI 使用</span>
      <strong>{tokenLabel(tokens)} <small>tokens</small></strong>
      <p>{cost === undefined ? '費用資料累積中' : `估算 API 等值費用約 US$${cost.toFixed(2)}`}</p>
      {conflictNotice ? (
        <div className="usage-summary-card__warning" role="status" aria-label="資料衝突警告">
          <small>⚠️ {conflictNotice}</small>
        </div>
      ) : null}
    </div>
    <button type="button" className="round-arrow" aria-label="查看使用統計" onClick={onOpen}>›</button>
  </section>;
}
