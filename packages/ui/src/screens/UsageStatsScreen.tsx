import { useMemo, useState } from 'react';
import { formatTokens, summarizeHistory, type UsageHistorySnapshot, type UsagePeriod, type UsageSnapshot } from '@94ai/core';
import { PeriodSelector } from '../components/PeriodSelector';
import { UsageTrendChart } from '../components/UsageTrendChart';
import { ambiguousOverlapDayCount, ambiguousOverlapNotice, hasUnsettledDays, historyForDisplay, isPartialHistory } from '../history-display';
import { FAMILY_DISPLAY_NAMES, providerFamily } from '../provider-display';

function providerLabel(providerId: string): string {
  const family = providerFamily(providerId);
  const scopeIndex = providerId.indexOf('@');
  const rawBase = scopeIndex >= 0 ? providerId.slice(0, scopeIndex) : providerId;
  const base = family === 'other' ? rawBase : FAMILY_DISPLAY_NAMES[family];
  const scope = scopeIndex >= 0 ? providerId.slice(scopeIndex + 1).trim() : '';
  return scope ? `${base} · ${scope}` : base;
}

function historyLabel(item: UsageHistorySnapshot, items: UsageHistorySnapshot[]): string {
  const sameProvider = items
    .filter((candidate) => candidate.providerId === item.providerId)
    .sort((a, b) => a.deviceId.localeCompare(b.deviceId));
  if (sameProvider.length <= 1) return providerLabel(item.providerId);
  const index = sameProvider.findIndex((candidate) => candidate.deviceId === item.deviceId);
  return `${providerLabel(item.providerId)} · Mac ${index >= 0 ? index + 1 : 1}`;
}

function recentDates(now: Date, count: number): Set<string> {
  return new Set(Array.from({ length: count }, (_, index) => {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - index, 12);
    return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;
  }));
}

function periodDayCount(period: UsagePeriod): number {
  if (period === '1d') return 1;
  if (period === '7d') return 7;
  if (period === '30d') return 30;
  if (period === '90d') return 90;
  return 180;
}

function combinedDaily(items: UsageHistorySnapshot[], period: UsagePeriod, now: Date) {
  const count = periodDayCount(period);
  const dates = recentDates(now, count);
  const totals = new Map<string, number>();
  for (const item of items) {
    if (item.hasConflict || item.uncertainCoverage) continue;
    for (const day of item.daily) {
      if (dates.has(day.date)) totals.set(day.date, (totals.get(day.date) ?? 0) + day.tokens);
    }
  }
  return [...totals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, tokens]) => ({ date, tokens, finalized: date !== [...dates][0] }));
}

export function UsageStatsScreen({ items, usageItems = [], now, historyUnavailable }: { items: UsageHistorySnapshot[]; usageItems?: UsageSnapshot[]; now: Date; historyUnavailable?: boolean }) {
  const [period, setPeriod] = useState<UsagePeriod>('7d');
  const canonicalItems = useMemo(() => historyForDisplay(items.filter((item) => !isPartialHistory(item)), usageItems, now.getTime()), [items, usageItems, now]);
  const partial = items.some(isPartialHistory);
  // Raw documents: canonical resolution drops carried (source_changed) days, which must still be announced.
  const unsettledDays = useMemo(() => items.filter((item) => !isPartialHistory(item)).some(hasUnsettledDays), [items]);
  const conflicts = useMemo(() => canonicalItems.filter((item) => item.hasConflict || item.uncertainCoverage), [canonicalItems]);
  const overlapDays = useMemo(() => ambiguousOverlapDayCount(canonicalItems), [canonicalItems]);
  const rows = useMemo(() => canonicalItems.map((item) => ({ item, summary: summarizeHistory(item, period, now) })), [canonicalItems, period, now]);
  const relevant = rows.filter((row) => row.summary.daysWithData > 0 || row.summary.tokens > 0 || row.item.hasConflict || row.item.uncertainCoverage);
  const confirmed = relevant.filter(({ item }) => !item.hasConflict && !item.uncertainCoverage);
  const tokens = confirmed.reduce((sum, row) => sum + row.summary.tokens, 0);
  const costComplete = relevant.length > 0 && relevant.every((row) => row.summary.costComplete);
  const cost = costComplete ? confirmed.reduce((sum, row) => sum + (row.summary.estimatedCostUsd ?? 0), 0) : undefined;
  const main = [...confirmed].sort((a, b) => b.summary.tokens - a.summary.tokens)[0];
  const relevantItems = relevant.map((row) => row.item);
  const trend = combinedDaily(canonicalItems, period, now);
  const requestedDays = periodDayCount(period);
  const isPartial = trend.length > 0 && trend.length < requestedDays;

  return <section className="product-screen usage-stats-screen">
    <header className="screen-heading"><div><p className="screen-eyebrow">AI 使用歷史</p><h1>使用統計</h1><p>掌握 Token 用量與 API 等值估算費用。</p></div></header>
    <PeriodSelector value={period} onChange={setPeriod} />
    {partial ? <div className="history-coverage-notice" role="status" aria-label="部分歷史資料仍在讀取"><span>部分歷史資料仍在讀取。統計顯示已完成收集的來源。</span></div> : null}
    {unsettledDays ? <div className="history-coverage-notice" role="status" aria-label="部分日期資料未完成確認"><span>部分日期的資料不完整、未確認或兩個來源數字不一致，這些日期顯示目前已知的數字。</span></div> : null}
    {overlapDays > 0 ? <div className="history-coverage-notice" role="status" aria-label="部分日期不計入統計"><span>{ambiguousOverlapNotice(overlapDays)}</span></div> : null}
    {historyUnavailable ?<div className="home-alert" role="status"><strong>歷史 Token 統計暫時無法讀取</strong><span>若有上次收到的統計，會繼續顯示。</span></div> : null}
    {conflicts.length > 0 ? (
      <div className="history-conflict-notice" role="alert" aria-label="資料衝突警告">
        <strong>⚠️ 歷史資料異常警示</strong>
        <p>
          {conflicts.some((c) => c.conflictReason === 'payload_mismatch')
            ? '偵測到同一修訂版本存在不一致資料負載（payload_mismatch）。為避免捏造數據，衝突來源已閉合保護，不計入未確認總量。'
            : '偵測到跨裝置歷史資料涵蓋範圍未明（ambiguous_overlap）。為防止雙重計數，重疊來源已閉合保護。'}
        </p>
      </div>
    ) : null}
    {isPartial ? (
      <div className="history-coverage-notice" role="status" aria-label="歷史資料涵蓋範圍">
        <span>資料涵蓋範圍：實際有資料的 {trend.length} 個日期（{trend[0]?.date.replaceAll('-', '/')} ～ {trend.at(-1)?.date.replaceAll('-', '/')}），其餘天數隨每日同步自然累積，不捏造歷史。</span>
      </div>
    ) : null}
    <div className="stats-summary-grid">
      <section className="metric-summary" aria-label="Token 使用量"><span>Token 使用量</span><strong>{confirmed.length ? formatTokens(tokens) : '資料未取得'}</strong>{confirmed.length ? <small>tokens</small> : null}</section>
      <section className="metric-summary metric-summary--cost" aria-label="估算 API 等值費用"><span>估算 API 等值費用</span><strong>{cost === undefined ? '費用資料累積中' : `US$${cost.toFixed(2)}`}</strong><small>依本機使用紀錄與模型價格估算</small></section>
      <section className="metric-summary" aria-label="主要使用來源"><span>主要使用來源</span><strong>{main ? historyLabel(main.item, relevantItems) : '尚無資料'}</strong><small>{main ? `${formatTokens(main.summary.tokens)} tokens` : '等待 Mac 同步'}</small></section>
    </div>
    {trend.length ? <UsageTrendChart daily={trend} /> : <div className="state-card">尚無歷史資料</div>}

    <section className="history-breakdown"><div className="section-title-row"><div><p className="screen-eyebrow">資料來源</p><h2>來源分布</h2></div></div>
      <div className="history-provider-grid">
        {relevant.length ? relevant.map(({ item, summary }) => {
          const isConflicted = item.hasConflict || item.uncertainCoverage;
          return (
            <article className={`history-provider-card${isConflicted ? ' history-provider-card--conflict' : ''}`} key={`${item.deviceId}:${item.providerId}`}>
              <div>
                <span className="provider-dot" data-family={providerFamily(item.providerId)} />
                <strong>{historyLabel(item, relevantItems)}</strong>
              </div>
              {isConflicted ? (
                <>
                  <strong className="conflict-badge">⚠️ 資料衝突 ({item.conflictReason ?? '未明涵蓋'})</strong>
                  <span className="conflict-status">暫不計入統計</span>
                </>
              ) : (
                <>
                  <strong>{formatTokens(summary.tokens)}</strong>
                  <span>{summary.estimatedCostUsd === undefined ? '費用資料累積中' : `約 US$${summary.estimatedCostUsd.toFixed(2)}`}</span>
                </>
              )}
            </article>
          );
        }) : <p className="empty-inline">尚無歷史資料</p>}
      </div>
    </section>
  </section>;
}
