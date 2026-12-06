import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertFails, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { collectionGroup, doc, getDoc, getDocs, query, setDoc, where } from 'firebase/firestore';
import { createMockUserToken } from '@firebase/util';
import { runSyncWithDependencies, serializeSafeSnapshot } from '../apps/agent/src/sync';
import { createQuotaSnapshotWriter } from '../apps/agent/src/quota-watermarks';
import { fetchOpenUsageLimits, readAgyStatusLineQuota, readLegacyUsageHistory } from '@94ai/openusage';
import { healthDocPath, historyDocPath, usageDocPath } from '@94ai/firebase';

let env: RulesTestEnvironment;
let server: http.Server;
let baseUrl = '';
let statusLineDir = '';

const ACCEPTANCE_TIME = new Date('2026-09-06T10:00:00.000Z');

function fetchSyntheticAgyStatusLine(auth: { uid: string }, deviceId: string, syncedAt: string) {
  return readAgyStatusLineQuota({
    userId: auth.uid, deviceId, syncedAt, now: ACCEPTANCE_TIME,
    filePath: path.join(statusLineDir, 'agy-statusline.json'), env: {},
  });
}


function openUsagePayload() {
  const now = ACCEPTANCE_TIME.getTime();
  const fetchedAt = new Date(now - 30_000).toISOString();
  const expiresAt = new Date(now + 300_000).toISOString();
  return {
    schema: 'openusage.limits.v1',
    providers: {
      codex: { plan: 'Pro', fetchedAt, expiresAt, stale: false, resources: {
        weekly: { kind: 'consumption', unit: 'percent', used: 80, limit: 100, remaining: 20 },
        rateLimitResets: { kind: 'balance', unit: 'resets', available: 3, expiresAt: [expiresAt] },
      } },
      antigravity: { plan: 'Ultra', fetchedAt, expiresAt, stale: false, resources: {
        geminiSession: { kind: 'consumption', unit: 'percent', used: 4, limit: 100, remaining: 96 },
        geminiWeekly: { kind: 'consumption', unit: 'percent', used: 23, limit: 100, remaining: 77 },
      } },
      'claude@team-a': { plan: 'Max', fetchedAt, expiresAt, stale: false, resources: {
        session: { kind: 'consumption', unit: 'percent', used: 37, limit: 100, remaining: 63 },
        weekly: { kind: 'consumption', unit: 'percent', used: 58, limit: 100, remaining: 42 },
        fable: { kind: 'consumption', unit: 'percent', used: 20, limit: 100, remaining: 80 },
      } },
    },
    errors: [],
  };
}


function openUsageHistoryPayload() {
  return [{
    providerId: 'codex', plan: 'Pro', fetchedAt: '2026-09-06T10:00:00.000Z', lines: [
      { type: 'text', label: 'Today', value: '$1.25 · 100 tokens' },
      { type: 'text', label: 'Yesterday', value: '$0.50 · 50 tokens' },
      { type: 'text', label: 'Last 30 Days', value: '$9.00 · 900 tokens' },
      { type: 'barChart', label: 'Usage Trend', points: [
        { label: 'Sep 5', value: 50, valueLabel: '50 tokens' },
        { label: 'Sep 6', value: 100, valueLabel: '100 tokens' },
      ] },
    ],
  }];
}

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-94aiusage',
    firestore: { rules: fs.readFileSync('firestore.rules', 'utf8') },
  });
  server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url === '/v1/usage' ? openUsageHistoryPayload() : openUsagePayload()));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture server failed to start');
  baseUrl = `http://127.0.0.1:${address.port}`;
  statusLineDir = await mkdtemp(path.join(os.tmpdir(), 'agy-acceptance-'));
  fs.writeFileSync(path.join(statusLineDir, 'agy-statusline.json'), JSON.stringify({
    observed_at: '2026-09-06T09:59:30.000Z',
    plan_tier: 'pro',
    email: ['synthetic-owner', 'example.invalid'].join('@'),
    conversation_id: 'synthetic-private-conversation',
    context_window: { used_tokens: 123 },
    quota: {
      'gemini-5h': { remaining_fraction: 0.72 },
      'gemini-7d': { remaining_fraction: 0.91 },
    },
  }), { mode: 0o600 });

});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await env.cleanup();
  if (statusLineDir) await rm(statusLineDir, { recursive: true, force: true });
});

describe('v1 local agent + Firestore acceptance', () => {
  it('syncs three providers using official statusLine, isolates users, keeps last-good data, and rejects secrets', async () => {
    const aliceDb = env.authenticatedContext('agent-alice').firestore();
    const sync = () => runSyncWithDependencies({
      now: () => ACCEPTANCE_TIME,
      getDeviceId: async () => 'device-acceptance',
      getAuthContext: async () => ({ uid: 'agent-alice', idToken: 'test-id-token', close: async () => undefined }),
      fetchLimits: () => fetchOpenUsageLimits({ baseUrl }),
      fetchAgyStatusLine: fetchSyntheticAgyStatusLine,
      writeSnapshot: async (auth, snapshot) => {
        await setDoc(doc(aliceDb, usageDocPath(auth.uid, snapshot.deviceId, snapshot.providerId)), snapshot);
      },
    });

    const result = await sync();
    expect(result.providerCount).toBe(3);
    const ownerQuery = query(collectionGroup(aliceDb, 'providers'), where('userId', '==', 'agent-alice'));
    expect((await getDocs(ownerQuery)).size).toBe(3);
    const savedAgy = (await getDoc(doc(aliceDb, usageDocPath('agent-alice', 'device-acceptance', 'antigravity')))).data()!;
    expect(savedAgy.sourceVersion).toBe('agy.statusline.v1');
    expect(savedAgy.resources.geminiSession.remaining).toBe(72);
    expect(savedAgy.resources.geminiWeekly.remaining).toBe(91);
    expect(JSON.stringify(savedAgy)).not.toMatch(/synthetic-owner|synthetic-private-conversation|used_tokens/);


    const bobDb = env.authenticatedContext('bob').firestore();
    await assertFails(getDocs(query(collectionGroup(bobDb, 'providers'), where('userId', '==', 'agent-alice'))));

    await expect(runSyncWithDependencies({
      now: () => ACCEPTANCE_TIME,
      getDeviceId: async () => 'device-acceptance',
      getAuthContext: async () => ({ uid: 'agent-alice', idToken: 'test-id-token', close: async () => undefined }),
      fetchLimits: () => fetchOpenUsageLimits({ baseUrl: 'http://127.0.0.1:9', timeoutMs: 50 }),
      writeSnapshot: async (auth, snapshot) => {
        await setDoc(doc(aliceDb, usageDocPath(auth.uid, snapshot.deviceId, snapshot.providerId)), snapshot);
      },
    })).rejects.toThrow();
    expect((await getDocs(ownerQuery)).size).toBe(3);

    expect(() => serializeSafeSnapshot({ ...openUsagePayload(), access_token: 'secret-value' })).toThrow(/sensitive/i);
    await assertFails(setDoc(doc(aliceDb, 'users/agent-alice/devices/device-acceptance/providers/bad'), {
      schemaVersion: 1, userId: 'agent-alice', deviceId: 'device-acceptance', providerId: 'bad',
      fetchedAt: new Date().toISOString(), syncedAt: new Date().toISOString(), expiresAt: new Date().toISOString(),
      stale: false, resources: {}, access_token: 'secret-value',
    }));
  });

  it('never syncs legacy Antigravity quota when official statusLine is absent', async () => {
    const uid = 'no-agy-alice';
    const deviceId = 'device-no-agy';
    const db = env.authenticatedContext(uid).firestore();
    const result = await runSyncWithDependencies({
      now: () => ACCEPTANCE_TIME,
      getDeviceId: async () => deviceId,
      getAuthContext: async () => ({ uid, idToken: 'test-id-token', close: async () => undefined }),
      fetchLimits: () => fetchOpenUsageLimits({ baseUrl }),
      fetchAgyStatusLine: (auth, devId, syncedAt) => readAgyStatusLineQuota({
        userId: auth.uid, deviceId: devId, syncedAt, now: ACCEPTANCE_TIME,
        filePath: path.join(statusLineDir, 'missing.json'), env: {},
      }),
      writeSnapshot: async (auth, snapshot) => setDoc(doc(db, usageDocPath(auth.uid, snapshot.deviceId, snapshot.providerId)), snapshot),
    });
    expect(result.providerCount).toBe(2);
    expect((await getDocs(query(collectionGroup(db, 'providers'), where('userId', '==', uid)))).size).toBe(2);
    expect((await getDoc(doc(db, usageDocPath(uid, deviceId, 'antigravity')))).exists()).toBe(false);
  });

  it('syncs numeric history aggregates for the owner and denies another UID', async () => {
    const aliceDb = env.authenticatedContext('history-alice').firestore();
    const historyRef = doc(aliceDb, historyDocPath('history-alice', 'device-history', 'codex'));
    const result = await runSyncWithDependencies({
      now: () => ACCEPTANCE_TIME,
      getDeviceId: async () => 'device-history',
      getAuthContext: async () => ({ uid: 'history-alice', idToken: 'test-id-token', close: async () => undefined }),
      fetchLimits: () => fetchOpenUsageLimits({ baseUrl }),
      writeSnapshot: async (auth, snapshot) => setDoc(doc(aliceDb, usageDocPath(auth.uid, snapshot.deviceId, snapshot.providerId)), snapshot),
      fetchHistory: () => readLegacyUsageHistory((_, init) => fetch(`${baseUrl}/v1/usage`, init), new Date('2026-09-06T10:00:00.000Z')),
      readHistory: async () => undefined,
      writeHistory: async (_auth, history) => setDoc(historyRef, history),
    });
    expect(result.historyProviderCount).toBe(1);
    const saved = (await getDoc(historyRef)).data()!;
    expect(saved.periods.today).toEqual({ tokens: 100, estimatedCostUsd: 1.25 });
    expect(saved.daily).toHaveLength(2);
    expect(JSON.stringify(saved)).not.toMatch(/prompt|response|access[_-]?token|refresh[_-]?token/i);

    const bobDb = env.authenticatedContext('history-bob').firestore();
    await assertFails(getDoc(doc(bobDb, historyDocPath('history-alice', 'device-history', 'codex'))));
  });


  it('syncs minimal device health for the owner and denies another UID', async () => {
    const aliceDb = env.authenticatedContext('health-alice').firestore();
    const healthRef = doc(aliceDb, healthDocPath('health-alice', 'device-health'));
    const result = await runSyncWithDependencies({
      now: () => ACCEPTANCE_TIME,
      getDeviceId: async () => 'device-health',
      getAuthContext: async () => ({ uid: 'health-alice', idToken: 'test-id-token', close: async () => undefined }),
      fetchLimits: () => fetchOpenUsageLimits({ baseUrl }),
      writeSnapshot: async (auth, snapshot) => setDoc(doc(aliceDb, usageDocPath(auth.uid, snapshot.deviceId, snapshot.providerId)), snapshot),
      fetchAgyStatusLine: fetchSyntheticAgyStatusLine,
      backgroundReady: async () => true,
      writeHealth: async (_auth, health) => setDoc(healthRef, health),
    });
    expect(result.providerCount).toBe(3);
    const saved = (await getDoc(healthRef)).data()!;
    expect(saved).toMatchObject({ engine: 'ready', background: 'ready', sync: 'ready', providerReadyCount: 3, providerWarningCount: 0 });
    expect(JSON.stringify(saved)).not.toMatch(/token|stderr|\/Users\//i);
    const bobDb = env.authenticatedContext('health-bob').firestore();
    await assertFails(getDoc(doc(bobDb, healthDocPath('health-alice', 'device-health'))));
  });

});


describe('conditional quota writes on the Firestore Emulator', () => {
  it('skips a repeated observation, protects a newer cloud revision, and enforces the authenticated UID', async () => {
    const endpoint = process.env.FIRESTORE_EMULATOR_HOST;
    if (!endpoint) throw new Error('this acceptance test requires the Firestore Emulator');
    const projectId = 'demo-94aiusage';
    const root = await mkdtemp(path.join(os.tmpdir(), 'quota-acceptance-'));
    const requests: Array<{ method?: string | undefined; status: number }> = [];
    const emulatorFetch = async (input: URL | Request | string, init?: RequestInit) => {
      const cloudUrl = new URL(input instanceof Request ? input.url : input);
      const response = await fetch(`http://${endpoint}${cloudUrl.pathname}${cloudUrl.search}`, init);
      requests.push({ method: init?.method, status: response.status });
      return response;
    };
    const uid = 'watermark-acceptance-user';
    const auth = { uid, idToken: createMockUserToken({ sub: uid }, projectId) };
    const now = Date.now();
    const date = (offset: number) => new Date(now + offset).toISOString();
    const snapshot = {
      schemaVersion: 1 as const,
      providerId: 'codex.ou2.689c6bdcdde1c51eca5bea19122f6dda',
      userId: uid,
      deviceId: 'watermark-acceptance-mac',
      sourceVersion: 'openusage.limits.v2',
      syncedAt: date(-10_000),
      fetchedAt: date(-120_000),
      expiresAt: date(300_000),
      stale: false,
      resources: { session: { kind: 'consumption' as const, unit: 'percent', used: 20 } },
    };
    try {
      const writerA = createQuotaSnapshotWriter(projectId, { root: path.join(root, 'writer-a'), fetch: emulatorFetch });
      const writerB = createQuotaSnapshotWriter(projectId, { root: path.join(root, 'writer-b'), fetch: emulatorFetch });
      await expect(writerA(auth, snapshot)).resolves.toBe('written');
      await expect(writerA(auth, snapshot)).resolves.toBe('unchanged');
      expect(requests.map(({ method, status }) => [method, status])).toEqual([['GET', 404], ['POST', 200]]);

      const latest = { ...snapshot, fetchedAt: date(-60_000) };
      await expect(writerB(auth, latest)).resolves.toBe('written');
      await expect(writerA(auth, { ...snapshot, fetchedAt: date(-90_000) })).resolves.toBe('superseded');
      expect(requests.slice(4).map(({ method }) => method)).toEqual(['POST', 'GET']);
      expect(requests[4]?.status).toBeGreaterThanOrEqual(400);

      const ownerDb = env.authenticatedContext(uid).firestore();
      const persisted = await getDoc(doc(ownerDb, usageDocPath(uid, snapshot.deviceId, snapshot.providerId)));
      expect(persisted.data()?.fetchedAt).toBe(latest.fetchedAt);

      const other = 'watermark-other-user';
      await expect(writerA({ ...auth, uid: other }, { ...snapshot, userId: other })).rejects.toThrow('firestore_quota_read_failed');
      expect(requests.at(-1)).toEqual({ method: 'GET', status: 403 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
