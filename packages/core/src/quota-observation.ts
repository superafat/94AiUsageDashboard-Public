import { isValidCalendarDate, parseUsageSnapshot, type UsageSnapshot } from './schema';

export type QuotaFreshnessReason =
  | 'UPSTREAM_STALE'
  | 'UPSTREAM_ERROR'
  | 'EXPIRED'
  | 'FUTURE_TIMESTAMP'
  | 'INVALID_TIMESTAMP_ORDER'
  | 'EXCESSIVE_AGE'
  | 'REFRESH_REQUIRED'
  | 'INVALID_TIMESTAMP'
  | 'NUMERIC_CONTRADICTION'
  | 'DUPLICATE_OBSERVATION';

export interface QuotaObservation {
  schemaVersion: 1;
  observedAt: string;
  fetchedAt: string;
  syncedAt: string;
  expiresAt: string;
  source: {
    schema: 'UsageSnapshot/v1';
    upstreamVersion: string | null;
  };
  scope: {
    userId: string;
    deviceId: string;
    providerId: string;
    resourceId: string;
  };
  kind: 'consumption' | 'balance';
  unit: string;
  used: number | null;
  limit: number | null;
  remaining: number | null;
  available: number | null;
  resetAt: string | null;
  freshness: {
    isFresh: boolean;
    reasons: QuotaFreshnessReason[];
  };
  accountBinding: 'UNKNOWN';
  poolBinding: 'UNKNOWN';
  windowBinding: 'UNKNOWN';
  allocationEligible: false;
}

export interface QuotaObservationRejection {
  code: string;
  scope?: {
    providerId?: string;
    resourceId?: string;
  };
}

export interface QuotaObservationResult {
  schemaVersion: 1;
  status: 'OK' | 'PARTIAL' | 'EMPTY';
  generatedAt: string;
  expectedUserId: string;
  observations: QuotaObservation[];
  rejections: QuotaObservationRejection[];
}

export interface ProjectQuotaObservationsOptions {
  userId: string;
  now?: string | Date;
  maxAgeMs?: number;
}

// Full ISO-8601 validation with calendar-date correctness.
// Reuses isValidCalendarDate from schema to avoid divergence.
const ISO_DATE_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export function isValidIsoCalendarDate(value: string): boolean {
  if (typeof value !== 'string') return false;
  const match = ISO_DATE_REGEX.exec(value);
  if (!match || !match[1] || !match[2] || !match[3] || !match[4] || !match[5] || !match[6] || !match[7]) {
    return false;
  }

  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);
  const hour = parseInt(match[4], 10);
  const minute = parseInt(match[5], 10);
  const second = parseInt(match[6], 10);
  const tz = match[7];

  if (!isValidCalendarDate(year, month, day)) return false;
  if (hour < 0 || hour > 23) return false;
  if (minute < 0 || minute > 59) return false;
  if (second < 0 || second > 59) return false;

  if (tz !== 'Z') {
    const tzH = parseInt(tz.slice(1, 3), 10);
    const tzM = parseInt(tz.slice(4, 6), 10);
    if (tzH < 0 || tzH > 23 || tzM < 0 || tzM > 59) return false;
  }

  const parsedMs = Date.parse(value);
  return Number.isFinite(parsedMs);
}

// Rejects synthetic credential prefixes, path traversal, control chars, and long opaque tokens
const CREDENTIAL_PREFIX_REGEX =
  /^(?:sk-[a-zA-Z0-9_-]{8,}|ghp_[a-zA-Z0-9]{10,}|gho_[a-zA-Z0-9]{10,}|glpat-[a-zA-Z0-9_-]{10,}|xox[baprs]-[a-zA-Z0-9_-]{10,}|eyJh[a-zA-Z0-9_-]{16,}|bearer\b)/i;

export function isSafeScalarIdentifier(value: unknown, maxLength = 64): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    return false;
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(value)) {
    return false;
  }
  if (value.includes('..') || value.includes('/') || value.includes('\\') || value.includes('=')) {
    return false;
  }
  if (CREDENTIAL_PREFIX_REGEX.test(value)) {
    return false;
  }
  // Reject long continuous opaque tokens (e.g. 48+ chars)
  if (value.length >= 48 && /^[a-zA-Z0-9_-]+$/.test(value)) {
    return false;
  }
  return true;
}

export function isSafeUnit(value: unknown): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > 32) {
    return false;
  }
  if (!/^[a-zA-Z0-9_%-]+$/.test(value)) {
    return false;
  }
  if (value.includes('..') || value.includes('/') || value.includes('\\') || value.includes('=')) {
    return false;
  }
  return !CREDENTIAL_PREFIX_REGEX.test(value);
}

function deepFreeze<T>(obj: T): T {
  if (obj === null || typeof obj !== 'object') return obj;
  for (const key of Object.keys(obj)) {
    const val = (obj as Record<string, unknown>)[key];
    if (val && typeof val === 'object') {
      deepFreeze(val);
    }
  }
  return Object.freeze(obj);
}

export function projectQuotaObservations(
  snapshots: unknown,
  options: ProjectQuotaObservationsOptions,
): QuotaObservationResult {
  if (!options || typeof options !== 'object') {
    throw new Error('options must be an object');
  }

  const expectedUserId = options.userId;
  if (!isSafeScalarIdentifier(expectedUserId)) {
    throw new Error('INVALID_USER_ID');
  }

  if (options.maxAgeMs !== undefined) {
    if (
      typeof options.maxAgeMs !== 'number' ||
      !Number.isFinite(options.maxAgeMs) ||
      options.maxAgeMs < 0 ||
      options.maxAgeMs > 86400000
    ) {
      throw new Error('INVALID_MAX_AGE');
    }
  }
  const maxAgeMs = options.maxAgeMs ?? 300000; // 5 minutes default

  let now: Date;
  if (options.now instanceof Date) {
    if (!Number.isFinite(options.now.getTime())) {
      throw new Error('INVALID_CLOCK');
    }
    now = options.now;
  } else if (typeof options.now === 'string') {
    if (!isValidIsoCalendarDate(options.now)) {
      throw new Error('INVALID_CLOCK');
    }
    now = new Date(options.now);
  } else if (options.now === undefined) {
    now = new Date();
  } else {
    throw new Error('INVALID_CLOCK');
  }

  if (!Array.isArray(snapshots) || Object.keys(snapshots).length !== snapshots.length) {
    throw new Error('INVALID_INPUT_TYPE');
  }

  if (snapshots.length > 100) {
    throw new Error('SNAPSHOT_COUNT_EXCEEDED');
  }

  const nowMs = now.getTime();
  const generatedAt = now.toISOString();

  if (snapshots.length === 0) {
    return deepFreeze({
      schemaVersion: 1,
      status: 'EMPTY',
      generatedAt,
      expectedUserId,
      observations: [],
      rejections: [],
    });
  }

  const observationsMap = new Map<string, QuotaObservation>();
  const rejections: QuotaObservationRejection[] = [];

  for (let i = 0; i < snapshots.length; i++) {
    const raw = snapshots[i];
    let parsed: UsageSnapshot;
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        rejections.push({ code: 'MALFORMED_SNAPSHOT' });
        continue;
      }
      parsed = parseUsageSnapshot(raw);
    } catch {
      rejections.push({ code: 'MALFORMED_SNAPSHOT' });
      continue;
    }

    if (parsed.userId !== expectedUserId) {
      rejections.push({ code: 'USER_SCOPE_MISMATCH' });
      continue;
    }

    if (!isSafeScalarIdentifier(parsed.deviceId) || !isSafeScalarIdentifier(parsed.providerId)) {
      rejections.push({ code: 'INVALID_IDENTIFIER' });
      continue;
    }

    if (
      !isValidIsoCalendarDate(parsed.fetchedAt) ||
      !isValidIsoCalendarDate(parsed.syncedAt) ||
      !isValidIsoCalendarDate(parsed.expiresAt)
    ) {
      rejections.push({
        code: 'INVALID_TIMESTAMP',
        scope: { providerId: parsed.providerId },
      });
      continue;
    }

    const fetchedMs = Date.parse(parsed.fetchedAt);
    const syncedMs = Date.parse(parsed.syncedAt);
    const expiresMs = Date.parse(parsed.expiresAt);

    const snapshotFreshnessReasons: QuotaFreshnessReason[] = [];
    if (parsed.stale) {
      snapshotFreshnessReasons.push('UPSTREAM_STALE');
    }
    if (parsed.errorSummary) {
      snapshotFreshnessReasons.push('UPSTREAM_ERROR');
    }
    if (expiresMs <= nowMs) {
      snapshotFreshnessReasons.push('EXPIRED');
    }
    if (syncedMs > nowMs || fetchedMs > nowMs) {
      snapshotFreshnessReasons.push('FUTURE_TIMESTAMP');
    }
    if (fetchedMs > syncedMs) {
      snapshotFreshnessReasons.push('INVALID_TIMESTAMP_ORDER');
    }
    if (nowMs - fetchedMs > maxAgeMs || nowMs - syncedMs > maxAgeMs) {
      snapshotFreshnessReasons.push('EXCESSIVE_AGE');
    }

    const resourceEntries = Object.entries(parsed.resources);
    if (resourceEntries.length > 100) {
      rejections.push({
        code: 'RESOURCE_COUNT_EXCEEDED',
        scope: { providerId: parsed.providerId },
      });
      continue;
    }

    for (const [resourceId, res] of resourceEntries) {
      if (!isSafeScalarIdentifier(resourceId)) {
        rejections.push({
          code: 'INVALID_IDENTIFIER',
          scope: { providerId: parsed.providerId },
        });
        continue;
      }

      if (!isSafeUnit(res.unit)) {
        rejections.push({
          code: 'INVALID_UNIT',
          scope: { providerId: parsed.providerId, resourceId },
        });
        continue;
      }

      if (res.resetsAt !== undefined && !isValidIsoCalendarDate(res.resetsAt)) {
        rejections.push({
          code: 'INVALID_TIMESTAMP',
          scope: { providerId: parsed.providerId, resourceId },
        });
        continue;
      }

      const resourceFreshnessReasons = [...snapshotFreshnessReasons];
      let resetAt: string | null = null;
      if (res.resetsAt !== undefined) {
        resetAt = res.resetsAt;
        const resetMs = Date.parse(res.resetsAt);
        if (resetMs <= nowMs) {
          resourceFreshnessReasons.push('REFRESH_REQUIRED');
        }
      }

      let used: number | null = null;
      let limit: number | null = null;
      let remaining: number | null = null;
      let available: number | null = null;
      let isContradictory = false;

      const EPSILON = 1e-4;

      if (res.kind === 'consumption') {
        used = res.used !== undefined ? res.used : null;
        limit = res.limit !== undefined ? res.limit : null;
        remaining = res.remaining !== undefined ? res.remaining : null;

        if (limit !== null) {
          if (used !== null && used > limit + EPSILON) isContradictory = true;
          if (remaining !== null && remaining > limit + EPSILON) isContradictory = true;
        }
        if (used !== null && remaining !== null && limit !== null) {
          if (Math.abs(used + remaining - limit) > EPSILON) isContradictory = true;
        }
        if (res.unit === 'percent') {
          if (used !== null && (used < 0 || used > 100)) isContradictory = true;
          if (limit !== null && (limit < 0 || limit > 100)) isContradictory = true;
          if (remaining !== null && (remaining < 0 || remaining > 100)) isContradictory = true;
        }
      } else if (res.kind === 'balance') {
        available = res.available;
        if (available < 0 || !Number.isFinite(available)) {
          isContradictory = true;
        }
      }

      if (isContradictory) {
        rejections.push({
          code: 'NUMERIC_CONTRADICTION',
          scope: { providerId: parsed.providerId, resourceId },
        });
        continue;
      }

      const scopeKey = `${parsed.deviceId}:${parsed.providerId}:${resourceId}`;

      if (observationsMap.has(scopeKey)) {
        const existing = observationsMap.get(scopeKey)!;
        existing.used = null;
        existing.limit = null;
        existing.remaining = null;
        existing.available = null;
        if (!existing.freshness.reasons.includes('DUPLICATE_OBSERVATION')) {
          existing.freshness.reasons.push('DUPLICATE_OBSERVATION');
        }
        existing.freshness.isFresh = false;
        rejections.push({
          code: 'DUPLICATE_OBSERVATION',
          scope: { providerId: parsed.providerId, resourceId },
        });
        continue;
      }

      const upstreamVersion =
        parsed.sourceVersion && isSafeScalarIdentifier(parsed.sourceVersion)
          ? parsed.sourceVersion
          : null;

      const observation: QuotaObservation = {
        schemaVersion: 1,
        observedAt: parsed.fetchedAt,
        fetchedAt: parsed.fetchedAt,
        syncedAt: parsed.syncedAt,
        expiresAt: parsed.expiresAt,
        source: {
          schema: 'UsageSnapshot/v1',
          upstreamVersion,
        },
        scope: {
          userId: expectedUserId,
          deviceId: parsed.deviceId,
          providerId: parsed.providerId,
          resourceId,
        },
        kind: res.kind,
        unit: res.unit,
        used,
        limit,
        remaining,
        available,
        resetAt,
        freshness: {
          isFresh: resourceFreshnessReasons.length === 0,
          reasons: resourceFreshnessReasons,
        },
        accountBinding: 'UNKNOWN',
        poolBinding: 'UNKNOWN',
        windowBinding: 'UNKNOWN',
        allocationEligible: false,
      };

      observationsMap.set(scopeKey, observation);
    }
  }

  const observations = Array.from(observationsMap.values()).sort((a, b) => {
    const p = a.scope.providerId.localeCompare(b.scope.providerId);
    if (p !== 0) return p;
    const d = a.scope.deviceId.localeCompare(b.scope.deviceId);
    if (d !== 0) return d;
    return a.scope.resourceId.localeCompare(b.scope.resourceId);
  });

  const status: 'OK' | 'PARTIAL' | 'EMPTY' =
    rejections.length > 0
      ? 'PARTIAL'
      : observations.length === 0
        ? 'EMPTY'
        : 'OK';

  return deepFreeze({
    schemaVersion: 1,
    status,
    generatedAt,
    expectedUserId,
    observations,
    rejections,
  });
}
