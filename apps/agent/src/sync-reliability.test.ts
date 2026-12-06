import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type UsageHistorySnapshot } from '@94ai/core';
import {
  createFirestoreQuotaTransport,
  isHistoryUnchanged,
  withCompanionSyncLock,
} from './sync-reliability';

const projectId = 'demo-usage';
const firestore = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/example`;
const anotherProject = firestore.replace(projectId, 'another-project');

async function inTemporaryState(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'companion-sync-test-'));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

describe('companion sync reliability', () => {
  it('rejects a concurrent run and releases its lock if the active sync fails', async () => {
    await inTemporaryState(async (root) => {
      let markStarted!: () => void;
      let fail!: (error: Error) => void;
      const started = new Promise<void>((resolve) => { markStarted = resolve; });
      const waiting = new Promise<never>((_resolve, reject) => { fail = reject; });
      const first = withCompanionSyncLock(async () => {
        markStarted();
        await waiting;
      }, root);
      await started;
      await expect(withCompanionSyncLock(async () => undefined, root)).rejects.toThrow('companion_sync_busy');
      fail(new Error('sync_failed'));
      await expect(first).rejects.toThrow('sync_failed');
      await expect(withCompanionSyncLock(async () => 'next result', root)).resolves.toBe('next result');
    });
  });

  it('backs off without reissuing requests, persists across runs, and bounds Retry-After', async () => {
    await inTemporaryState(async (root) => {
      let now = 0;
      const quotaResponse = new Response(null, { status: 429, headers: { 'Retry-After': '86400' } });
      const fetch_ = vi.fn<typeof fetch>().mockResolvedValueOnce(quotaResponse).mockResolvedValue(new Response(null, { status: 200 }));
      const options = { root, fetch: fetch_, now: () => now };
      const transport = createFirestoreQuotaTransport(projectId, options);
      expect((await transport(firestore)).status).toBe(429);
      await expect(transport(firestore)).rejects.toThrow('firestore_quota_backoff');
      expect(fetch_).toHaveBeenCalledTimes(1);

      const afterRestart = createFirestoreQuotaTransport(projectId, options);
      await expect(afterRestart(firestore)).rejects.toThrow('firestore_quota_backoff');
      expect((await afterRestart(anotherProject)).status).toBe(200);
      now = 60 * 60 * 1_000 - 1;
      await expect(afterRestart(firestore)).rejects.toThrow('firestore_quota_backoff');
      now += 1;
      expect((await afterRestart(firestore)).status).toBe(200);
      expect(fetch_).toHaveBeenCalledTimes(3);
    });
  });

  it('does not turn a permission denial into quota backoff', async () => {
    await inTemporaryState(async (root) => {
      const fetch_ = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 403 }));
      const transport = createFirestoreQuotaTransport(projectId, { root, fetch: fetch_, now: () => 0 });
      expect((await transport(firestore)).status).toBe(403);
      expect((await transport(firestore)).status).toBe(403);
      expect(fetch_).toHaveBeenCalledTimes(2);
    });
  });

  it('skips a history write when only the local sync timestamp changed', () => {
    const history: UsageHistorySnapshot = {
      schemaVersion: 1, providerId: 'codex', userId: 'test-user', deviceId: 'test-device',
      syncedAt: '2026-11-30T06:00:00Z', currency: 'USD',
      periods: { today: { tokens: 100 } },
      daily: [{ date: '2026-11-30', tokens: 100, finalized: false }],
    };
    expect(isHistoryUnchanged(history, { ...history, syncedAt: '2026-11-30T07:00:00Z' })).toBe(true);
    expect(isHistoryUnchanged(history, { ...history, sourceId: 'another-detector' })).toBe(false);
    expect(isHistoryUnchanged(history, { ...history, daily: [{ ...history.daily[0]!, finalized: true }] })).toBe(false);
    expect(isHistoryUnchanged(undefined, history)).toBe(false);
  });
});
