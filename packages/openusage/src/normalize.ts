import { createHash } from 'node:crypto';
import {
  classifyDiagnostic,
  isSnapshotStale,
  isKnownProviderFamily,
  isSafeScalarIdentifier,
  isSafeUnit,
  isValidIsoCalendarDate,
  parseUsageResource,
  parseUsageSnapshot,
  type UsageResource,
  type UsageSnapshot,
} from '@94ai/core';
import { isLimitsEnvelope } from './engine';

interface NormalizeContext {
  userId: string;
  deviceId: string;
  syncedAt: string;
  now?: number | Date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) return undefined;
  return value;
}

function normalizeResource(value: unknown): UsageResource | undefined {
  if (!isRecord(value) || typeof value.unit !== 'string') return undefined;
  const resetsAt = typeof value.resetsAt === 'string' ? value.resetsAt : undefined;
  const expiries = stringArray(value.expiries ?? value.expiresAt);

  if (value.kind === 'consumption') {
    const used = finiteNonNegative(value.used);
    const limit = finiteNonNegative(value.limit);
    const remaining = finiteNonNegative(value.remaining);
    if (used === undefined && limit === undefined && remaining === undefined) return undefined;
    return {
      kind: 'consumption',
      unit: value.unit,
      ...(used === undefined ? {} : { used }),
      ...(limit === undefined ? {} : { limit }),
      ...(remaining === undefined ? {} : { remaining }),
      ...(resetsAt === undefined ? {} : { resetsAt }),
      ...(expiries === undefined ? {} : { expiries }),
    };
  }

  if (value.kind === 'balance') {
    const available = finiteNonNegative(value.available);
    if (available === undefined) return undefined;
    return {
      kind: 'balance',
      unit: value.unit,
      available,
      ...(resetsAt === undefined ? {} : { resetsAt }),
      ...(expiries === undefined ? {} : { expiries }),
    };
  }

  return undefined;
}

function providerErrors(input: unknown): Map<string, string> {
  const result = new Map<string, string>();
  if (!Array.isArray(input)) return result;
  for (const entry of input) {
    if (!isRecord(entry) || typeof entry.providerId !== 'string') continue;
    const classified = classifyDiagnostic(entry.message);
    if (classified) {
      result.set(entry.providerId, classified);
    }
  }
  return result;
}

function v2ProviderId(account: string, ctx: NormalizeContext): string | undefined {
  const family = /^([a-z][a-z0-9-]{0,23})@[a-f0-9]{8,64}$/.exec(account)?.[1];
  if (!family || !(isKnownProviderFamily(family) || family === 'amp' || family === 'muse')) return undefined;
  // The upstream ID is opaque and local. It does not establish cross-device or pool identity.
  const digest = createHash('sha256')
    .update(JSON.stringify(['openusage-account-v2', ctx.userId, ctx.deviceId, account]))
    .digest('hex').slice(0, 32);
  return `${family}.ou2.${digest}`;
}

function isConsistentV2Resource(resource: UsageResource): boolean {
  if (resource.kind !== 'consumption') return true;
  const { used, remaining, limit } = resource;
  if (used === undefined && remaining === undefined) return false;
  if (limit === undefined) return true;
  const tolerance = 1e-4; // Same rounding tolerance as the read-only quota projection.
  return (used === undefined || used <= limit + tolerance)
    && (remaining === undefined || remaining <= limit + tolerance)
    && (used === undefined || remaining === undefined || Math.abs(used + remaining - limit) <= tolerance);
}

export function normalizeOpenUsageLimits(input: unknown, ctx: NormalizeContext): UsageSnapshot[] {
  if (!isLimitsEnvelope(input)) {
    throw new Error('invalid OpenUsage limits envelope');
  }

  const accountScoped = input.schema === 'openusage.limits.v2';
  const errors = accountScoped ? new Map<string, string>() : providerErrors(input.errors);
  const snapshots: UsageSnapshot[] = [];
  const effectiveNow = ctx.now !== undefined
    ? (typeof ctx.now === 'number' ? ctx.now : ctx.now.getTime())
    : Date.parse(ctx.syncedAt);

  for (const [sourceId, rawProvider] of Object.entries(input.providers)) {
    const providerId = accountScoped ? v2ProviderId(sourceId, ctx) : sourceId;
    if (!providerId || (!accountScoped && /\.ou2\.[0-9a-f]{32}$/i.test(providerId))) continue;
    if (!isRecord(rawProvider) || !isRecord(rawProvider.resources)) continue;
    if (typeof rawProvider.fetchedAt !== 'string' || typeof rawProvider.expiresAt !== 'string') continue;

    if (accountScoped && (!isValidIsoCalendarDate(rawProvider.fetchedAt)
      || !isValidIsoCalendarDate(rawProvider.expiresAt)
      || (rawProvider.stale !== undefined && typeof rawProvider.stale !== 'boolean'))) continue;

    const resources: Record<string, UsageResource> = Object.create(null) as Record<string, UsageResource>;
    for (const [key, rawResource] of Object.entries(rawProvider.resources)) {
      const resource = normalizeResource(rawResource);
      if (resource && Object.keys(resources).length < 64
        && !Object.hasOwn(Object.prototype, key)
        && (!accountScoped || (isSafeScalarIdentifier(key) && isSafeUnit(resource.unit) && isConsistentV2Resource(resource)))) {
        try { resources[key] = parseUsageResource(resource, key); }
        catch { /* Unknown or invalid fields must not break healthy quota resources. */ }
      }
    }

    if (accountScoped && Object.keys(resources).length === 0) continue;
    const errorSummary = errors.get(providerId);
    const preliminarySnapshot: UsageSnapshot = {
      schemaVersion: 1,
      userId: ctx.userId,
      deviceId: ctx.deviceId,
      providerId,
      ...(!accountScoped && typeof rawProvider.plan === 'string' ? { plan: rawProvider.plan } : {}),
      fetchedAt: rawProvider.fetchedAt,
      syncedAt: ctx.syncedAt,
      expiresAt: rawProvider.expiresAt,
      stale: typeof rawProvider.stale === 'boolean' ? rawProvider.stale : false,
      resources,
      sourceVersion: input.schema,
      ...(errorSummary ? { errorSummary } : {}),
    };

    const stale = isSnapshotStale(preliminarySnapshot, effectiveNow);


    try {
      snapshots.push(parseUsageSnapshot({
        ...preliminarySnapshot,
        stale,
      }));
    } catch {
      // Preserve the last-good cloud document for this provider and continue the others.
      continue;
    }
  }

  return snapshots;
}
