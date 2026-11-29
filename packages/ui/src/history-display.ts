import {
  resolveCanonicalHistorySnapshots,
  type UsageHistorySnapshot,
  type UsageSnapshot,
} from '@94ai/core';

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
