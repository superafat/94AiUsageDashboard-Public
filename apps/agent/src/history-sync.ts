import {
  parseUsageHistorySnapshot,
  HISTORY_HORIZON_DAYS,
  toLocalDateKey,
  isWithinCalendarWindow,
  type UsageHistorySnapshot,
} from '@94ai/core';
import type { ProviderHistoryInput } from '@94ai/openusage';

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

function isCostProvenanceCompatible(
  previous: UsageHistorySnapshot | undefined,
  incoming: UsageHistorySnapshot,
): boolean {
  if (!previous) return false;
  // If either has sourceRevision, both must match
  if (previous.sourceRevision || incoming.sourceRevision) {
    if (!previous.sourceRevision || !incoming.sourceRevision || previous.sourceRevision !== incoming.sourceRevision) {
      return false;
    }
  }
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
  // If either has coveredDeviceIds, both must match
  const prevDevs = (previous.coveredDeviceIds ?? []).slice().sort().join(',');
  const incDevs = (incoming.coveredDeviceIds ?? []).slice().sort().join(',');
  if (prevDevs !== incDevs) {
    return false;
  }
  return true;
}

export function mergeHistory(
  previous: UsageHistorySnapshot | undefined,
  incoming: UsageHistorySnapshot,
  timeZone?: string,
): UsageHistorySnapshot {
  if (previous && !sameIdentity(previous, incoming)) {
    throw new Error('history identity mismatch');
  }

  const mergedByDate = new Map(previous ? previous.daily.map((item) => [item.date, item]) : []);
  const provenanceCompatible = isCostProvenanceCompatible(previous, incoming);
  for (const item of incoming.daily) {
    const prior = mergedByDate.get(item.date);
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

  // Anchor ONLY from trusted sync timestamp converted to local calendar date; never from daily rows
  const anchorDateKey = toLocalDateKey(incoming.syncedAt, timeZone);

  // Filter all rows to [anchor-179, anchor], preserving sparse rows
  const daily = [...mergedByDate.values()]
    .filter((item) => isWithinCalendarWindow(item.date, anchorDateKey, HISTORY_HORIZON_DAYS))
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-HISTORY_HORIZON_DAYS);

  return parseUsageHistorySnapshot({
    ...(previous?.sourceScope ? { sourceScope: previous.sourceScope } : {}),
    ...(previous?.sourceId ? { sourceId: previous.sourceId } : {}),
    ...(previous?.sourceRevision ? { sourceRevision: previous.sourceRevision } : {}),
    ...(previous?.replacedDeviceId ? { replacedDeviceId: previous.replacedDeviceId } : {}),
    ...(previous?.lineage ? { lineage: previous.lineage } : {}),
    ...(previous?.coveredDeviceIds ? { coveredDeviceIds: previous.coveredDeviceIds } : {}),
    ...incoming,
    daily,
  });
}
