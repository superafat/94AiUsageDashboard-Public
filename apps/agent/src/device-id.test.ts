import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { link, mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  acquireExclusiveClaim,
  getDeviceLineage,
  getOrCreateDeviceId,
  isProcessAlive,
  readClaimRecord,
  readRotationLock,
  RECLAIM_GATE_FILENAME,
  recoverDeviceRotation,
  releaseExclusiveClaim,
  releaseRotationLock,
  rotateDeviceId,
  safeCleanupDeadClaim,
  safeCleanupDeadTakeoverLock,
  safelyReclaimStaleLock,
} from './device-id';

describe('getOrCreateDeviceId', () => {
  it('creates a random stable installation id without hardware identity', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-device-'));
    const file = path.join(dir, 'device-id');
    const first = await getOrCreateDeviceId(file);
    const second = await getOrCreateDeviceId(file);
    expect(second).toBe(first);
    expect(first).toMatch(/^[0-9a-f-]{36}$/i);
    expect(first).not.toContain(os.hostname());
    expect((await readFile(file, 'utf8')).trim()).toBe(first);
  });
});

describe('rotateDeviceId and getDeviceLineage', () => {
  it('durable rotation binds oldDeviceId -> newDeviceId and establishes verified lineage', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-lineage-'));
    const initialId = await getOrCreateDeviceId(path.join(dir, 'device-id'));

    const { oldDeviceId, newDeviceId } = await rotateDeviceId(dir, 'user_requested');
    expect(oldDeviceId).toBe(initialId);
    expect(newDeviceId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(newDeviceId).not.toBe(oldDeviceId);

    const lineage = await getDeviceLineage(dir);
    expect(lineage.verified).toBe(true);
    expect(lineage.replacedDeviceId).toBe(oldDeviceId);
    expect(lineage.predecessorDeviceIds).toEqual([oldDeviceId]);
  });

  it('multi-generation rotation traces full chain Dev1 -> Dev2 -> Dev3', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-lineage-'));
    const dev1 = await getOrCreateDeviceId(path.join(dir, 'device-id'));
    const { newDeviceId: dev2 } = await rotateDeviceId(dir, 'migration');
    const { newDeviceId: dev3 } = await rotateDeviceId(dir, 'user_requested');

    const currentId = (await readFile(path.join(dir, 'device-id'), 'utf8')).trim();
    expect(currentId).toBe(dev3);

    const lineage = await getDeviceLineage(dir);
    expect(lineage.verified).toBe(true);
    expect(lineage.replacedDeviceId).toBe(dev2);
    expect(lineage.predecessorDeviceIds).toEqual([dev1, dev2]);
  });

  it('arbitrary copied pre-* file without rotation record is unverified and has no replacedDeviceId', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-lineage-'));
    const currentId = await getOrCreateDeviceId(path.join(dir, 'device-id'));
    expect(currentId).toBeDefined();
    const fakeUuid = '99999999-9999-4999-8999-999999999999';
    await writeFile(path.join(dir, 'device-id.pre-fake-20260901-000000'), `${fakeUuid}\n`);

    const lineage = await getDeviceLineage(dir);
    expect(lineage.verified).toBe(false);
    expect(lineage.replacedDeviceId).toBeUndefined();
    expect(lineage.unverifiedPredecessors).toEqual([fakeUuid]);
  });

  it('stale unrelated rotation record for another device does not attest current device', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-lineage-'));
    const currentId = await getOrCreateDeviceId(path.join(dir, 'device-id'));
    expect(currentId).toBeDefined();
    // Manually create device-lineage.json with an unrelated rotation
    const unrelatedOld = '11111111-1111-4111-8111-111111111111';
    const unrelatedNew = '22222222-2222-4222-8222-222222222222';
    await writeFile(
      path.join(dir, 'device-lineage.json'),
      JSON.stringify({
        version: 1,
        rotations: [{ fromDeviceId: unrelatedOld, toDeviceId: unrelatedNew, rotatedAt: '2026-09-01T00:00:00.000Z' }],
      }),
    );

    const lineage = await getDeviceLineage(dir);
    expect(lineage.verified).toBe(false);
    expect(lineage.replacedDeviceId).toBeUndefined();
  });

  it('reinstall or missing files fails safe with verified: false', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-lineage-empty-'));
    const lineage = await getDeviceLineage(dir);
    expect(lineage.verified).toBe(false);
    expect(lineage.replacedDeviceId).toBeUndefined();
    expect(lineage.predecessorDeviceIds).toBeUndefined();
  });

  describe('durable restart-safe rotateDeviceId transaction and recovery', () => {
    it('recovers after crash at Point 1: after prepare (prepare file written, device-id not switched)', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-crash-pt1-'));
      const dev1 = await getOrCreateDeviceId(path.join(dir, 'device-id'));

      let preparedTo: string | undefined;
      await expect(
        rotateDeviceId(dir, 'test_reason', {
          onAfterPrepare: (record) => {
            preparedTo = record.toDeviceId;
            throw new Error('simulated crash at Point 1');
          },
        }),
      ).rejects.toThrow('simulated crash at Point 1');

      // prepare file exists, current device-id is still dev1
      const prepareRaw = await readFile(path.join(dir, 'device-lineage.prepare.json'), 'utf8');
      expect(JSON.parse(prepareRaw).toDeviceId).toBe(preparedTo);
      expect((await readFile(path.join(dir, 'device-id'), 'utf8')).trim()).toBe(dev1);

      // Recovery should complete the transaction safely
      const recovered = await recoverDeviceRotation(dir);
      expect(recovered).toEqual({ oldDeviceId: dev1, newDeviceId: preparedTo });

      // Verified lineage and updated device-id
      expect((await readFile(path.join(dir, 'device-id'), 'utf8')).trim()).toBe(preparedTo);
      const lineage = await getDeviceLineage(dir);
      expect(lineage.verified).toBe(true);
      expect(lineage.replacedDeviceId).toBe(dev1);
      expect(lineage.predecessorDeviceIds).toEqual([dev1]);

      // Prepare file must be cleaned up
      await expect(readFile(path.join(dir, 'device-lineage.prepare.json'), 'utf8')).rejects.toThrow();
    });

    it('recovers after crash at Point 2: after new device-id temp write', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-crash-pt2-'));
      const dev1 = await getOrCreateDeviceId(path.join(dir, 'device-id'));

      await expect(
        rotateDeviceId(dir, 'test_reason', {
          onAfterTempDeviceWrite: () => {
            throw new Error('simulated crash at Point 2');
          },
        }),
      ).rejects.toThrow('simulated crash at Point 2');

      const recovered = await recoverDeviceRotation(dir);
      expect(recovered).toBeDefined();
      expect(recovered!.oldDeviceId).toBe(dev1);

      const lineage = await getDeviceLineage(dir);
      expect(lineage.verified).toBe(true);
      expect(lineage.replacedDeviceId).toBe(dev1);
    });

    it('recovers after crash at Point 3: after device-id rename (before lineage commit)', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-crash-pt3-'));
      const dev1 = await getOrCreateDeviceId(path.join(dir, 'device-id'));

      let preparedTo: string | undefined;
      await expect(
        rotateDeviceId(dir, 'test_reason', {
          onAfterPrepare: (r) => { preparedTo = r.toDeviceId; },
          onAfterDeviceRename: () => {
            throw new Error('simulated crash at Point 3');
          },
        }),
      ).rejects.toThrow('simulated crash at Point 3');

      // device-id is already renamed to preparedTo, but lineage not committed
      expect((await readFile(path.join(dir, 'device-id'), 'utf8')).trim()).toBe(preparedTo);

      const recovered = await recoverDeviceRotation(dir);
      expect(recovered).toEqual({ oldDeviceId: dev1, newDeviceId: preparedTo });

      const lineage = await getDeviceLineage(dir);
      expect(lineage.verified).toBe(true);
      expect(lineage.replacedDeviceId).toBe(dev1);
      await expect(readFile(path.join(dir, 'device-lineage.prepare.json'), 'utf8')).rejects.toThrow();
    });

    it('recovers after crash at Point 4: before lineage commit', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-crash-pt4-'));
      const dev1 = await getOrCreateDeviceId(path.join(dir, 'device-id'));

      await expect(
        rotateDeviceId(dir, 'test_reason', {
          onBeforeLineageCommit: () => {
            throw new Error('simulated crash at Point 4');
          },
        }),
      ).rejects.toThrow('simulated crash at Point 4');

      const recovered = await recoverDeviceRotation(dir);
      expect(recovered).toBeDefined();
      expect(recovered!.oldDeviceId).toBe(dev1);

      const lineage = await getDeviceLineage(dir);
      expect(lineage.verified).toBe(true);
      expect(lineage.replacedDeviceId).toBe(dev1);
    });

    it('recovers after crash at Point 5: after lineage commit (before prepare file deletion)', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-crash-pt5-'));
      const dev1 = await getOrCreateDeviceId(path.join(dir, 'device-id'));

      let preparedTo: string | undefined;
      await expect(
        rotateDeviceId(dir, 'test_reason', {
          onAfterPrepare: (r) => { preparedTo = r.toDeviceId; },
          onAfterLineageCommit: () => {
            throw new Error('simulated crash at Point 5');
          },
        }),
      ).rejects.toThrow('simulated crash at Point 5');

      // prepare file still exists
      const prepareRaw = await readFile(path.join(dir, 'device-lineage.prepare.json'), 'utf8');
      expect(JSON.parse(prepareRaw).toDeviceId).toBe(preparedTo);

      // Recovery should not duplicate rotation entry and should delete prepare file
      const recovered = await recoverDeviceRotation(dir);
      expect(recovered).toEqual({ oldDeviceId: dev1, newDeviceId: preparedTo });

      const store = JSON.parse(await readFile(path.join(dir, 'device-lineage.json'), 'utf8'));
      expect(store.rotations).toHaveLength(1);
      await expect(readFile(path.join(dir, 'device-lineage.prepare.json'), 'utf8')).rejects.toThrow();
    });

    it('retry must NOT create B -> C while A -> B is unresolved', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-retry-safe-'));
      const devA = await getOrCreateDeviceId(path.join(dir, 'device-id'));

      let preparedB: string | undefined;
      await expect(
        rotateDeviceId(dir, 'first_attempt', {
          onAfterPrepare: (r) => {
            preparedB = r.toDeviceId;
            throw new Error('crashed before completing A -> B');
          },
        }),
      ).rejects.toThrow('crashed before completing A -> B');

      // An interrupted rotation exists (A -> B).
      // Now retry rotateDeviceId: it MUST resolve A -> B first, NOT create B -> C!
      const retryResult = await rotateDeviceId(dir, 'second_attempt');
      expect(retryResult.oldDeviceId).toBe(devA);
      expect(retryResult.newDeviceId).toBe(preparedB);

      // Verified lineage now shows A -> B
      const lineage = await getDeviceLineage(dir);
      expect(lineage.verified).toBe(true);
      expect(lineage.replacedDeviceId).toBe(devA);
      expect(lineage.predecessorDeviceIds).toEqual([devA]);

      // Next rotation from B -> C is now clean and valid
      const nextRotation = await rotateDeviceId(dir, 'third_attempt');
      expect(nextRotation.oldDeviceId).toBe(preparedB);
      expect(nextRotation.newDeviceId).not.toBe(preparedB);

      const nextLineage = await getDeviceLineage(dir);
      expect(nextLineage.verified).toBe(true);
      expect(nextLineage.replacedDeviceId).toBe(preparedB);
      expect(nextLineage.predecessorDeviceIds).toEqual([devA, preparedB]);
    });

    it('stale prepare A -> B with current C preserves C and quarantines stale prepare', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-stale-c-'));
      const devA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const devB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const devC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

      // Current device-id is C
      await writeFile(path.join(dir, 'device-id'), `${devC}\n`);

      // Stale prepare file exists for A -> B
      await writeFile(
        path.join(dir, 'device-lineage.prepare.json'),
        JSON.stringify({ fromDeviceId: devA, toDeviceId: devB, rotatedAt: '2026-09-01T00:00:00.000Z' }),
      );

      // Recovery must NOT overwrite C with B
      const recovered = await recoverDeviceRotation(dir);
      expect(recovered).toBeNull();

      // Current device-id must still be C
      expect((await readFile(path.join(dir, 'device-id'), 'utf8')).trim()).toBe(devC);

      // device-lineage.prepare.json must have been renamed to conflict quarantine file
      await expect(readFile(path.join(dir, 'device-lineage.prepare.json'), 'utf8')).rejects.toThrow();

      const { readdir } = await import('node:fs/promises');
      const files = await readdir(dir);
      const conflictFiles = files.filter((f) => f.startsWith('device-lineage.prepare.conflict-'));
      expect(conflictFiles).toHaveLength(1);
    });

    it('concurrent rotateDeviceId calls serialize safely without error', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-concurrent-rot-'));
      const initialId = await getOrCreateDeviceId(path.join(dir, 'device-id'));

      // Launch two concurrent rotateDeviceId calls
      const [res1, res2] = await Promise.all([
        rotateDeviceId(dir, 'concurrent_1'),
        rotateDeviceId(dir, 'concurrent_2'),
      ]);

      expect(res1.newDeviceId).not.toBe(res1.oldDeviceId);
      expect(res2.newDeviceId).not.toBe(res2.oldDeviceId);

      // One must have chained from the other
      const results = [res1, res2];
      const first = results.find((r) => r.oldDeviceId === initialId)!;
      expect(first).toBeDefined();
      const second = results.find((r) => r.oldDeviceId === first.newDeviceId)!;
      expect(second).toBeDefined();

      const currentId = (await readFile(path.join(dir, 'device-id'), 'utf8')).trim();
      expect(currentId).toBe(second.newDeviceId);

      const lineage = await getDeviceLineage(dir);
      expect(lineage.verified).toBe(true);
      expect(lineage.replacedDeviceId).toBe(first.newDeviceId);
      expect(lineage.predecessorDeviceIds).toEqual([initialId, first.newDeviceId]);
    });

    it('isProcessAlive accurately detects living vs non-existent processes', () => {
      expect(isProcessAlive(process.pid)).toBe(true);
      expect(isProcessAlive(99999999)).toBe(false);
      expect(isProcessAlive(-1)).toBe(false);
      expect(isProcessAlive(0)).toBe(false);
    });

    it('stale lock with dead PID or expired TTL is quarantined and rotation proceeds', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-stale-lock-'));
      const dev1 = await getOrCreateDeviceId(path.join(dir, 'device-id'));

      // Write a rotate.lock with dead PID
      const lockPath = path.join(dir, 'rotate.lock');
      await writeFile(
        lockPath,
        JSON.stringify({
          pid: 99999999,
          createdAt: Date.now() - 60_000,
          nonce: 'stale-nonce',
        }) + '\n',
      );

      // rotateDeviceId should detect stale lock, quarantine it, and proceed
      const result = await rotateDeviceId(dir, 'after_crash_recovery');
      expect(result.oldDeviceId).toBe(dev1);
      expect(result.newDeviceId).not.toBe(dev1);

      // Verify quarantine file was created
      const files = await readdir(dir);
      const staleLockFiles = files.filter((f) => f.startsWith('rotate.lock.stale-'));
      expect(staleLockFiles.length).toBeGreaterThanOrEqual(1);

      // Lineage is verified
      const lineage = await getDeviceLineage(dir);
      expect(lineage.verified).toBe(true);
      expect(lineage.replacedDeviceId).toBe(dev1);
    });

    it('active lock owned by live PID is not stolen and times out', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-active-lock-'));
      await getOrCreateDeviceId(path.join(dir, 'device-id'));

      // Write an active rotate.lock owned by current live process
      const lockPath = path.join(dir, 'rotate.lock');
      const activeLockPayload = {
        pid: process.pid,
        createdAt: Date.now(),
        nonce: 'active-nonce-123',
      };
      await writeFile(lockPath, JSON.stringify(activeLockPayload) + '\n');

      // Attempt to rotate with short timeout (100ms)
      await expect(
        rotateDeviceId(dir, 'steal_attempt', { lockTimeoutMs: 100 }),
      ).rejects.toThrow('Timed out waiting for rotate.lock');

      // Lock file must not be stolen or deleted
      const lockContent = JSON.parse(await readFile(lockPath, 'utf8'));
      expect(lockContent.nonce).toBe('active-nonce-123');
    });

    it('active rotation lock prevents recoverDeviceRotation() from racing around the transaction', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-race-prevent-'));
      const devA = await getOrCreateDeviceId(path.join(dir, 'device-id'));
      const devB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

      // Simulate an active rotation holding rotate.lock
      const lockPath = path.join(dir, 'rotate.lock');
      await writeFile(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          createdAt: Date.now(),
          nonce: 'active-rotation-nonce',
        }) + '\n',
      );

      // Prepare file exists for devA -> devB
      const preparePath = path.join(dir, 'device-lineage.prepare.json');
      await writeFile(
        preparePath,
        JSON.stringify({
          fromDeviceId: devA,
          toDeviceId: devB,
          rotatedAt: new Date().toISOString(),
          reason: 'in_flight',
        }),
      );

      // A concurrent read or startup call to recoverDeviceRotation must bail out (return null)
      // and NOT mutate device-id or lineage
      const recoveryAttempt = await recoverDeviceRotation(dir);
      expect(recoveryAttempt).toBeNull();

      // device-id remains devA
      const currentId = (await readFile(path.join(dir, 'device-id'), 'utf8')).trim();
      expect(currentId).toBe(devA);

      // prepare file was NOT touched/deleted
      expect(JSON.parse(await readFile(preparePath, 'utf8')).toDeviceId).toBe(devB);

      // Once active lock is released (or expired), recoverDeviceRotation resolves devA -> devB
      const { unlink } = await import('node:fs/promises');
      await unlink(lockPath);

      const lateRecovery = await recoverDeviceRotation(dir);
      expect(lateRecovery).toEqual({ oldDeviceId: devA, newDeviceId: devB });
      expect((await readFile(path.join(dir, 'device-id'), 'utf8')).trim()).toBe(devB);
    });

    it('live holder older than TTL remains protected and is never stolen', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-live-older-ttl-'));
      await getOrCreateDeviceId(path.join(dir, 'device-id'));

      // Active lock held by current live process, but created 30s ago (> 10s TTL)
      const lockPath = path.join(dir, 'rotate.lock');
      await writeFile(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          createdAt: Date.now() - 30_000,
          nonce: 'live-holder-30s-nonce',
        }) + '\n',
      );

      // Attempt rotation with short timeout: MUST time out and NOT steal/quarantine
      await expect(
        rotateDeviceId(dir, 'steal_attempt', { lockTimeoutMs: 100 }),
      ).rejects.toThrow('Timed out waiting for rotate.lock');

      // Lock file is intact and not moved or deleted
      const lock = await readFile(lockPath, 'utf8');
      expect(JSON.parse(lock).nonce).toBe('live-holder-30s-nonce');

      // recoverDeviceRotation also respects the live lock regardless of age
      const recovery = await recoverDeviceRotation(dir);
      expect(recovery).toBeNull();
    });

    it('owner A cannot unlink owner B replacement lock', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-ownership-release-'));
      const lockPath = path.join(dir, 'rotate.lock');

      // Owner B has acquired the lock
      await writeFile(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          createdAt: Date.now(),
          nonce: 'owner-b-nonce',
        }) + '\n',
      );

      // Owner A attempts to release its older/different lock nonce
      const released = await releaseRotationLock(dir, 'owner-a-nonce');
      expect(released).toBe(false);

      // Owner B lock is still intact on disk
      const lock = await readFile(lockPath, 'utf8');
      expect(JSON.parse(lock).nonce).toBe('owner-b-nonce');

      // Releasing with matching nonce succeeds
      const releasedB = await releaseRotationLock(dir, 'owner-b-nonce');
      expect(releasedB).toBe(true);
      await expect(readFile(lockPath, 'utf8')).rejects.toThrow();
    });

    it('two contenders racing stale-lock reclamation cannot delete/rename the winner new lock', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-stale-race-'));
      const lockPath = path.join(dir, 'rotate.lock');

      // Initially, stale lock existed from dead process
      const staleMetadata = {
        pid: 99999999,
        createdAt: Date.now() - 60_000,
        nonce: 'dead-stale-nonce',
      };

      // Contender 1 won the race and wrote its new active live lock
      await writeFile(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          createdAt: Date.now(),
          nonce: 'contender-1-winner-nonce',
        }) + '\n',
      );

      // Contender 2 now attempts to reclaim the stale lock it previously observed
      const reclaimed = await safelyReclaimStaleLock(dir, staleMetadata);
      expect(reclaimed).toBe(false);

      // Contender 1 lock is completely safe and unchanged
      const current = await readFile(lockPath, 'utf8');
      expect(JSON.parse(current).nonce).toBe('contender-1-winner-nonce');
    });

    it('two stale reclaimers with winner acquiring between them never moves winner lock path (even transiently)', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-reclaim-race-'));
      const lockPath = path.join(dir, 'rotate.lock');

      const staleMetadata = {
        pid: 99999999,
        createdAt: Date.now() - 60_000,
        nonce: 'dead-stale-nonce',
      };

      // Write stale lock file S
      await writeFile(lockPath, JSON.stringify(staleMetadata) + '\n');

      let contenderBSawReclaimBlocked = false;
      let winnerAcquisitionRefusedDuringGate = false;

      // Reclaimer A starts stale-lock reclamation
      const reclaimedA = await safelyReclaimStaleLock(dir, staleMetadata, {
        onDuringReclaimGateHeld: async () => {
          // Inside reclaim gate: S has been quarantined, reclaim gate is held by A.
          // 1. Reclaimer B tries to reclaim while A holds the gate: MUST be rejected immediately
          const reclaimedB = await safelyReclaimStaleLock(dir, staleMetadata);
          if (!reclaimedB) {
            contenderBSawReclaimBlocked = true;
          }

          // 2. Lock acquisition refuses to proceed while reclaim gate is held
          try {
            await rotateDeviceId(dir, 'attempt_during_reclaim', { lockTimeoutMs: 80 });
          } catch (err) {
            if ((err as Error).message.includes('Timed out waiting for rotate.lock')) {
              winnerAcquisitionRefusedDuringGate = true;
            }
          }
        },
      });

      expect(reclaimedA).toBe(true);
      expect(contenderBSawReclaimBlocked).toBe(true);
      expect(winnerAcquisitionRefusedDuringGate).toBe(true);

      // Now A's reclaim gate is released. Winner acquires the new live rotate.lock.
      const winnerPayload = {
        pid: process.pid,
        createdAt: Date.now(),
        nonce: 'winner-live-nonce',
      };
      await writeFile(lockPath, JSON.stringify(winnerPayload) + '\n');

      // Reclaimer B runs safelyReclaimStaleLock after Winner's live lock is active
      const reclaimedBAfterWinner = await safelyReclaimStaleLock(dir, staleMetadata);
      expect(reclaimedBAfterWinner).toBe(false);

      // Winner lock must still exist at lockPath, with EXACT same content and nonce
      const lockContent = await readFile(lockPath, 'utf8');
      expect(JSON.parse(lockContent).nonce).toBe('winner-live-nonce');

      // Prove winner lock was NEVER moved to a stale quarantine file even transiently
      const entriesAfterB = await readdir(dir);
      const staleFiles = entriesAfterB.filter((f) => f.startsWith('rotate.lock.stale-'));
      // Only the single initial quarantine from Reclaimer A should exist
      expect(staleFiles).toHaveLength(1);
    });

    it('recoverDeviceRotation and getOrCreateDeviceId cannot observe "no lock" during stale reclamation', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-reclaim-no-lock-'));
      const lockPath = path.join(dir, 'rotate.lock');
      const deviceIdPath = path.join(dir, 'device-id');
      const preparePath = path.join(dir, 'device-lineage.prepare.json');

      const devA = '11111111-1111-4111-8111-111111111111';
      const devB = '22222222-2222-4222-8222-222222222222';

      await writeFile(deviceIdPath, `${devA}\n`);
      await writeFile(
        preparePath,
        JSON.stringify({
          fromDeviceId: devA,
          toDeviceId: devB,
          rotatedAt: new Date().toISOString(),
          reason: 'unresolved_rotation',
        }) + '\n',
      );

      const staleMetadata = {
        pid: 99999999,
        createdAt: Date.now() - 60_000,
        nonce: 'dead-stale-nonce',
      };
      await writeFile(lockPath, JSON.stringify(staleMetadata) + '\n');

      let recoveryResultDuringGate: { oldDeviceId: string; newDeviceId: string } | null | 'untested' = 'untested';
      let deviceIdDuringGate: string | null = null;
      let lockPathExistedDuringGate = true;

      await safelyReclaimStaleLock(dir, staleMetadata, {
        onDuringReclaimGateHeld: async () => {
          // Verify rotate.lock has indeed been quarantined away
          try {
            await readFile(lockPath, 'utf8');
            lockPathExistedDuringGate = true;
          } catch {
            lockPathExistedDuringGate = false;
          }

          // 1. recoverDeviceRotation MUST return null and not enter the rotation transaction
          recoveryResultDuringGate = await recoverDeviceRotation(dir);

          // 2. getOrCreateDeviceId MUST return devA and not recover devB
          deviceIdDuringGate = await getOrCreateDeviceId(deviceIdPath);
        },
      });

      // Confirm rotate.lock was absent during gate
      expect(lockPathExistedDuringGate).toBe(false);

      // Confirm recoverDeviceRotation did not observe "no lock" and race around it
      expect(recoveryResultDuringGate).toBeNull();

      // Confirm deviceId was not switched to devB prematurely
      expect(deviceIdDuringGate).toBe(devA);
      expect((await readFile(deviceIdPath, 'utf8')).trim()).toBe(devA);

      // Confirm prepare file was not deleted or committed prematurely
      const prepareStillThere = await readFile(preparePath, 'utf8');
      expect(JSON.parse(prepareStillThere).toDeviceId).toBe(devB);

      // After reclaim gate is released, crash recovery can now run cleanly
      const finalRecovery = await recoverDeviceRotation(dir);
      expect(finalRecovery).toEqual({ oldDeviceId: devA, newDeviceId: devB });
      expect((await readFile(deviceIdPath, 'utf8')).trim()).toBe(devB);
    });

    it('concurrent rotateDeviceId calls serialize cleanly starting from a stale lock', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-stale-concurrent-'));
      const initialId = await getOrCreateDeviceId(path.join(dir, 'device-id'));

      // Seed a stale lock from a dead process
      await writeFile(
        path.join(dir, 'rotate.lock'),
        JSON.stringify({
          pid: 99999999,
          createdAt: Date.now() - 30_000,
          nonce: 'stale-initial-nonce',
        }) + '\n',
      );

      // Concurrently launch 3 rotations
      const results = await Promise.all([
        rotateDeviceId(dir, 'concurrent_1'),
        rotateDeviceId(dir, 'concurrent_2'),
        rotateDeviceId(dir, 'concurrent_3'),
      ]);

      expect(results).toHaveLength(3);
      const finalId = (await readFile(path.join(dir, 'device-id'), 'utf8')).trim();
      expect(finalId).not.toBe(initialId);

      const lineage = await getDeviceLineage(dir);
      expect(lineage.verified).toBe(true);
      expect(lineage.predecessorDeviceIds).toHaveLength(3);
    });

    it('stale reclaim-gate takeover is CAS-safe: contender B cannot remove winner gate A after both observe stale gate S', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-stale-gate-takeover-'));
      const gatePath = path.join(dir, RECLAIM_GATE_FILENAME);
      const lockPath = path.join(dir, 'rotate.lock');

      // 1. Seed stale reclaim gate S from dead process
      const staleGate = {
        pid: 99999999,
        createdAt: Date.now() - 60_000,
        nonce: 'dead-stale-gate-nonce',
      };
      await writeFile(gatePath, JSON.stringify(staleGate) + '\n');

      // 2. Also seed stale rotate.lock S from dead process
      const staleLock = {
        pid: 99999999,
        createdAt: Date.now() - 60_000,
        nonce: 'dead-stale-lock-nonce',
      };
      await writeFile(lockPath, JSON.stringify(staleLock) + '\n');

      let contenderBFailedTakeover = false;
      let rotationRefusedWhileGateActive = false;
      let recoveryRefusedWhileGateActive = false;

      // 3. Contender A runs safelyReclaimStaleLock with a hook executing during gate held
      const reclaimedA = await safelyReclaimStaleLock(dir, staleLock, {
        onDuringReclaimGateHeld: async () => {
          // Inside gate held: Contender A has won takeover and created its live gate A at gatePath
          const liveGateA = JSON.parse(await readFile(gatePath, 'utf8'));
          expect(liveGateA.pid).toBe(process.pid);

          // Contender B (which also observed stale gate S) now attempts takeover:
          // B's stale takeover attempt MUST NOT displace or remove A's live gate!
          const reclaimedB = await safelyReclaimStaleLock(dir, staleLock);
          if (!reclaimedB) {
            contenderBFailedTakeover = true;
          }

          // A's live gate must still exist at gatePath with the EXACT same nonce and content
          const currentGate = JSON.parse(await readFile(gatePath, 'utf8'));
          expect(currentGate.nonce).toBe(liveGateA.nonce);
          expect(currentGate.pid).toBe(process.pid);

          // Normal rotation refuses to proceed while gate A is active
          try {
            await rotateDeviceId(dir, 'attempt_while_gate_active', { lockTimeoutMs: 80 });
          } catch (err) {
            if ((err as Error).message.includes('Timed out waiting for rotate.lock')) {
              rotationRefusedWhileGateActive = true;
            }
          }

          // Normal recovery refuses to proceed while gate A is active
          const rec = await recoverDeviceRotation(dir);
          if (rec === null) {
            recoveryRefusedWhileGateActive = true;
          }
        },
      });

      expect(reclaimedA).toBe(true);
      expect(contenderBFailedTakeover).toBe(true);
      expect(rotationRefusedWhileGateActive).toBe(true);
      expect(recoveryRefusedWhileGateActive).toBe(true);
    });

    it('recovers from crash immediately after link(reclaimGatePath, staleGateClaimPath): reclaimer succeeds on restart', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-crash-gate-claim-'));
      const gatePath = path.join(dir, RECLAIM_GATE_FILENAME);
      const lockPath = path.join(dir, 'rotate.lock');

      const staleGate = {
        pid: 99999999,
        createdAt: Date.now() - 60_000,
        nonce: 'dead-gate-nonce',
      };
      await writeFile(gatePath, JSON.stringify(staleGate) + '\n');

      const staleLock = {
        pid: 99999999,
        createdAt: Date.now() - 60_000,
        nonce: 'dead-lock-nonce',
      };
      await writeFile(lockPath, JSON.stringify(staleLock) + '\n');

      // Simulate process A creating hardlink claim path and crashing immediately
      const claimPath = path.join(dir, `rotate.reclaim.lock.stale-${staleGate.nonce}`);
      await link(gatePath, claimPath);

      expect(existsSync(claimPath)).toBe(true);
      expect(existsSync(gatePath)).toBe(true);

      // On restart: contender B runs safelyReclaimStaleLock
      const reclaimed = await safelyReclaimStaleLock(dir, staleLock);
      expect(reclaimed).toBe(true);

      // Stale rotate.lock was reclaimed
      const finalLock = await readRotationLock(lockPath);
      expect(finalLock).toBeNull();

      // The claim path is cleaned up and not left wedging future operations
      expect(existsSync(claimPath)).toBe(false);
    });

    it('recovers from crash immediately after link(lockPath, stalePath): reclaimer reclaims stale rotate lock on restart', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-crash-lock-claim-'));
      const lockPath = path.join(dir, 'rotate.lock');

      const staleLock = {
        pid: 99999999,
        createdAt: Date.now() - 60_000,
        nonce: 'dead-lock-nonce',
      };
      await writeFile(lockPath, JSON.stringify(staleLock) + '\n');

      // Simulate process A creating hardlink claim path for rotate.lock and crashing before unlinking lockPath
      const claimPath = path.join(dir, `rotate.lock.stale-${staleLock.nonce}`);
      await link(lockPath, claimPath);

      expect(existsSync(claimPath)).toBe(true);
      expect(existsSync(lockPath)).toBe(true);

      // On restart: contender B runs safelyReclaimStaleLock
      const reclaimed = await safelyReclaimStaleLock(dir, staleLock);
      expect(reclaimed).toBe(true);

      // Stale rotate.lock was reclaimed
      const finalLock = await readRotationLock(lockPath);
      expect(finalLock).toBeNull();
    });

    it('orphan claim + replacement live gate must never delete the live gate', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-orphan-claim-live-gate-'));
      const gatePath = path.join(dir, RECLAIM_GATE_FILENAME);
      const lockPath = path.join(dir, 'rotate.lock');

      // 1. Seed orphan claim from an old dead gate
      const oldStaleGate = {
        pid: 99999999,
        createdAt: Date.now() - 120_000,
        nonce: 'old-dead-gate-nonce',
      };
      const orphanClaimPath = path.join(dir, `rotate.reclaim.lock.stale-${oldStaleGate.nonce}`);
      await writeFile(orphanClaimPath, JSON.stringify(oldStaleGate) + '\n');

      // 2. A replacement LIVE gate is installed at gatePath
      const liveGate = {
        pid: process.pid,
        createdAt: Date.now(),
        nonce: 'active-live-gate-nonce',
      };
      await writeFile(gatePath, JSON.stringify(liveGate) + '\n');

      // 3. Stale lock S also exists
      const staleLock = {
        pid: 99999999,
        createdAt: Date.now() - 60_000,
        nonce: 'dead-lock-nonce',
      };
      await writeFile(lockPath, JSON.stringify(staleLock) + '\n');

      // Attempting to reclaim must REFUSE to touch the live gate
      const reclaimed = await safelyReclaimStaleLock(dir, staleLock);
      expect(reclaimed).toBe(false);

      // Live gate must still exist with the exact same live nonce and PID
      const currentGate = await readRotationLock(gatePath);
      expect(currentGate).not.toBeNull();
      expect(currentGate?.nonce).toBe(liveGate.nonce);
      expect(currentGate?.pid).toBe(process.pid);
    });

    it('stale-gate takeover verifies claimant live ownership: contender B backs off while A is alive and reconciles only after A death', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-claimant-ownership-'));
      const gatePath = path.join(dir, RECLAIM_GATE_FILENAME);
      const lockPath = path.join(dir, 'rotate.lock');

      // 1. Seed stale reclaim gate S from dead process
      const staleGate = {
        pid: 99999999,
        createdAt: Date.now() - 60_000,
        nonce: 'dead-stale-gate-nonce',
      };
      await writeFile(gatePath, JSON.stringify(staleGate) + '\n');

      // 2. Also seed stale rotate.lock S from dead process
      const staleLock = {
        pid: 99999999,
        createdAt: Date.now() - 60_000,
        nonce: 'dead-stale-lock-nonce',
      };
      await writeFile(lockPath, JSON.stringify(staleLock) + '\n');

      let contenderBBackedOffWhileAAlive = false;
      let contenderBReconciledAfterADeath = false;
      let contenderBFailedToDeleteWinnerGate = false;

      // 3. Contender A runs safelyReclaimStaleLock and pauses in onAfterClaimAcquiredBeforeUnlink
      const reclaimedA = await safelyReclaimStaleLock(dir, staleLock, {
        onAfterClaimAcquiredBeforeUnlink: async ({ claimPath }) => {
          // Point 1: A has acquired claim ownership (claimPath has A's live PID)
          const claimRecord = await readClaimRecord(claimPath);
          expect(claimRecord).not.toBeNull();
          expect(claimRecord?.claimantPid).toBe(process.pid);

          // Point 2: Contender B attempts reclamation while A is still alive.
          // B MUST observe the claim already exists with live claimant A, and MUST back off!
          const reclaimedBWhileAAlive = await safelyReclaimStaleLock(dir, staleLock);
          if (!reclaimedBWhileAAlive) {
            contenderBBackedOffWhileAAlive = true;
          }

          // Verify that S was NOT unlinked by B while A was paused
          const gateDuringPause = await readRotationLock(gatePath);
          expect(gateDuringPause?.nonce).toBe(staleGate.nonce);

          // Point 3: In an isolated clone directory with dead claimant, prove orphan reconciliation:
          const isolatedDir = await mkdtemp(path.join(os.tmpdir(), '94ai-orphan-reconcile-'));
          const isoGatePath = path.join(isolatedDir, RECLAIM_GATE_FILENAME);
          const isoLockPath = path.join(isolatedDir, 'rotate.lock');
          await writeFile(isoGatePath, JSON.stringify(staleGate) + '\n');
          await writeFile(isoLockPath, JSON.stringify(staleLock) + '\n');
          // Simulate dead claimant in isolated dir
          const isoClaimPath = path.join(isolatedDir, `rotate.reclaim.gate.claim-${staleGate.nonce}`);
          await writeFile(isoClaimPath, JSON.stringify({
            claimantPid: 99999999,
            claimantNonce: 'dead-claimant-nonce',
            staleId: staleGate.nonce,
            createdAt: Date.now() - 30_000,
          }) + '\n');

          // Now B attempts reclamation on the orphaned claim: B must succeed!
          const reclaimedBOrphan = await safelyReclaimStaleLock(isolatedDir, staleLock);
          if (reclaimedBOrphan) {
            contenderBReconciledAfterADeath = true;
          }
        },
        onDuringReclaimGateHeld: async () => {
          // Point 4: A has unlinked S and installed its live replacement gate A at gatePath
          const liveGateA = JSON.parse(await readFile(gatePath, 'utf8'));
          expect(liveGateA.pid).toBe(process.pid);

          // B attempts reclamation again: B must see live gate A and never delete it
          const reclaimedBAfterGateA = await safelyReclaimStaleLock(dir, staleLock);
          expect(reclaimedBAfterGateA).toBe(false);

          // Prove live gate A was NEVER deleted or modified
          const currentGate = JSON.parse(await readFile(gatePath, 'utf8'));
          expect(currentGate.nonce).toBe(liveGateA.nonce);
          expect(currentGate.pid).toBe(process.pid);
          contenderBFailedToDeleteWinnerGate = true;
        },
      });

      expect(reclaimedA).toBe(true);
      expect(contenderBBackedOffWhileAAlive).toBe(true);
      expect(contenderBReconciledAfterADeath).toBe(true);
      expect(contenderBFailedToDeleteWinnerGate).toBe(true);
    });

    it('stale-gate takeover race barrier: contender B paused at dead orphan claim cannot delete winner live gate A', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-stale-gate-barrier-'));
      const gatePath = path.join(dir, RECLAIM_GATE_FILENAME);
      const lockPath = path.join(dir, 'rotate.lock');

      const staleGate = {
        pid: 99999999,
        createdAt: Date.now() - 60_000,
        nonce: 'stale-gate-nonce-XYZ',
      };
      await writeFile(gatePath, JSON.stringify(staleGate) + '\n');

      const staleLock = {
        pid: 99999999,
        createdAt: Date.now() - 60_000,
        nonce: 'stale-lock-nonce-XYZ',
      };
      await writeFile(lockPath, JSON.stringify(staleLock) + '\n');

      // Pre-seed an orphan claim for the stale gate
      const staleGateClaimPath = path.join(dir, `rotate.reclaim.gate.claim-${staleGate.nonce}`);
      await writeFile(staleGateClaimPath, JSON.stringify({
        claimantPid: 99999998,
        claimantNonce: 'dead-claimant-nonce-123',
        staleId: staleGate.nonce,
        createdAt: Date.now() - 30_000,
      }) + '\n');

      let releaseB: () => void;
      const waitB = new Promise<void>((resolve) => {
        releaseB = resolve;
      });
      let contenderBReachedBarrier = false;

      // Launch Contender B: reads dead orphan claim and pauses at onBeforeClaimTakeoverMutation
      const bPromise = safelyReclaimStaleLock(dir, staleLock, {
        onBeforeClaimTakeoverMutation: async ({ targetOrphan }) => {
          expect(targetOrphan?.claimantNonce).toBe('dead-claimant-nonce-123');
          contenderBReachedBarrier = true;
          await waitB;
        },
      });

      while (!contenderBReachedBarrier) {
        await new Promise((r) => setTimeout(r, 10));
      }

      // Launch Contender A: runs to completion, takes over the orphan claim and installs live gate A
      let liveGateANonce: string | undefined;
      const aResult = await safelyReclaimStaleLock(dir, staleLock, {
        onDuringReclaimGateHeld: async () => {
          const liveGate = JSON.parse(await readFile(gatePath, 'utf8'));
          liveGateANonce = liveGate.nonce;
        },
      });
      expect(aResult).toBe(true);

      // Now resume Contender B: B was paused after observing the dead orphan
      releaseB!();
      const bResult = await bPromise;

      // B must fail and must NOT replace or delete live gate A
      expect(bResult).toBe(false);
      expect(liveGateANonce).toBeDefined();

      // If rotate.lock was reclaimed by A, verify that gate or lock was never corrupted by B
      const currentLock = await readRotationLock(lockPath);
      // Lock was unlinked by A (reclaimed)
      expect(currentLock).toBeNull();
    });

    it('acquireExclusiveClaim: orphan takeover race barrier - B observing dead orphan O cannot delete or replace A live claim after A wins takeover', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-orphan-takeover-'));
      const claimPath = path.join(dir, 'target.claim');
      const staleId = 'stale-entity-001';

      // 1. Seed dead orphan claim O
      const orphanClaim = {
        claimantPid: 99999999, // dead PID
        claimantNonce: 'dead-orphan-nonce-O',
        staleId,
        createdAt: Date.now() - 60_000,
      };
      await writeFile(claimPath, JSON.stringify(orphanClaim) + '\n');
      const orphanStat = await stat(claimPath);

      // Barrier primitives to synchronize contenders A and B
      let releaseB: () => void;
      const waitB = new Promise<void>((resolve) => {
        releaseB = resolve;
      });
      let contenderBReachedBarrier = false;
      let contenderAReachedBarrier = false;

      // 2. Launch Contender B: B reads dead orphan O and pauses at onBeforeTakeoverMutation
      const contenderBPromise = acquireExclusiveClaim(claimPath, staleId, 'contender-nonce-B', {
        onBeforeTakeoverMutation: async ({ claimPath: p, targetOrphan }) => {
          expect(p).toBe(claimPath);
          expect(targetOrphan?.claimantNonce).toBe(orphanClaim.claimantNonce);
          contenderBReachedBarrier = true;
          // Contender B pauses here: it has observed dead orphan O but has NOT executed mutation
          await waitB;
        },
      });

      // Wait until B has reached the barrier (observed dead orphan O)
      while (!contenderBReachedBarrier) {
        await new Promise((r) => setTimeout(r, 10));
      }

      // 3. Contender A runs: observes dead orphan O and completes takeover
      const resultA = await acquireExclusiveClaim(claimPath, staleId, 'contender-nonce-A', {
        onBeforeTakeoverMutation: async ({ targetOrphan }) => {
          expect(targetOrphan?.claimantNonce).toBe(orphanClaim.claimantNonce);
          contenderAReachedBarrier = true;
        },
      });

      expect(resultA).toBe(true);
      expect(contenderAReachedBarrier).toBe(true);

      // Verify that A successfully installed its live claim
      const claimAfterA = await readClaimRecord(claimPath);
      expect(claimAfterA).not.toBeNull();
      expect(claimAfterA?.claimantNonce).toBe('contender-nonce-A');
      expect(claimAfterA?.claimantPid).toBe(process.pid);
      const statAfterA = await stat(claimPath);
      expect(statAfterA.ino).not.toBe(orphanStat.ino);

      // 4. Resume Contender B: B was paused after observing dead orphan O
      // Now B attempts takeover, but A has already installed its live claim.
      releaseB!();
      const resultB = await contenderBPromise;

      // 5. B must FAIL and must NOT delete or replace A's live claim!
      expect(resultB).toBe(false);

      // 6. Prove A remains the sole owner throughout:
      const claimAfterB = await readClaimRecord(claimPath);
      expect(claimAfterB).not.toBeNull();
      expect(claimAfterB?.claimantNonce).toBe('contender-nonce-A');
      expect(claimAfterB?.claimantPid).toBe(process.pid);
      const statAfterB = await stat(claimPath);
      expect(statAfterB.ino).toBe(statAfterA.ino);

      // 7. Only after A dies may B take over:
      // Simulate A death by patching claimantPid to dead PID
      await writeFile(claimPath, JSON.stringify({
        ...claimAfterA,
        claimantPid: 99999998,
      }) + '\n');

      const resultBAfterADeath = await acquireExclusiveClaim(claimPath, staleId, 'contender-nonce-B2');
      expect(resultBAfterADeath).toBe(true);
      const finalClaim = await readClaimRecord(claimPath);
      expect(finalClaim?.claimantNonce).toBe('contender-nonce-B2');
      expect(finalClaim?.claimantPid).toBe(process.pid);
    });

    it('safeCleanupDeadClaim: does not unlink claim if replaced by live claimant or different inode', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-cleanup-race-'));
      const claimPath = path.join(dir, 'test.claim');

      // 1. Initial dead claim
      const deadClaim = {
        claimantPid: 99999999,
        claimantNonce: 'dead-nonce',
        staleId: 'stale-1',
        createdAt: Date.now() - 30_000,
      };
      await writeFile(claimPath, JSON.stringify(deadClaim) + '\n');
      const deadStat = await stat(claimPath);

      // 2. Winner replaces with live claim
      const liveClaim = {
        claimantPid: process.pid,
        claimantNonce: 'live-nonce-winner',
        staleId: 'stale-1',
        createdAt: Date.now(),
      };
      const tempPath = path.join(dir, 'test.claim.temp');
      await writeFile(tempPath, JSON.stringify(liveClaim) + '\n');
      const { rename } = await import('node:fs/promises');
      await rename(tempPath, claimPath);

      // 3. Delayed cleanup trying to clean deadClaim must fail and preserve liveClaim
      const cleaned = await safeCleanupDeadClaim(claimPath, deadClaim.claimantNonce, deadStat.ino);
      expect(cleaned).toBe(false);

      const surviving = await readClaimRecord(claimPath);
      expect(surviving?.claimantNonce).toBe('live-nonce-winner');
      expect(surviving?.claimantPid).toBe(process.pid);
    });

    it('releaseExclusiveClaim: unlinks only when expected nonce matches, preserves mismatched claim', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-release-claim-'));
      const claimPath = path.join(dir, 'test.claim');

      const claim = {
        claimantPid: process.pid,
        claimantNonce: 'owner-nonce-correct',
        staleId: 'target-1',
        createdAt: Date.now(),
      };
      await writeFile(claimPath, JSON.stringify(claim) + '\n');

      // Mismatched nonce release attempt fails and file remains intact
      const releasedWrong = await releaseExclusiveClaim(claimPath, 'wrong-nonce');
      expect(releasedWrong).toBe(false);
      const remaining = await readClaimRecord(claimPath);
      expect(remaining?.claimantNonce).toBe('owner-nonce-correct');

      // Matching nonce release attempt succeeds and unlinks file
      const releasedCorrect = await releaseExclusiveClaim(claimPath, 'owner-nonce-correct');
      expect(releasedCorrect).toBe(true);
      const afterRelease = await readClaimRecord(claimPath);
      expect(afterRelease).toBeNull();
    });

    it('acquireExclusiveClaim: safely reclaims dead takeover lock after crash and completes claim takeover', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-dead-takeover-recovery-'));
      const claimPath = path.join(dir, 'target.claim');
      const staleId = 'stale-entity-002';

      // 1. Seed dead orphan claim O
      const orphanClaim = {
        claimantPid: 99999999, // dead PID
        claimantNonce: 'dead-orphan-nonce-1',
        staleId,
        createdAt: Date.now() - 60_000,
      };
      await writeFile(claimPath, JSON.stringify(orphanClaim) + '\n');

      // 2. Simulate crash by creating leftover takeover.lock directory with stale mtime
      const takeoverLockPath = `${claimPath}.takeover.lock`;
      await mkdir(takeoverLockPath);
      const staleTime = (Date.now() - 10_000) / 1000;
      const { utimes } = await import('node:fs/promises');
      await utimes(takeoverLockPath, staleTime, staleTime);
      expect(existsSync(takeoverLockPath)).toBe(true);

      // 3. Restart: Next contender attempts acquireExclusiveClaim with fast stale threshold
      const candidateNonce = 'restarting-contender-nonce';
      const acquired = await acquireExclusiveClaim(claimPath, staleId, candidateNonce, {
        takeoverLockStaleMs: 50,
      });

      // 4. Contender safely reclaims the stale takeover lock and completes claim takeover
      expect(acquired).toBe(true);

      // Verify that claim was successfully taken over by the live contender
      const finalClaim = await readClaimRecord(claimPath);
      expect(finalClaim).not.toBeNull();
      expect(finalClaim?.claimantNonce).toBe(candidateNonce);
      expect(finalClaim?.claimantPid).toBe(process.pid);

      // Verify takeover lock was cleanly released in finally
      expect(existsSync(takeoverLockPath)).toBe(false);
    });

    it('acquireExclusiveClaim: live takeover lock prevents concurrent takeover and preserves winner live claim', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-racing-takeover-reclaim-'));
      const claimPath = path.join(dir, 'target.claim');
      const staleId = 'stale-entity-003';

      // 1. Seed dead orphan claim O
      const orphanClaim = {
        claimantPid: 99999999, // dead PID
        claimantNonce: 'dead-orphan-nonce-2',
        staleId,
        createdAt: Date.now() - 60_000,
      };
      await writeFile(claimPath, JSON.stringify(orphanClaim) + '\n');

      const takeoverLockPath = `${claimPath}.takeover.lock`;
      let releaseB: () => void;
      const waitB = new Promise<void>((resolve) => {
        releaseB = resolve;
      });
      let contenderBReachedBarrier = false;

      // 2. Launch Contender B: observes dead orphan O and pauses before takeover lock
      const contenderBPromise = acquireExclusiveClaim(claimPath, staleId, 'contender-B-nonce', {
        onBeforeTakeoverMutation: async ({ claimPath: p, targetOrphan }) => {
          expect(p).toBe(claimPath);
          expect(targetOrphan?.claimantNonce).toBe(orphanClaim.claimantNonce);
          contenderBReachedBarrier = true;
          await waitB;
        },
      });

      while (!contenderBReachedBarrier) {
        await new Promise((r) => setTimeout(r, 10));
      }

      // 3. Contender A runs: acquires takeover lock, verifies mutual exclusion during lock held
      let concurrentLockAttemptFailed = false;
      const resultA = await acquireExclusiveClaim(claimPath, staleId, 'contender-A-nonce', {
        onDuringTakeoverLockHeld: async () => {
          // While A is holding the takeover lock, verify that another lock attempt fails (ELOCKED)
          expect(existsSync(takeoverLockPath)).toBe(true);
          const racingAttempt = await acquireExclusiveClaim(claimPath, staleId, 'racing-nonce');
          expect(racingAttempt).toBe(false);
          concurrentLockAttemptFailed = true;
        },
      });
      expect(resultA).toBe(true);
      expect(concurrentLockAttemptFailed).toBe(true);

      // A's live claim is installed
      const claimAfterA = await readClaimRecord(claimPath);
      expect(claimAfterA?.claimantNonce).toBe('contender-A-nonce');
      expect(claimAfterA?.claimantPid).toBe(process.pid);

      // 4. Now Contender B resumes: B attempts takeover after having observed dead orphan O earlier.
      // But A has already completed takeover (and claim is live!).
      releaseB!();
      const resultB = await contenderBPromise;

      // B must fail
      expect(resultB).toBe(false);

      // B must NOT have corrupted or removed A's live claim
      const survivingClaim = await readClaimRecord(claimPath);
      expect(survivingClaim?.claimantNonce).toBe('contender-A-nonce');
      expect(survivingClaim?.claimantPid).toBe(process.pid);
    });

    it('safeCleanupDeadTakeoverLock: does not unlink takeover lock if held by live process or different inode', async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), '94ai-takeover-cleanup-'));
      const takeoverPath = path.join(dir, 'test.takeover');

      // 1. Live takeover lock
      const liveTakeover = {
        pid: process.pid,
        nonce: 'live-takeover-nonce',
        createdAt: Date.now(),
      };
      await writeFile(takeoverPath, JSON.stringify(liveTakeover) + '\n');
      const liveStat = await stat(takeoverPath);

      // Cleanup attempt against live process must fail and preserve file
      const cleanedLive = await safeCleanupDeadTakeoverLock(takeoverPath, liveTakeover.nonce, liveStat.ino);
      expect(cleanedLive).toBe(false);
      expect(existsSync(takeoverPath)).toBe(true);

      // 2. Mismatched inode or nonce must fail
      const cleanedMismatched = await safeCleanupDeadTakeoverLock(takeoverPath, 'wrong-nonce', liveStat.ino);
      expect(cleanedMismatched).toBe(false);
      expect(existsSync(takeoverPath)).toBe(true);

      // 3. Dead takeover lock with matching inode and nonce succeeds
      const deadTakeover = {
        pid: 99999999, // dead PID
        nonce: 'dead-takeover-nonce',
        createdAt: Date.now() - 30_000,
      };
      await writeFile(takeoverPath, JSON.stringify(deadTakeover) + '\n');
      const deadStat = await stat(takeoverPath);

      const cleanedDead = await safeCleanupDeadTakeoverLock(takeoverPath, deadTakeover.nonce, deadStat.ino);
      expect(cleanedDead).toBe(true);
      expect(existsSync(takeoverPath)).toBe(false);
    });
  });
});

