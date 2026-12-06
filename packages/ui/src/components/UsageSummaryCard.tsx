import { summarizeHistory, type UsageHistorySnapshot, type UsageSnapshot } from '@94ai/core';
import { ambiguousOverlapDayCount, ambiguousOverlapNotice, hasUnsettledDays, historyForDisplay, isPartialHistory } from '../history-display';

function tokenLabel(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

export function UsageSummaryCard({ items, usageItems = [], now, onOpen }: { items: UsageHistorySnapshot[]; usageItems?: UsageSnapshot[]; now: Date; onOpen: () => void }) {
  const canonicalItems = historyForDisplay(items.filter((item) => !isPartialHistory(item)), usageItems, now.getTime());
  const partial = items.some(isPartialHistory);
  // Raw documents: canonical resolution drops carried (source_changed) days, which must still be announced.
  const unsettledDays = items.filter((item) => !isPartialHistory(item)).some(hasUnsettledDays);
  const conflicts = canonicalItems.filter((item) => item.hasConflict || item.uncertainCoverage);
  const overlapDays = ambiguousOverlapDayCount(canonicalItems);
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
      <strong>{summaries.length > 0 ? <>{tokenLabel(tokens)} <small>tokens</small></> : '尚無歷史資料'}</strong>
      <p>{cost === undefined ? '費用資料累積中' : `估算 API 等值費用約 US$${cost.toFixed(2)}`}</p>
      {partial ? <p role="status">部分歷史資料仍在讀取</p> : null}
      {unsettledDays ? <p role="status">部分日期資料未完成確認</p> : null}
      {overlapDays > 0 ? <p role="status" aria-label="部分日期不計入統計">{ambiguousOverlapNotice(overlapDays)}</p> : null}
      {conflictNotice ? (
        <div className="usage-summary-card__warning" role="status" aria-label="資料衝突警告">
          <small>⚠️ {conflictNotice}</small>
        </div>
      ) : null}
    </div>
    <button type="button" className="round-arrow" aria-label="查看使用統計" onClick={onOpen}>›</button>
  </section>;
}
