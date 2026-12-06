import { constants } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import {
  HISTORY_HORIZON_DAYS,
  isWithinCalendarWindow,
  shiftDateKey,
  toLocalDateKey,
  type DailyCompletenessReason,
  type DailyUsageAggregate,
  type IncompleteDateRange,
  type UsagePeriodAggregate,
} from '@94ai/core';
import type { ProviderHistoryInput } from './history';

export const MAX_CACHE_BYTES = 64 * 1024 * 1024;

/** Dates whose usage a source may hold but could not be fully read. `from` is absent when unprovable. */
export type CoverageGap = IncompleteDateRange;

export function gapReason(date: string, gaps: readonly CoverageGap[]): DailyCompletenessReason | undefined {
  let reason: DailyCompletenessReason | undefined;
  for (const gap of gaps) {
    if (date > gap.to || (gap.from && date < gap.from)) continue;
    if (!gap.from) return 'source_coverage_unbounded';
    reason = 'source_incomplete';
  }
  return reason;
}

export function totals(rows: Array<{ tokens: number; estimatedCostUsd?: number }>): UsagePeriodAggregate | undefined {
  if (!rows.length) return undefined;
  const tokens = rows.reduce((sum, row) => sum + row.tokens, 0);
  if (!Number.isSafeInteger(tokens)) return undefined;
  const hasAllCosts = rows.every((row) => row.estimatedCostUsd !== undefined);
  return { tokens, ...(hasAllCosts ? { estimatedCostUsd: rows.reduce((sum, row) => sum + row.estimatedCostUsd!, 0) } : {}) };
}

/** Builds one provider's device-local history from deduplicated usage observations. */
export function summarizeProviderHistory(
  providerId: string,
  revision: string,
  observations: Iterable<{ at: number; tokens: number; estimatedCostUsd?: number }>,
  today: string,
  deviceId: string,
  gaps: readonly CoverageGap[],
): ProviderHistoryInput | undefined {
  const rows = new Map<string, Array<{ tokens: number; estimatedCostUsd?: number }>>();
  for (const item of observations) {
    const date = toLocalDateKey(item.at);
    if (!isWithinCalendarWindow(date, today, HISTORY_HORIZON_DAYS)) continue;
    const day = rows.get(date) ?? [];
    day.push(item);
    rows.set(date, day);
  }
  // Only days with observed records get a row; a day without evidence is omitted, never written as zero.
  const daily = [...rows].sort(([a], [b]) => a.localeCompare(b)).flatMap(([date, day]): DailyUsageAggregate[] => {
    const value = totals(day);
    if (!value) return [];
    const reason = gapReason(date, gaps);
    if (reason) return [{ date, tokens: value.tokens, finalized: false, completeness: 'partial', completenessReason: reason }];
    return [{ date, tokens: value.tokens, finalized: date < today,
      ...(value.estimatedCostUsd !== undefined ? { estimatedCostUsd: value.estimatedCostUsd } : {}),
    }];
  });
  if (!daily.length) return undefined;
  const todayTotal = totals(daily.filter((item) => item.date === today));
  const yesterday = totals(daily.filter((item) => item.date === shiftDateKey(today, -1)));
  const last30Days = totals(daily.filter((item) => isWithinCalendarWindow(item.date, today, 30)));
  return {
    providerId,
    sourceScope: 'device-local',
    sourceId: `${providerId}:local-usage:${deviceId}`,
    // Completeness is reported per day, so one unreadable file cannot hold back provable days.
    sourceRevision: revision,
    periods: {
      ...(todayTotal ? { today: todayTotal } : {}),
      ...(yesterday ? { yesterday } : {}),
      ...(last30Days ? { last30Days } : {}),
    },
    daily,
    ...(gaps.length ? { incompleteRanges: [...new Map(gaps.map((gap) => [JSON.stringify(gap), gap])).values()] } : {}),
  };
}

/** Reads a private (0600, non-symlink, bounded) JSON cache. Missing or unusable caches read as undefined. */
export async function readPrivateCache(cachePath: string): Promise<unknown> {
  let handle;
  try {
    handle = await open(cachePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const file = await handle.stat();
    if (!file.isFile() || file.size > MAX_CACHE_BYTES || (file.mode & 0o077) !== 0) return undefined;
    return JSON.parse(await handle.readFile('utf8')) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  } finally {
    await handle.close();
  }
}

/** Atomically replaces a private cache file. */
export async function writePrivateCache(cachePath: string, value: unknown): Promise<void> {
  const payload = JSON.stringify(value);
  if (Buffer.byteLength(payload) > MAX_CACHE_BYTES) throw new Error('local_history_cache_full');
  const temporary = `${cachePath}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(payload); } finally { await handle.close(); }
    await rename(temporary, cachePath);
  } finally {
    await rm(temporary, { force: true });
  }
}
