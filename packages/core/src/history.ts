import { isValidCalendarDate } from './schema';

export type UsagePeriod = '1d' | '7d' | '30d' | '90d' | '180d';
export const HISTORY_HORIZON_DAYS = 180;

/**
 * Optional per-day completeness. Absent means the row is as complete as `finalized` says.
 * - partial: the collector proved some, not all, of the day's usage (tokens are a lower bound).
 * - unverified: an earlier synced value is kept as-is because no source can confirm or replace it.
 * - conflict: two collectors disagree; the synced cloud value is kept and both observations are recorded.
 */
export type DailyCompleteness = 'partial' | 'unverified' | 'conflict';
export const DAILY_COMPLETENESS_REASONS = [
  'source_incomplete',
  'source_coverage_unbounded',
  'native_not_observed',
  'native_not_final',
  'legacy_native_mismatch',
  'native_rescan_mismatch',
  'cloud_native_mismatch',
  'source_changed',
] as const;
export type DailyCompletenessReason = typeof DAILY_COMPLETENESS_REASONS[number];

/** The competing native observation. The row's own tokens and cost remain the synced cloud value. */
export interface DailyUsageConflict {
  cloudSourceRevision?: string;
  nativeTokens: number;
  nativeEstimatedCostUsd?: number;
  nativeSourceRevision: string;
}

export interface DailyUsageAggregate {
  date: string;
  tokens: number;
  estimatedCostUsd?: number;
  finalized: boolean;
  completeness?: DailyCompleteness;
  completenessReason?: DailyCompletenessReason;
  conflict?: DailyUsageConflict;
  /**
   * Opaque key of the legacy source that reported this row before the document's source changed.
   * Such a row is kept for evidence but not counted; it is restored if that source returns.
   */
  carriedFrom?: string;
}

/** Dates a collector could not fully read. `from` is absent when the earliest date is unprovable. */
export interface IncompleteDateRange {
  from?: string;
  to: string;
  reason: 'source_incomplete' | 'source_coverage_unbounded';
}

/** A row kept across a legacy source change belongs to a different source and is never counted. */
export function isCarriedDay(day: DailyUsageAggregate): boolean {
  return day.completenessReason === 'source_changed';
}

export interface UsagePeriodAggregate {
  tokens: number;
  estimatedCostUsd?: number;
}

export type HistorySourceScope = 'device-local' | 'account-wide' | 'combined' | 'unknown';

export interface HistoryLineage {
  replacedDeviceId?: string;
  predecessorDeviceIds?: string[];
  unverified?: boolean;
}

export interface UsageHistorySnapshot {
  schemaVersion: 1;
  userId: string;
  deviceId: string;
  providerId: string;
  syncedAt: string;
  currency: 'USD';
  periods: { today?: UsagePeriodAggregate; yesterday?: UsagePeriodAggregate; last30Days?: UsagePeriodAggregate };
  daily: DailyUsageAggregate[];
  sourceScope?: HistorySourceScope;
  sourceId?: string;
  sourceRevision?: string;
  coveredDeviceIds?: string[];
  lineage?: HistoryLineage;
  replacedDeviceId?: string;
  hasConflict?: boolean;
  conflictReason?: string;
  uncertainCoverage?: boolean;
  /**
   * Resolution-only (set by resolveCanonicalHistorySnapshots, never stored or synced): sorted dates this
   * snapshot reported that other devices with an unproven relationship also reported. Those dates are
   * removed from this snapshot's daily rows and counted from no device. The parser and the Firestore
   * rules reject the field, so it can never be written.
   */
  ambiguousOverlapDates?: string[];
}

export interface UsagePeriodSummary extends UsagePeriodAggregate {
  costComplete: boolean;
  daysWithData: number;
}
const HISTORY_FIELDS = new Set([
  'schemaVersion', 'userId', 'deviceId', 'providerId', 'syncedAt', 'currency', 'periods', 'daily',
  'sourceScope', 'sourceId', 'sourceRevision', 'coveredDeviceIds', 'lineage', 'replacedDeviceId',
  'hasConflict', 'conflictReason', 'uncertainCoverage',
]);
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value) throw new Error(`${label} must be a non-empty string`);
  return value;
}

function nonNegative(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(`${label} must be non-negative`);
  return value;
}

function parsePeriod(value: unknown, label: string): UsagePeriodAggregate | undefined {
  if (value === undefined) return undefined;
  const input = object(value, label);
  for (const key of Object.keys(input)) if (!['tokens', 'estimatedCostUsd'].includes(key)) throw new Error(`unknown ${label} field: ${key}`);
  return { tokens: nonNegative(input.tokens, `${label}.tokens`), ...(input.estimatedCostUsd === undefined ? {} : { estimatedCostUsd: nonNegative(input.estimatedCostUsd, `${label}.estimatedCostUsd`) }) };
}
const DAILY_FIELDS = ['date', 'tokens', 'estimatedCostUsd', 'finalized', 'completeness', 'completenessReason', 'conflict', 'carriedFrom'];
const CARRIED_KEY = /^[a-f0-9]{32}$/;
const CONFLICT_FIELDS = ['cloudSourceRevision', 'nativeTokens', 'nativeEstimatedCostUsd', 'nativeSourceRevision'];
// Revision labels are short machine identifiers (e.g. local-codex-v1 or an ISO timestamp), never free text.
const REVISION_LABEL = /^[A-Za-z0-9._:+-]{1,200}$/;

function revision(value: unknown, label: string): string {
  const text = nonEmptyString(value, label);
  if (!REVISION_LABEL.test(text)) throw new Error(`${label} invalid`);
  return text;
}

function parseConflict(value: unknown, label: string): DailyUsageConflict {
  const input = object(value, label);
  for (const key of Object.keys(input)) if (!CONFLICT_FIELDS.includes(key)) throw new Error(`unknown ${label} field: ${key}`);
  return {
    ...(input.cloudSourceRevision === undefined ? {} : { cloudSourceRevision: revision(input.cloudSourceRevision, `${label}.cloudSourceRevision`) }),
    nativeTokens: nonNegative(input.nativeTokens, `${label}.nativeTokens`),
    ...(input.nativeEstimatedCostUsd === undefined ? {} : { nativeEstimatedCostUsd: nonNegative(input.nativeEstimatedCostUsd, `${label}.nativeEstimatedCostUsd`) }),
    nativeSourceRevision: revision(input.nativeSourceRevision, `${label}.nativeSourceRevision`),
  };
}

function parseDaily(value: unknown, index: number): DailyUsageAggregate {
  const input = object(value, `daily[${index}]`);
  for (const key of Object.keys(input)) if (!DAILY_FIELDS.includes(key)) throw new Error(`unknown daily field: ${key}`);
  const date = nonEmptyString(input.date, `daily[${index}].date`);
  if (!DATE_KEY.test(date)) throw new Error(`daily[${index}].date must be YYYY-MM-DD`);
  if (typeof input.finalized !== 'boolean') throw new Error(`daily[${index}].finalized must be boolean`);
  const { completeness, completenessReason } = input;
  if (completeness !== undefined && !['partial', 'unverified', 'conflict'].includes(completeness as string)) {
    throw new Error(`daily[${index}].completeness invalid`);
  }
  if (completenessReason !== undefined && !(DAILY_COMPLETENESS_REASONS as readonly unknown[]).includes(completenessReason)) {
    throw new Error(`daily[${index}].completenessReason invalid`);
  }
  if ((completeness === undefined) !== (completenessReason === undefined)) {
    throw new Error(`daily[${index}].completeness and completenessReason must be set together`);
  }
  if ((completeness === 'conflict') !== (input.conflict !== undefined)) {
    throw new Error(`daily[${index}].conflict must accompany completeness conflict`);
  }
  const allowedReasons: Record<DailyCompleteness, readonly string[]> = {
    partial: ['source_incomplete', 'source_coverage_unbounded'],
    unverified: ['source_incomplete', 'source_coverage_unbounded', 'native_not_observed', 'native_not_final', 'source_changed'],
    conflict: ['legacy_native_mismatch', 'native_rescan_mismatch', 'cloud_native_mismatch'],
  };
  if (completeness !== undefined && !allowedReasons[completeness as DailyCompleteness].includes(completenessReason as string)) {
    throw new Error(`daily[${index}].completenessReason does not match completeness`);
  }
  const carried = completenessReason === 'source_changed';
  if (carried && completeness !== 'unverified') throw new Error(`daily[${index}] source_changed must be unverified`);
  if (carried !== (input.carriedFrom !== undefined)) throw new Error(`daily[${index}].carriedFrom must accompany source_changed`);
  if (input.carriedFrom !== undefined && (typeof input.carriedFrom !== 'string' || !CARRIED_KEY.test(input.carriedFrom))) {
    throw new Error(`daily[${index}].carriedFrom invalid`);
  }
  // A partial or unverified day can never be presented as settled, except a carried row, which keeps
  // the settled flag its own source gave it and is excluded from totals instead.
  if ((completeness === 'partial' || (completeness === 'unverified' && !carried)) && input.finalized) {
    throw new Error(`daily[${index}] ${completeness as string} day cannot be finalized`);
  }
  return {
    date,
    tokens: nonNegative(input.tokens, `daily[${index}].tokens`),
    ...(input.estimatedCostUsd === undefined ? {} : { estimatedCostUsd: nonNegative(input.estimatedCostUsd, `daily[${index}].estimatedCostUsd`) }),
    finalized: input.finalized,
    ...(completeness === undefined ? {} : {
      completeness: completeness as DailyCompleteness,
      completenessReason: completenessReason as DailyCompletenessReason,
    }),
    ...(input.conflict === undefined ? {} : { conflict: parseConflict(input.conflict, `daily[${index}].conflict`) }),
    ...(input.carriedFrom === undefined ? {} : { carriedFrom: input.carriedFrom as string }),
  };
}

export function parseUsageHistorySnapshot(value: unknown): UsageHistorySnapshot {
  const input = object(value, 'history');
  for (const key of Object.keys(input)) if (!HISTORY_FIELDS.has(key)) throw new Error(`unknown history field: ${key}`);
  if (input.schemaVersion !== 1) throw new Error('history schemaVersion must be 1');
  if (input.currency !== 'USD') throw new Error('history currency must be USD');
  if (typeof input.syncedAt !== 'string' || !Number.isFinite(Date.parse(input.syncedAt))) throw new Error('history syncedAt must be ISO timestamp');
  if (!Array.isArray(input.daily)) throw new Error('history daily must be an array');
  if (input.daily.length > HISTORY_HORIZON_DAYS) throw new Error(`history daily must contain at most ${HISTORY_HORIZON_DAYS} days`);
  const daily = input.daily.map(parseDaily);
  if (new Set(daily.map((item) => item.date)).size !== daily.length) throw new Error('history contains duplicate daily dates');
  const periodsInput = object(input.periods, 'history.periods');
  for (const key of Object.keys(periodsInput)) if (!['today', 'yesterday', 'last30Days'].includes(key)) throw new Error(`unknown history period: ${key}`);
  const validScopes = new Set(['device-local', 'account-wide', 'combined', 'unknown']);
  const sourceScope = input.sourceScope === undefined ? undefined : input.sourceScope;
  if (sourceScope !== undefined && (!validScopes.has(sourceScope as string))) {
    throw new Error('history sourceScope invalid');
  }
  const sourceId = input.sourceId === undefined ? undefined : nonEmptyString(input.sourceId, 'history.sourceId');
  const sourceRevision = input.sourceRevision === undefined ? undefined : nonEmptyString(input.sourceRevision, 'history.sourceRevision');
  const replacedDeviceId = input.replacedDeviceId === undefined ? undefined : nonEmptyString(input.replacedDeviceId, 'history.replacedDeviceId');
  let lineage: HistoryLineage | undefined;
  if (input.lineage !== undefined) {
    const lineageInput = object(input.lineage, 'history.lineage');
    for (const key of Object.keys(lineageInput)) {
      if (!['replacedDeviceId', 'predecessorDeviceIds', 'unverified'].includes(key)) {
        throw new Error(`unknown history lineage field: ${key}`);
      }
    }
    lineage = {
      ...(lineageInput.replacedDeviceId === undefined ? {} : { replacedDeviceId: nonEmptyString(lineageInput.replacedDeviceId, 'history.lineage.replacedDeviceId') }),
      ...(lineageInput.predecessorDeviceIds === undefined ? {} : {
        predecessorDeviceIds: Array.isArray(lineageInput.predecessorDeviceIds)
          ? lineageInput.predecessorDeviceIds.map((id, idx) => nonEmptyString(id, `history.lineage.predecessorDeviceIds[${idx}]`))
          : (() => { throw new Error('history.lineage.predecessorDeviceIds must be an array'); })(),
      }),
      ...(lineageInput.unverified === undefined ? {} : {
        unverified: typeof lineageInput.unverified === 'boolean'
          ? lineageInput.unverified
          : (() => { throw new Error('history.lineage.unverified must be a boolean'); })(),
      }),
    };
  }

  const coveredDeviceIds = input.coveredDeviceIds === undefined ? undefined : (
    Array.isArray(input.coveredDeviceIds)
      ? input.coveredDeviceIds.map((id, idx) => nonEmptyString(id, `history.coveredDeviceIds[${idx}]`))
      : (() => { throw new Error('history.coveredDeviceIds must be an array'); })()
  );
  const hasConflict = input.hasConflict === undefined ? undefined : (
    typeof input.hasConflict === 'boolean'
      ? input.hasConflict
      : (() => { throw new Error('history.hasConflict must be a boolean'); })()
  );
  const conflictReason = input.conflictReason === undefined ? undefined : nonEmptyString(input.conflictReason, 'history.conflictReason');
  const uncertainCoverage = input.uncertainCoverage === undefined ? undefined : (
    typeof input.uncertainCoverage === 'boolean'
      ? input.uncertainCoverage
      : (() => { throw new Error('history.uncertainCoverage must be a boolean'); })()
  );

  return {
    schemaVersion: 1,
    userId: nonEmptyString(input.userId, 'history.userId'),
    deviceId: nonEmptyString(input.deviceId, 'history.deviceId'),
    providerId: nonEmptyString(input.providerId, 'history.providerId'),
    syncedAt: input.syncedAt,
    currency: 'USD',
    periods: {
      ...(periodsInput.today === undefined ? {} : { today: parsePeriod(periodsInput.today, 'history.periods.today')! }),
      ...(periodsInput.yesterday === undefined ? {} : { yesterday: parsePeriod(periodsInput.yesterday, 'history.periods.yesterday')! }),
      ...(periodsInput.last30Days === undefined ? {} : { last30Days: parsePeriod(periodsInput.last30Days, 'history.periods.last30Days')! }),
    },
    daily: [...daily].sort((a, b) => a.date.localeCompare(b.date)),
    ...(sourceScope === undefined ? {} : { sourceScope: sourceScope as HistorySourceScope }),
    ...(sourceId === undefined ? {} : { sourceId }),
    ...(sourceRevision === undefined ? {} : { sourceRevision }),
    ...(coveredDeviceIds === undefined ? {} : { coveredDeviceIds }),
    ...(replacedDeviceId === undefined ? {} : { replacedDeviceId }),
    ...(lineage === undefined ? {} : { lineage }),
    ...(hasConflict === undefined ? {} : { hasConflict }),
    ...(conflictReason === undefined ? {} : { conflictReason }),
    ...(uncertainCoverage === undefined ? {} : { uncertainCoverage }),
  };
}

export function toLocalDateKey(dateOrIso: Date | string | number, timeZone?: string): string {
  const date = typeof dateOrIso === 'object' && dateOrIso instanceof Date ? dateOrIso : new Date(dateOrIso);
  if (!Number.isFinite(date.getTime())) throw new Error('Invalid date');
  if (timeZone) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  }
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function dateKeyToUtcOrdinal(dateKey: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidCalendarDate(year, month, day)) return undefined;
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

export function calendarDayDifference(fromKey: string, toKey: string): number | undefined {
  const fromOrd = dateKeyToUtcOrdinal(fromKey);
  const toOrd = dateKeyToUtcOrdinal(toKey);
  if (fromOrd === undefined || toOrd === undefined) return undefined;
  return toOrd - fromOrd;
}

export function shiftDateKey(dateKey: string, daysDelta: number): string {
  const ord = dateKeyToUtcOrdinal(dateKey);
  if (ord === undefined) throw new Error(`Invalid date key: ${dateKey}`);
  return new Date((ord + daysDelta) * 86_400_000).toISOString().slice(0, 10);
}

export function isWithinCalendarWindow(candidateKey: string, anchorKey: string, windowDays: number = HISTORY_HORIZON_DAYS): boolean {
  const diff = calendarDayDifference(candidateKey, anchorKey);
  if (diff === undefined) return false;
  return diff >= 0 && diff <= (windowDays - 1);
}

function localDateKey(date: Date): string {
  return toLocalDateKey(date);
}
function recentDateKeys(now: Date, count: number): string[] {
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - index, 12, 0, 0, 0);
    return localDateKey(date);
  });
}

export function summarizeHistory(input: UsageHistorySnapshot, period: UsagePeriod, now: Date): UsagePeriodSummary {
  const snapshot = input.daily.some(isCarriedDay) ? { ...input, daily: input.daily.filter((day) => !isCarriedDay(day)) } : input;
  if (snapshot.hasConflict || snapshot.uncertainCoverage) {
    return {
      tokens: 0,
      costComplete: false,
      daysWithData: 0,
    };
  }

  const nowDateKey = localDateKey(now);
  const periodSourceIsCurrent = toLocalDateKey(snapshot.syncedAt) === nowDateKey;

  if (period === '1d') {
    const today = snapshot.daily.find((item) => item.date === nowDateKey);
    const source = periodSourceIsCurrent ? snapshot.periods.today : undefined;
    const tokens = today?.tokens ?? source?.tokens ?? 0;
    const estimatedCostUsd = source?.estimatedCostUsd ?? today?.estimatedCostUsd;
    return { tokens, ...(estimatedCostUsd === undefined ? {} : { estimatedCostUsd }), costComplete: estimatedCostUsd !== undefined, daysWithData: today || source ? 1 : 0 };
  }
  if (period === '30d') {
    const source = periodSourceIsCurrent ? snapshot.periods.last30Days : undefined;
    const keys = new Set(recentDateKeys(now, 30));
    const daily = snapshot.daily.filter((item) => keys.has(item.date));
    const tokens = daily.reduce((sum, item) => sum + item.tokens, 0);
    const estimatedCostUsd = source?.estimatedCostUsd;
    return {
      tokens,
      ...(estimatedCostUsd === undefined ? {} : { estimatedCostUsd }),
      costComplete: estimatedCostUsd !== undefined,
      daysWithData: daily.length,
    };
  }

  const count = period === '7d' ? 7 : period === '90d' ? 90 : 180;
  const keys = new Set(recentDateKeys(now, count));
  const daily = snapshot.daily.filter((item) => keys.has(item.date));
  const byDate = new Map(daily.map((item) => [item.date, item]));
  const selected = recentDateKeys(now, count).map((key) => byDate.get(key));
  const tokens = daily.reduce((sum, item) => sum + item.tokens, 0);
  const complete = selected.every((item) => item !== undefined && (item.estimatedCostUsd !== undefined || item.tokens === 0));
  const estimatedCostUsd = complete ? selected.reduce((sum, item) => sum + (item?.estimatedCostUsd ?? 0), 0) : undefined;
  return { tokens, ...(estimatedCostUsd === undefined ? {} : { estimatedCostUsd }), costComplete: complete, daysWithData: daily.length };
}
