import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ANTIGRAVITY_STATUSLINE_SOURCE_VERSION,
  MAX_AGY_STATUSLINE_BYTES,
  normalizeAgyStatusLinePayload,
  readAgyStatusLineQuota,
} from './antigravity-statusline';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const baseCtx = {
  userId: 'user-1',
  deviceId: 'device-1',
  syncedAt: '2026-12-02T10:00:00.000Z',
  fallbackFetchedAt: '2026-12-02T09:59:00.000Z',
};

describe('normalizeAgyStatusLinePayload', () => {
  it('maps official quota buckets and strips sensitive fields', () => {
    const syntheticEmail = ['synthetic-owner', 'example.invalid'].join('@');
    const snapshot = normalizeAgyStatusLinePayload(
      {
        version: '1.5.22',
        conversation_id: 'conv-secret-123',
        email: syntheticEmail,
        plan_tier: 'pro',
        context_window: { used_tokens: 12345 },
        vcs: { branch: 'private-branch' },
        quota: {
          'gemini-5h': { remaining_fraction: 0.72, reset_time: '2026-12-02T15:30:00Z', disabled: false },
          'gemini-7d': { remaining_fraction: 0.9, reset_time: '2026-12-09T10:00:00Z' },
          '3p-5h': { remaining_fraction: 0.5 },
          '3p-7d': { remaining_fraction: 0.25, disabled: true },
        },
      },
      baseCtx,
    );

    expect(snapshot).toBeDefined();
    expect(snapshot?.providerId).toBe('antigravity');
    expect(snapshot?.sourceVersion).toBe(ANTIGRAVITY_STATUSLINE_SOURCE_VERSION);
    expect(snapshot?.plan).toBe('pro');
    expect(snapshot?.stale).toBe(false);
    expect(snapshot?.resources).toEqual({
      geminiSession: { kind: 'consumption', unit: 'percent', remaining: 72, used: 28, limit: 100, resetsAt: '2026-12-02T15:30:00Z' },
      geminiWeekly: { kind: 'consumption', unit: 'percent', remaining: 90, used: 10, limit: 100, resetsAt: '2026-12-09T10:00:00Z' },
      nonGeminiSession: { kind: 'consumption', unit: 'percent', remaining: 50, used: 50, limit: 100 },
    });
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain(syntheticEmail);
    expect(serialized).not.toMatch(/conv-secret-123|private-branch|used_tokens/);
  });

  it('returns undefined when quota is missing (e.g., API-key mode) or invalid', () => {
    expect(normalizeAgyStatusLinePayload({ version: '1.5.22', plan_tier: 'api' }, baseCtx)).toBeUndefined();
    expect(normalizeAgyStatusLinePayload({ quota: { 'gemini-5h': { remaining_fraction: 1.5 } } }, baseCtx)).toBeUndefined();
    expect(normalizeAgyStatusLinePayload({ quota: { 'gemini-5h': { remaining_fraction: 0.4, disabled: true } } }, baseCtx)).toBeUndefined();
  });

  it('marks snapshots stale when observed_at + ttl is past syncedAt', () => {
    const snapshot = normalizeAgyStatusLinePayload(
      {
        observed_at: '2026-12-02T09:00:00.000Z',
        quota: { 'gemini-5h': { remaining_fraction: 0.8 } },
      },
      { ...baseCtx, ttlMs: 5 * 60_000 },
    );
    expect(snapshot?.stale).toBe(true);
  });
});

describe('readAgyStatusLineQuota', () => {
  it('reads a bounded regular statusLine JSON file and ignores symlinks or oversized files', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), '94ai-agy-sl-'));
    tempDirs.push(dir);
    const jsonPath = path.join(dir, 'agy-statusline.json');
    writeFileSync(jsonPath, JSON.stringify({
      observed_at: '2026-12-02T09:58:00.000Z',
      plan_tier: 'ultra',
      quota: { 'gemini-5h': { remaining_fraction: 0.85 } },
    }), { mode: 0o600 });

    const ok = await readAgyStatusLineQuota({
      userId: 'user-1',
      deviceId: 'device-1',
      syncedAt: '2026-12-02T10:00:00.000Z',
      filePath: jsonPath,
    });
    expect(ok?.resources.geminiSession).toMatchObject({ remaining: 85, used: 15, limit: 100 });

    const linkPath = path.join(dir, 'agy-link.json');
    symlinkSync(jsonPath, linkPath);
    expect(await readAgyStatusLineQuota({
      userId: 'user-1',
      deviceId: 'device-1',
      syncedAt: '2026-12-02T10:00:00.000Z',
      filePath: linkPath,
    })).toBeUndefined();

    const bigPath = path.join(dir, 'agy-big.json');
    writeFileSync(bigPath, ' '.repeat(MAX_AGY_STATUSLINE_BYTES + 10));
    expect(await readAgyStatusLineQuota({
      userId: 'user-1',
      deviceId: 'device-1',
      syncedAt: '2026-12-02T10:00:00.000Z',
      filePath: bigPath,
    })).toBeUndefined();

    expect(await readAgyStatusLineQuota({
      userId: 'user-1',
      deviceId: 'device-1',
      syncedAt: '2026-12-02T10:00:00.000Z',
      filePath: path.join(dir, 'missing.json'),
    })).toBeUndefined();
  });
});
