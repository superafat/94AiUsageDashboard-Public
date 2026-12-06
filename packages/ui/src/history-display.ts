import {
  resolveCanonicalHistorySnapshots,
  type UsageHistorySnapshot,
  type UsageSnapshot,
} from '@94ai/core';

export function isPartialHistory(snapshot: UsageHistorySnapshot): boolean {
  return /^local-(?:codex|claude|antigravity)-v1-partial$/.test(snapshot.sourceRevision ?? '');
}

/** True when some day is partial, unverified or in conflict. Older documents carry no marker. */
export function hasUnsettledDays(snapshot: UsageHistorySnapshot): boolean {
  return snapshot.daily.some((day) => day.completeness !== undefined);
}

/** Distinct dates that canonical resolution excluded because several unrelated devices reported them. */
export function ambiguousOverlapDayCount(canonicalItems: UsageHistorySnapshot[]): number {
  return new Set(canonicalItems.flatMap((item) => item.ambiguousOverlapDates ?? [])).size;
}

export function ambiguousOverlapNotice(dayCount: number): string {
  return `有 ${dayCount} 天的資料同時來自多台無法確認關係的裝置，這些日期不計入統計，其餘日期照常顯示。`;
}

/**
 * Resolves history records for presentation.
 * Delegates accounting and deduplication to the core domain layer.
 */
export function historyForDisplay(
  historyItems: UsageHistorySnapshot[],
  usageItems: UsageSnapshot[] = [],
  nowMs = Date.now(),
): UsageHistorySnapshot[] {
  void usageItems;
  return resolveCanonicalHistorySnapshots(historyItems, { now: new Date(nowMs) });
}
