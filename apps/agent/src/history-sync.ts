import { createHash } from 'node:crypto';
import {
  isCarriedDay,
  parseUsageHistorySnapshot,
  HISTORY_HORIZON_DAYS,
  toLocalDateKey,
  shiftDateKey,
  type DailyCompletenessReason,
  type DailyUsageAggregate,
  type IncompleteDateRange,
  isWithinCalendarWindow,
  type UsageHistorySnapshot,
} from '@94ai/core';
import { isLocalHistoryRevision, type ProviderHistoryInput } from '@94ai/openusage';

export interface HistorySyncContext {
  userId: string;
  deviceId: string;
  syncedAt: string;
}

export function resolveSourceId(
  input: Pick<ProviderHistoryInput, 'providerId' | 'sourceScope' | 'sourceId'>,
  deviceId: string,
): string | undefined {
  const scope = input.sourceScope;
  const currentId = input.sourceId;

  if (!scope) {
    return currentId;
  }

  const genericForm = `${input.providerId}:${scope}`;

  if (scope === 'device-local' || scope === 'unknown') {
    if (!currentId || currentId === genericForm) {
      return `${input.providerId}:${scope}:${deviceId}`;
    }
    return currentId;
  }

  if (scope === 'account-wide') {
    if (!currentId || currentId === genericForm) {
      return `${input.providerId}:account-wide`;
    }
    return currentId;
  }

  if (scope === 'combined') {
    if (!currentId || currentId === genericForm) {
      return `${input.providerId}:combined`;
    }
    return currentId;
  }

  return currentId;
}

export function buildHistorySnapshot(input: ProviderHistoryInput, ctx: HistorySyncContext): UsageHistorySnapshot {
  const sourceId = resolveSourceId(input, ctx.deviceId);
  return parseUsageHistorySnapshot({
    schemaVersion: 1,
    userId: ctx.userId,
    deviceId: ctx.deviceId,
    providerId: input.providerId,
    syncedAt: ctx.syncedAt,
    currency: 'USD',
    periods: input.periods,
    daily: input.daily,
    ...(input.sourceScope ? { sourceScope: input.sourceScope } : {}),
    ...(sourceId ? { sourceId } : {}),
    ...(input.sourceRevision ? { sourceRevision: input.sourceRevision } : {}),
    ...(input.coveredDeviceIds ? { coveredDeviceIds: input.coveredDeviceIds } : {}),
  });
}

function sameIdentity(a: UsageHistorySnapshot, b: UsageHistorySnapshot): boolean {
  return a.userId === b.userId && a.deviceId === b.deviceId && a.providerId === b.providerId;
}

function isHistorySourceCompatible(
  previous: UsageHistorySnapshot | undefined,
  incoming: UsageHistorySnapshot,
): boolean {
  if (!previous) return false;
  // If either has sourceId, both must match
  if (previous.sourceId || incoming.sourceId) {
    if (!previous.sourceId || !incoming.sourceId || previous.sourceId !== incoming.sourceId) {
      return false;
    }
  }
  // If either has sourceScope, both must match
  if (previous.sourceScope || incoming.sourceScope) {
    if (!previous.sourceScope || !incoming.sourceScope || previous.sourceScope !== incoming.sourceScope) {
      return false;
    }
  }
  // Covered-device identity is compared as serialized lists: IDs may contain commas.
  const prevDevs = JSON.stringify((previous.coveredDeviceIds ?? []).slice().sort());
  const incDevs = JSON.stringify((incoming.coveredDeviceIds ?? []).slice().sort());
  return prevDevs === incDevs;
}

/** Opaque, stable key of a legacy source identity (scope, id and covered devices; not its revision). */
function sourceKey(snapshot: UsageHistorySnapshot): string {
  return createHash('sha256')
    .update(JSON.stringify([snapshot.sourceScope ?? null, snapshot.sourceId ?? null, (snapshot.coveredDeviceIds ?? []).slice().sort()]))
    .digest('hex')
    .slice(0, 32);
}

function withoutCompleteness(row: DailyUsageAggregate): DailyUsageAggregate {
  return {
    date: row.date,
    tokens: row.tokens,
    ...(row.estimatedCostUsd === undefined ? {} : { estimatedCostUsd: row.estimatedCostUsd }),
    finalized: row.finalized,
  };
}

function unverified(row: DailyUsageAggregate, reason: DailyCompletenessReason): DailyUsageAggregate {
  return { ...withoutCompleteness(row), finalized: false, completeness: 'unverified', completenessReason: reason };
}

function partialOf(row: DailyUsageAggregate, reason: DailyCompletenessReason): DailyUsageAggregate {
  return { ...withoutCompleteness(row), finalized: false, completeness: 'partial', completenessReason: reason };
}

interface ReconcileContext {
  /** The date was reported by the previous (legacy) collector, or is at or before its handoff cutoff. */
  legacyOwned: boolean;
  conflictReason: DailyCompletenessReason;
  cloudRevision: string | undefined;
  nativeRevision: string;
  provenanceCompatible: boolean;
}

/** Keeps the synced cloud value and records both observations; neither number is proven correct. */
function conflicted(prior: DailyUsageAggregate, item: DailyUsageAggregate, ctx: ReconcileContext): DailyUsageAggregate {
  return {
    ...withoutCompleteness(prior),
    completeness: 'conflict',
    completenessReason: ctx.conflictReason,
    conflict: {
      ...(ctx.cloudRevision ? { cloudSourceRevision: ctx.cloudRevision } : {}),
      nativeTokens: item.tokens,
      ...(item.estimatedCostUsd === undefined ? {} : { nativeEstimatedCostUsd: item.estimatedCostUsd }),
      nativeSourceRevision: ctx.nativeRevision,
    },
  };
}

function adopted(item: DailyUsageAggregate, prior: DailyUsageAggregate, ctx: ReconcileContext): DailyUsageAggregate {
  const keepCost = item.estimatedCostUsd === undefined && prior.estimatedCostUsd !== undefined
    && prior.tokens === item.tokens && ctx.provenanceCompatible;
  return { ...withoutCompleteness(item), ...(keepCost ? { estimatedCostUsd: prior.estimatedCostUsd } : {}) };
}

/**
 * Reconciles a native observation with a stored row. Returns undefined when the row stays exactly as stored.
 * A stored value is only replaced by agreement, or by the same collector's own unsettled running total
 * growing; every other disagreement is kept as a conflict with both values.
 */
function reconcile(
  prior: DailyUsageAggregate,
  item: DailyUsageAggregate,
  itemPartial: boolean,
  ctx: ReconcileContext,
): DailyUsageAggregate | undefined {
  const settles = item.finalized && !itemPartial;
  // Strict rows: settled ones, rows already unverified or in conflict, and anything the legacy collector owns.
  const strict = ctx.legacyOwned || prior.finalized || prior.completeness === 'unverified' || prior.completeness === 'conflict';
  const partialReason = item.completenessReason ?? 'source_incomplete';
  if (settles) {
    if (item.tokens === prior.tokens) {
      if (prior.finalized && !prior.completeness) return undefined;
      return adopted(item, prior, ctx);
    }
    // Only the same collector's unsettled lower bound may grow into its complete count.
    if (!strict && item.tokens > prior.tokens) return adopted(item, prior, ctx);
    return conflicted(prior, item, ctx);
  }
  // From here the native value is only a lower bound for the day.
  if (prior.completeness === 'conflict') return undefined;
  if (prior.finalized) {
    if (item.tokens > prior.tokens) return conflicted(prior, item, ctx);
    // A native gap says nothing about another collector's settled day; a native settled day loses its proof.
    return itemPartial && !ctx.legacyOwned ? unverified(prior, partialReason) : undefined;
  }
  if (strict) return unverified(prior, itemPartial ? partialReason : 'native_not_final');
  if (item.tokens >= prior.tokens && !(itemPartial && prior.estimatedCostUsd !== undefined)) {
    return itemPartial ? partialOf(item, partialReason) : adopted(item, prior, ctx);
  }
  return itemPartial ? partialOf(prior, partialReason) : undefined;
}

function rangeReason(date: string, ranges: readonly IncompleteDateRange[]): DailyCompletenessReason | undefined {
  let reason: DailyCompletenessReason | undefined;
  for (const range of ranges) {
    if (date > range.to || (range.from && date < range.from)) continue;
    if (range.reason === 'source_coverage_unbounded') return range.reason;
    reason = range.reason;
  }
  return reason;
}

function localHistoryPeriods(
  daily: DailyUsageAggregate[],
  anchor: string,
): UsageHistorySnapshot['periods'] {
  const dayTotals = (item: DailyUsageAggregate) => ({
    tokens: item.tokens,
    ...(item.estimatedCostUsd === undefined ? {} : { estimatedCostUsd: item.estimatedCostUsd }),
  });
  const today = daily.find((item) => item.date === anchor);
  const yesterday = daily.find((item) => item.date === shiftDateKey(anchor, -1));
  const month = daily.filter((item) => isWithinCalendarWindow(item.date, anchor, 30));
  const monthHasCost = month.every((item) => item.estimatedCostUsd !== undefined);
  return {
    ...(today ? { today: dayTotals(today) } : {}),
    ...(yesterday ? { yesterday: dayTotals(yesterday) } : {}),
    ...(month.length ? {
      last30Days: {
        tokens: month.reduce((sum, item) => sum + item.tokens, 0),
        ...(monthHasCost ? { estimatedCostUsd: month.reduce((sum, item) => sum + item.estimatedCostUsd!, 0) } : {}),
      },
    } : {}),
  };
}

export interface MergeHistoryOptions {
  /** Date ranges the native collector could not fully read in this scan. */
  incompleteRanges?: readonly IncompleteDateRange[];
}

/**
 * Legacy (OpenUsage) pipeline: rows accumulate only within one source identity. When the identity changes,
 * rows the new source does not report are kept, marked as carried and not counted, so the across-Macs
 * history is never relabelled as one Mac's, another Mac is never counted twice, and nothing is dropped.
 * A carried row is restored when the source that reported it returns.
 */
function mergeLegacyHistory(
  previous: UsageHistorySnapshot | undefined,
  incoming: UsageHistorySnapshot,
  timeZone: string | undefined,
): UsageHistorySnapshot {
  const compatible = isHistorySourceCompatible(previous, incoming);
  const provenanceCompatible = compatible && previous?.sourceRevision === incoming.sourceRevision;
  const currentKey = sourceKey(incoming);
  const mergedByDate = new Map<string, DailyUsageAggregate>();
  if (previous) {
    const previousKey = sourceKey(previous);
    for (const row of previous.daily) {
      if (isCarriedDay(row)) {
        mergedByDate.set(row.date, row.carriedFrom === currentKey ? withoutCompleteness(row) : row);
      } else {
        mergedByDate.set(row.date, compatible ? row : {
          ...withoutCompleteness(row), completeness: 'unverified', completenessReason: 'source_changed', carriedFrom: previousKey,
        });
      }
    }
  }
  for (const item of incoming.daily) {
    const stored = mergedByDate.get(item.date);
    const prior = stored && !isCarriedDay(stored) ? stored : undefined;
    const canPreserveCost = item.estimatedCostUsd === undefined
      && prior?.estimatedCostUsd !== undefined
      && prior.tokens === item.tokens
      && provenanceCompatible;
    mergedByDate.set(item.date, {
      ...item,
      ...(canPreserveCost ? { estimatedCostUsd: prior.estimatedCostUsd } : {}),
      finalized: item.finalized || Boolean(prior?.finalized),
    });
  }
  const anchorDateKey = toLocalDateKey(incoming.syncedAt, timeZone);
  const daily = [...mergedByDate.values()]
    .filter((item) => isWithinCalendarWindow(item.date, anchorDateKey, HISTORY_HORIZON_DAYS))
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-HISTORY_HORIZON_DAYS);
  return parseUsageHistorySnapshot({
    // Device lineage is independent of the provider's current history source; source labels are not inherited.
    ...(previous?.replacedDeviceId ? { replacedDeviceId: previous.replacedDeviceId } : {}),
    ...(previous?.lineage ? { lineage: previous.lineage } : {}),
    ...incoming,
    daily,
  });
}

export function mergeHistory(
  previous: UsageHistorySnapshot | undefined,
  incoming: UsageHistorySnapshot,
  timeZone?: string,
  options: MergeHistoryOptions = {},
): UsageHistorySnapshot {
  if (previous && !sameIdentity(previous, incoming)) {
    throw new Error('history identity mismatch');
  }

  const native = isLocalHistoryRevision(incoming.sourceRevision);
  const previousNative = isLocalHistoryRevision(previous?.sourceRevision);
  if (previous && previousNative && !native) return previous;
  if (!native) return mergeLegacyHistory(previous, incoming, timeZone);

  const partialSource = Boolean(incoming.sourceRevision?.endsWith('-partial'));
  let cutover: string | undefined;
  if (previous && (previous.sourceScope !== 'device-local' || previous.coveredDeviceIds?.length
    || previous.hasConflict || previous.uncertainCoverage)) {
    // The stored document is not provably this Mac's own usage (e.g. OpenUsage "Across your Macs" without
    // coverage). Keep every day as a carried row — never deleted, never counted, never relabelled as local —
    // and start native history beside it. A native row for a carried date becomes that date's counted value.
    const previousKey = sourceKey(previous);
    previous = {
      ...previous,
      sourceScope: 'device-local',
      daily: previous.daily.map((row) => isCarriedDay(row) ? row : {
        ...withoutCompleteness(row), completeness: 'unverified', completenessReason: 'source_changed', carriedFrom: previousKey,
      }),
    };
    delete previous.coveredDeviceIds;
    delete previous.hasConflict;
    delete previous.conflictReason;
    delete previous.uncertainCoverage;
  }
  if (previous) {
    // Dates up to the previous collector's last reported day stay owned by it. Carry the cutoff through later
    // updates so a native scan can only confirm, settle or dispute those rows, never silently replace them.
    cutover = previousNative
      ? /:after:(\d{4}-\d{2}-\d{2})$/.exec(previous.sourceId ?? '')?.[1]
      : previous.daily.filter((item) => !isCarriedDay(item)).at(-1)?.date;
    if (cutover && incoming.sourceId) {
      incoming = { ...incoming, sourceId: `${incoming.sourceId}:after:${cutover}` };
    }
  }
  const nativeRevision = incoming.sourceRevision ?? '';
  const provenanceCompatible = isHistorySourceCompatible(previous, incoming) && previous?.sourceRevision === incoming.sourceRevision;
  const mergedByDate = new Map(previous ? previous.daily.map((item) => [item.date, item]) : []);
  const observed = new Set<string>();
  for (const item of incoming.daily) {
    observed.add(item.date);
    const stored = mergedByDate.get(item.date);
    // A row carried from an earlier legacy source is another source's evidence, not this document's value.
    const prior = stored && !isCarriedDay(stored) ? stored : undefined;
    const itemPartial = partialSource || item.completeness === 'partial';
    if (!prior) {
      // No stored value for the day (including days older than the legacy history): the native row is the only evidence.
      mergedByDate.set(item.date, itemPartial ? partialOf(item, item.completenessReason ?? 'source_incomplete') : withoutCompleteness(item));
      continue;
    }
    const legacyOwned = Boolean(cutover && item.date <= cutover);
    const conflictReason: DailyCompletenessReason = !previousNative ? 'legacy_native_mismatch'
      : !legacyOwned ? 'native_rescan_mismatch'
        : prior.completeness === 'conflict' && prior.completenessReason ? prior.completenessReason : 'cloud_native_mismatch';
    const cloudRevision = prior.conflict?.cloudSourceRevision
      ?? (!previousNative || !legacyOwned ? previous?.sourceRevision : undefined);
    const reconciled = reconcile(prior, item, itemPartial, { legacyOwned, conflictReason, cloudRevision, nativeRevision, provenanceCompatible });
    if (reconciled) mergedByDate.set(item.date, reconciled);
  }

  // Anchor ONLY from trusted sync timestamp converted to local calendar date; never from daily rows
  const anchorDateKey = toLocalDateKey(incoming.syncedAt, timeZone);
  const ranges = options.incompleteRanges ?? [];
  // Elapsed time never settles a day. Rows this scan did not observe keep their stored values and say why
  // they are not settled; a native day inside a range this scan could not read loses its proof.
  for (const [date, item] of mergedByDate) {
    if (observed.has(date) || isCarriedDay(item) || item.completeness === 'conflict') continue;
    const legacyOwned = Boolean(cutover && date <= cutover);
    const gap = legacyOwned ? undefined : rangeReason(date, ranges);
    if (gap) {
      if (item.finalized) mergedByDate.set(date, unverified(item, gap));
      else if (item.completeness !== 'unverified') mergedByDate.set(date, partialOf(item, gap));
    } else if (!item.finalized && !item.completeness && (legacyOwned || date < anchorDateKey)) {
      mergedByDate.set(date, unverified(item, 'native_not_observed'));
    }
  }

  // Filter all rows to [anchor-179, anchor], preserving sparse rows
  const daily = [...mergedByDate.values()]
    .filter((item) => isWithinCalendarWindow(item.date, anchorDateKey, HISTORY_HORIZON_DAYS))
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-HISTORY_HORIZON_DAYS);

  return parseUsageHistorySnapshot({
    // Device lineage is independent of the provider's current history source; source labels are not inherited.
    ...(previous?.replacedDeviceId ? { replacedDeviceId: previous.replacedDeviceId } : {}),
    ...(previous?.lineage ? { lineage: previous.lineage } : {}),
    ...incoming,
    periods: localHistoryPeriods(daily.filter((item) => !isCarriedDay(item)), anchorDateKey),
    daily,
  });
}
