import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type UsageSnapshot } from '@94ai/core';
import { createQuotaSnapshotWriter } from './quota-watermarks';

const projectId = 'demo-project';
const auth = { uid: 'test-user', idToken: 'test-token' };
const previousAt = '2026-11-30T01:55:00.000Z';
const observedAt = '2026-11-30T02:00:00.000Z';
const newerAt = '2026-11-30T02:02:00.000Z';
const now = () => Date.parse('2026-11-30T02:06:00.000Z');
const updateTime = '2026-11-30T02:02:00.123456789Z';
const snapshot: UsageSnapshot = {
  schemaVersion: 1,
  sourceVersion: 'openusage.limits.v2',
  userId: auth.uid,
  deviceId: 'test-device',
  providerId: 'codex.ou2.689c6bdcdde1c51eca5bea19122f6dda',
  plan: 'test-private-plan',
  fetchedAt: observedAt,
  syncedAt: '2026-11-30T02:00:02.000Z',
  expiresAt: '2026-11-30T02:10:00.000Z',
  stale: false,
  resources: { session: { kind: 'consumption', unit: 'percent', used: 25 } },
};

function persisted(observed: UsageSnapshot, version = updateTime): Response {
  return Response.json({
    name: `projects/${projectId}/databases/(default)/documents/users/${observed.userId}/devices/${observed.deviceId}/providers/${observed.providerId}`,
    updateTime: version,
    fields: {
      userId: { stringValue: observed.userId },
      deviceId: { stringValue: observed.deviceId },
      providerId: { stringValue: observed.providerId },
      fetchedAt: { stringValue: observed.fetchedAt },
    },
  });
}

function committed(version = updateTime): Response {
  return Response.json({ writeResults: [{ updateTime: version }], commitTime: version });
}

async function inTemp(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'quota-watermarks-test-'));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

describe('quota observation watermarks', () => {
  it('uses a scoped cloud read on first run and protects a newer existing observation', async () => {
    await inTemp(async (root) => {
      const fetch_ = vi.fn<typeof fetch>().mockResolvedValueOnce(persisted({ ...snapshot, fetchedAt: newerAt }));
      const options = { root, fetch: fetch_, now };
      const writer = createQuotaSnapshotWriter(projectId, options);
      await expect(writer(auth, snapshot)).resolves.toBe('superseded');
      await expect(createQuotaSnapshotWriter(projectId, options)(auth, snapshot)).resolves.toBe('superseded');
      expect(fetch_).toHaveBeenCalledTimes(1);
      const [input, init] = fetch_.mock.calls[0]!;
      expect(init?.method).toBe('GET');
      expect(new URL(input as URL).searchParams.getAll('mask.fieldPaths')).toEqual(['userId', 'deviceId', 'providerId', 'fetchedAt']);
    });
  });

  it('confirms a conditional create and persists only the cloud revision and observation time', async () => {
    await inTemp(async (root) => {
      const fetch_ = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(committed());
      const options = { root, fetch: fetch_, now };
      await expect(createQuotaSnapshotWriter(projectId, options)(auth, snapshot)).resolves.toBe('written');
      const [input, init] = fetch_.mock.calls[1]!;
      expect(init?.method).toBe('POST');
      expect(new URL(input as URL).pathname).toContain('documents:commit');
      expect(JSON.parse(init!.body as string).writes[0].currentDocument).toEqual({ exists: false });

      const secondWriter = createQuotaSnapshotWriter(projectId, options);
      await expect(secondWriter(auth, { ...snapshot, syncedAt: '2026-11-30T02:05:02.000Z' })).resolves.toBe('unchanged');
      await expect(secondWriter(auth, { ...snapshot, fetchedAt: previousAt })).resolves.toBe('superseded');
      expect(fetch_).toHaveBeenCalledTimes(2);
      const directory = path.join(root, 'quota-watermarks');
      const [file] = await readdir(directory);
      expect(file).toMatch(/^[0-9a-f]{64}\.json$/);
      expect(JSON.parse(await readFile(path.join(directory, file!), 'utf8'))).toEqual({ observedAt, updateTime });
    });
  });

  it('uses the exact remote revision and does not repeat a write after an uncertain result', async () => {
    await inTemp(async (root) => {
      const fetch_ = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(persisted({ ...snapshot, fetchedAt: previousAt }))
        .mockRejectedValueOnce(new Error('network disconnected after request'))
        .mockResolvedValueOnce(persisted(snapshot));
      const options = { root, fetch: fetch_, now };
      await expect(createQuotaSnapshotWriter(projectId, options)(auth, snapshot)).rejects.toThrow();
      const init = fetch_.mock.calls[1]![1]!;
      expect(JSON.parse(init.body as string).writes[0].currentDocument).toEqual({ updateTime });
      await expect(createQuotaSnapshotWriter(projectId, options)(auth, snapshot)).resolves.toBe('unchanged');
      expect(fetch_.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST', 'GET']);
    });
  });

  it('rereads once on a version conflict and never attempts a second write that tick', async () => {
    await inTemp(async (root) => {
      const fetch_ = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(committed())
        .mockResolvedValueOnce(new Response(null, { status: 412 }))
        .mockResolvedValueOnce(persisted({ ...snapshot, fetchedAt: newerAt }));
      const options = { root, fetch: fetch_, now };
      const newer = { ...snapshot, fetchedAt: newerAt, syncedAt: newerAt };
      await expect(createQuotaSnapshotWriter(projectId, options)(auth, snapshot)).resolves.toBe('written');
      await expect(createQuotaSnapshotWriter(projectId, options)(auth, newer)).resolves.toBe('unchanged');
      expect(fetch_.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST', 'POST', 'GET']);
    });
  });

  it('never reuses watermarks across backend, UID, device or provider identities', async () => {
    await inTemp(async (root) => {
      const fetch_ = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(committed())
        .mockImplementation(async () => new Response(null, { status: 403 }));
      const options = { root, fetch: fetch_, now };
      const writer = createQuotaSnapshotWriter(projectId, options);
      await expect(writer(auth, snapshot)).resolves.toBe('written');
      await expect(writer(auth, { ...snapshot, userId: 'test-other-user' })).rejects.toThrow('quota_identity_mismatch');
      expect(fetch_).toHaveBeenCalledTimes(2);

      await expect(writer({ ...auth, uid: 'test-other-user' }, { ...snapshot, userId: 'test-other-user' })).rejects.toThrow('firestore_quota_read_failed');
      await expect(writer(auth, { ...snapshot, deviceId: 'test-other-device' })).rejects.toThrow('firestore_quota_read_failed');
      await expect(writer(auth, { ...snapshot, providerId: 'test-other-provider' })).rejects.toThrow('firestore_quota_read_failed');
      await expect(createQuotaSnapshotWriter('other-project', options)(auth, snapshot)).rejects.toThrow('firestore_quota_read_failed');
      expect(fetch_).toHaveBeenCalledTimes(6);
    });
  });
});
