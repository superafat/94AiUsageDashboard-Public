import { lstat, open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  isSnapshotStale,
  isValidIsoCalendarDate,
  parseUsageSnapshot,
  type UsageResource,
  type UsageSnapshot,
} from '@94ai/core';

export const ANTIGRAVITY_STATUSLINE_SOURCE_VERSION = 'agy.statusline.v1';
export const DEFAULT_AGY_STATUSLINE_TTL_MS = 15 * 60_000;
export const MAX_AGY_STATUSLINE_BYTES = 64 * 1024;

const OFFICIAL_QUOTA_BUCKET_MAP: Readonly<Record<string, string>> = {
  'gemini-5h': 'geminiSession',
  'gemini-7d': 'geminiWeekly',
  '3p-5h': 'nonGeminiSession',
  '3p-7d': 'nonGeminiWeekly',
};

const SAFE_PLAN_TIER = /^[a-zA-Z0-9 _-]{1,32}$/;

export function defaultAgyStatusLinePath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.config', '94ai-usage-dashboard', 'agy-statusline.json');
}

export interface NormalizeAgyStatusLineContext {
  userId: string;
  deviceId: string;
  syncedAt: string;
  fallbackFetchedAt?: string;
  ttlMs?: number;
  now?: number | Date;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizePlanTier(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || !SAFE_PLAN_TIER.test(trimmed)) return undefined;
  return trimmed;
}

function roundPercent(fraction: number): number {
  return Math.round(fraction * 10_000) / 100;
}

/**
 * Normalizes an official interactive `agy` `statusLine` JSON payload into a
 * data-minimized Antigravity `UsageSnapshot`. Never extracts `email`,
 * `conversation_id`, `vcs`, `context_window`, transcripts, or AI Credits.
 * Returns `undefined` when quota buckets are absent (e.g., API-key mode).
 */
export function normalizeAgyStatusLinePayload(
  input: unknown,
  ctx: NormalizeAgyStatusLineContext,
): UsageSnapshot | undefined {
  if (!isPlainRecord(input)) return undefined;
  const rawQuota = input.quota;
  if (!isPlainRecord(rawQuota)) return undefined;

  const resources: Record<string, UsageResource> = Object.create(null) as Record<string, UsageResource>;
  for (const [bucketKey, targetKey] of Object.entries(OFFICIAL_QUOTA_BUCKET_MAP)) {
    const rawBucket = rawQuota[bucketKey];
    if (!isPlainRecord(rawBucket) || rawBucket.disabled === true) continue;
    const fraction = rawBucket.remaining_fraction;
    if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;

    const remaining = roundPercent(fraction);
    const used = roundPercent(1 - fraction);
    const resetsAt = typeof rawBucket.reset_time === 'string' && isValidIsoCalendarDate(rawBucket.reset_time)
      ? rawBucket.reset_time
      : undefined;

    resources[targetKey] = {
      kind: 'consumption',
      unit: 'percent',
      remaining,
      used,
      limit: 100,
      ...(resetsAt ? { resetsAt } : {}),
    };
  }

  if (Object.keys(resources).length === 0) return undefined;

  const observedAt = typeof input.observed_at === 'string' && isValidIsoCalendarDate(input.observed_at)
    ? input.observed_at
    : undefined;
  const fetchedAt = observedAt ?? ctx.fallbackFetchedAt ?? ctx.syncedAt;
  const fetchedMs = Date.parse(fetchedAt);
  if (!Number.isFinite(fetchedMs)) return undefined;

  const ttlMs = ctx.ttlMs ?? DEFAULT_AGY_STATUSLINE_TTL_MS;
  const expiresAt = new Date(fetchedMs + ttlMs).toISOString();
  const plan = sanitizePlanTier(input.plan_tier);
  const effectiveNow = ctx.now !== undefined
    ? (typeof ctx.now === 'number' ? ctx.now : ctx.now.getTime())
    : Date.parse(ctx.syncedAt);

  const preliminary: UsageSnapshot = {
    schemaVersion: 1,
    userId: ctx.userId,
    deviceId: ctx.deviceId,
    providerId: 'antigravity',
    ...(plan ? { plan } : {}),
    fetchedAt,
    syncedAt: ctx.syncedAt,
    expiresAt,
    stale: false,
    resources,
    sourceVersion: ANTIGRAVITY_STATUSLINE_SOURCE_VERSION,
  };

  return parseUsageSnapshot({
    ...preliminary,
    stale: isSnapshotStale(preliminary, effectiveNow),
  });
}

export interface ReadAgyStatusLineOptions {
  userId: string;
  deviceId: string;
  syncedAt: string;
  filePath?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  ttlMs?: number;
  now?: number | Date;
  signal?: AbortSignal;
}

/**
 * Safely reads the locally persisted JSON emitted by the user's interactive
 * `agy` `statusLine` hook. Never spawns `agy`, never reads OAuth tokens or
 * Keychain, and fails closed on symlinks or oversized files.
 */
export async function readAgyStatusLineQuota(
  options: ReadAgyStatusLineOptions,
): Promise<UsageSnapshot | undefined> {
  options.signal?.throwIfAborted();
  const env = options.env ?? process.env;
  const configuredPath = options.filePath ?? env.AI_USAGE_AGY_STATUSLINE_PATH?.trim();
  const targetPath = configuredPath || defaultAgyStatusLinePath(options.homeDir);

  let entryStat;
  try {
    entryStat = await lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return undefined;
  }
  if (!entryStat.isFile() || entryStat.isSymbolicLink()) return undefined;
  if (typeof process.getuid === 'function' && entryStat.uid !== process.getuid()) return undefined;
  if (entryStat.size === 0 || entryStat.size > MAX_AGY_STATUSLINE_BYTES) return undefined;

  let handle;
  try {
    handle = await open(targetPath, 'r');
    const postStat = await handle.stat();
    if (!postStat.isFile() || postStat.size > MAX_AGY_STATUSLINE_BYTES) return undefined;
    if (typeof process.getuid === 'function' && postStat.uid !== process.getuid()) return undefined;
    const rawText = await handle.readFile({ encoding: 'utf8' });
    if (Buffer.byteLength(rawText, 'utf8') > MAX_AGY_STATUSLINE_BYTES) return undefined;
    const parsed: unknown = JSON.parse(rawText);
    const fallbackFetchedAt = new Date(postStat.mtimeMs).toISOString();
    return normalizeAgyStatusLinePayload(parsed, {
      userId: options.userId,
      deviceId: options.deviceId,
      syncedAt: options.syncedAt,
      fallbackFetchedAt,
      ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
