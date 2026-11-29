import { randomUUID } from 'node:crypto';
import { link, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import lockfile from 'proper-lockfile';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface DeviceRotationRecord {
  fromDeviceId: string;
  toDeviceId: string;
  rotatedAt: string;
  reason?: string;
}

export interface DeviceLineageStore {
  version: 1;
  rotations: DeviceRotationRecord[];
}

export interface DeviceLineageResult {
  verified: boolean;
  replacedDeviceId?: string;
  predecessorDeviceIds?: string[];
  unverifiedPredecessors?: string[];
}

export interface RotateDeviceIdHooks {
  onAfterPrepare?: (record: DeviceRotationRecord) => Promise<void> | void;
  onAfterTempDeviceWrite?: (tempPath: string) => Promise<void> | void;
  onAfterDeviceRename?: () => Promise<void> | void;
  onBeforeLineageCommit?: () => Promise<void> | void;
  onAfterLineageCommit?: () => Promise<void> | void;
  lockTimeoutMs?: number;
  onDuringReclaimGateHeld?: (() => Promise<void> | void) | undefined;
  onAfterClaimAcquiredBeforeUnlink?: ((info: { claimPath: string; staleGateId: string }) => Promise<void> | void) | undefined;
  onBeforeClaimTakeoverMutation?: ((info: {
    claimPath: string;
    targetOrphan: ReclaimClaimRecord | null;
    candidateNonce: string;
  }) => Promise<void> | void) | undefined;
  onBeforeTakeoverLockReclaim?: ((info: {
    takeoverLockPath: string;
    existingTakeover: RotationLockMetadata | null;
    candidateNonce: string;
  }) => Promise<void> | void) | undefined;
}

export function defaultDeviceIdPath(): string {
  return path.join(os.homedir(), '.config', '94ai-usage-dashboard', 'device-id');
}

export interface RotationLockMetadata {
  pid: number;
  createdAt: number;
  nonce: string;
}

export const ROTATION_LOCK_TTL_MS = 10_000;
export const RECLAIM_GATE_FILENAME = 'rotate.reclaim.lock';

export interface SafelyReclaimStaleLockHooks {
  onDuringReclaimGateHeld?: (() => Promise<void> | void) | undefined;
  onAfterClaimAcquiredBeforeUnlink?: ((info: { claimPath: string; staleGateId: string }) => Promise<void> | void) | undefined;
  onBeforeClaimTakeoverMutation?: ((info: {
    claimPath: string;
    targetOrphan: ReclaimClaimRecord | null;
    candidateNonce: string;
  }) => Promise<void> | void) | undefined;
  onBeforeTakeoverLockReclaim?: ((info: {
    takeoverLockPath: string;
    existingTakeover: RotationLockMetadata | null;
    candidateNonce: string;
  }) => Promise<void> | void) | undefined;
}

export function isProcessAlive(pid: number): boolean {
  if (pid <= 0 || !Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    return true;
  }
}

export async function readRotationLock(lockPath: string): Promise<RotationLockMetadata | null> {
  try {
    const raw = await readFile(lockPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      parsed
      && typeof parsed.pid === 'number'
      && typeof parsed.createdAt === 'number'
      && typeof parsed.nonce === 'string'
    ) {
      return parsed;
    }
  } catch {
    // corrupt or missing
  }
  return null;
}

export async function releaseRotationLock(configDir: string, expectedNonce: string): Promise<boolean> {
  const lockPath = path.join(configDir, 'rotate.lock');
  try {
    const current = await readRotationLock(lockPath);
    if (current && current.nonce === expectedNonce) {
      await unlink(lockPath);
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export async function releaseReclaimGate(configDir: string, expectedNonce: string): Promise<boolean> {
  const reclaimGatePath = path.join(configDir, RECLAIM_GATE_FILENAME);
  try {
    const current = await readRotationLock(reclaimGatePath);
    if (current && current.nonce === expectedNonce) {
      await unlink(reclaimGatePath);
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export interface ReclaimClaimRecord {
  claimantPid: number;
  claimantNonce: string;
  staleId: string;
  createdAt: number;
}

export async function readClaimRecord(claimPath: string): Promise<ReclaimClaimRecord | null> {
  try {
    const raw = await readFile(claimPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      parsed
      && typeof parsed.claimantPid === 'number'
      && typeof parsed.claimantNonce === 'string'
      && typeof parsed.staleId === 'string'
      && typeof parsed.createdAt === 'number'
    ) {
      return parsed;
    }
  } catch {
    // corrupt or missing
  }
  return null;
}

export interface AcquireExclusiveClaimHooks {
  onBeforeTakeoverMutation?: ((info: {
    claimPath: string;
    targetOrphan: ReclaimClaimRecord | null;
    candidateNonce: string;
  }) => Promise<void> | void) | undefined;
  onBeforeTakeoverLockReclaim?: ((info: {
    takeoverLockPath: string;
    existingTakeover: RotationLockMetadata | null;
    candidateNonce: string;
  }) => Promise<void> | void) | undefined;
  onDuringTakeoverLockHeld?: ((info: {
    takeoverLockPath: string;
    candidateNonce: string;
  }) => Promise<void> | void) | undefined;
  takeoverLockStaleMs?: number | undefined;
}

export async function releaseExclusiveClaim(claimPath: string, expectedNonce: string): Promise<boolean> {
  try {
    const cur = await readClaimRecord(claimPath);
    if (cur && cur.claimantNonce === expectedNonce) {
      await unlink(claimPath);
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export async function safeCleanupDeadClaim(
  filePath: string,
  expectedNonce: string,
  expectedInode: number,
): Promise<boolean> {
  try {
    const st = await stat(filePath);
    if (st.ino !== expectedInode) return false;
    const claim = await readClaimRecord(filePath);
    if (!claim || claim.claimantNonce !== expectedNonce || isProcessAlive(claim.claimantPid)) {
      return false;
    }
    await unlink(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function safeCleanupDeadTakeoverLock(
  filePath: string,
  expectedNonce: string,
  expectedInode: number,
): Promise<boolean> {
  try {
    const st = await stat(filePath);
    if (st.ino !== expectedInode) return false;
    const meta = await readRotationLock(filePath);
    if (meta) {
      if (meta.nonce !== expectedNonce || isProcessAlive(meta.pid)) {
        return false;
      }
    } else {
      if (!expectedNonce.startsWith('corrupt')) {
        return false;
      }
    }
    await unlink(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function acquireExclusiveClaim(
  claimPath: string,
  staleId: string,
  claimantNonce: string,
  hooks?: AcquireExclusiveClaimHooks,
): Promise<boolean> {
  const claimPayload: ReclaimClaimRecord = {
    claimantPid: process.pid,
    claimantNonce,
    staleId,
    createdAt: Date.now(),
  };
  const payloadStr = JSON.stringify(claimPayload) + '\n';

  // 1. Initial attempt: atomic create via 'wx' flag
  try {
    await writeFile(claimPath, payloadStr, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      return false;
    }
  }

  // 2. Claim file exists: inspect current claim and inode
  let existingStat;
  let existingClaim: ReclaimClaimRecord | null = null;
  try {
    existingStat = await stat(claimPath);
    existingClaim = await readClaimRecord(claimPath);
  } catch {
    // Disappeared or cannot be stat'd
    return false;
  }

  if (existingClaim && isProcessAlive(existingClaim.claimantPid)) {
    // Live claimant owns the reclaim: MUST back off!
    return false;
  }

  // 3. Stale or dead orphan claim detected.
  // CRITICAL: NEVER do read-dead -> unlink -> recreate on a shared pathname!
  // Instead, execute atomic ownership takeover using a mature lock primitive (proper-lockfile)
  // and atomic POSIX rename:
  const orphanToken = existingClaim?.claimantNonce
    ?? `ino-${existingStat.ino}-${Math.round(existingStat.birthtimeMs || existingStat.mtimeMs)}`;
  const orphanInode = existingStat.ino;
  const takeoverLockPath = `${claimPath}.takeover.lock`;
  const staleMs = hooks?.takeoverLockStaleMs ?? 10_000;

  // Hook: called after observing the dead orphan, right before any takeover lock or mutation occurs.
  // Allows deterministic barrier testing of racing contenders where both have observed the orphan.
  if (hooks?.onBeforeTakeoverMutation) {
    await hooks.onBeforeTakeoverMutation({
      claimPath,
      targetOrphan: existingClaim,
      candidateNonce: claimantNonce,
    });
  }

  let releaseTakeoverLock: (() => Promise<void>) | null = null;
  try {
    releaseTakeoverLock = await lockfile.lock(claimPath, {
      stale: staleMs,
      retries: 0,
      realpath: false,
      lockfilePath: takeoverLockPath,
    });
  } catch {
    // Takeover lock is held by another contender or failed to acquire. Must back off!
    return false;
  }

  try {
    // Under exclusive takeover lock, RE-VERIFY that claimPath STILL points to
    // the exact same dead orphan (verify inode, token, and dead PID).
    // If another contender already replaced it or a live claimant exists, ABORT!
    let curStat;
    let curClaim: ReclaimClaimRecord | null = null;
    try {
      curStat = await stat(claimPath);
      curClaim = await readClaimRecord(claimPath);
    } catch {
      return false;
    }

    if (curStat.ino !== orphanInode) {
      // Inode changed: claimPath was replaced by another contender. Abort!
      return false;
    }

    if (curClaim) {
      if (isProcessAlive(curClaim.claimantPid)) {
        // A live claimant now owns claimPath. Abort without touching!
        return false;
      }
      if (curClaim.claimantNonce !== (existingClaim?.claimantNonce ?? orphanToken)) {
        // Token changed. Abort!
        return false;
      }
    }

    if (hooks?.onDuringTakeoverLockHeld) {
      await hooks.onDuringTakeoverLockHeld({
        takeoverLockPath,
        candidateNonce: claimantNonce,
      });
    }

    // Perform atomic takeover using unique per-attempt file and atomic rename:
    const attemptPath = `${claimPath}.attempt-${claimantNonce}`;
    await writeFile(attemptPath, payloadStr, { flag: 'wx', mode: 0o600 });

    try {
      // Atomic POSIX rename replaces claimPath in a single step with zero unlink gap!
      await rename(attemptPath, claimPath);
      return true;
    } catch {
      await unlink(attemptPath).catch(() => {});
      return false;
    }
  } finally {
    if (releaseTakeoverLock) {
      try {
        await releaseTakeoverLock();
      } catch {
        // ignore
      }
    }
  }
}

export async function isOrphanHardlinkClaim(
  sourcePath: string,
  claimPath: string,
  expectedStaleId: string,
): Promise<boolean> {
  void sourcePath;
  void expectedStaleId;
  const claimRecord = await readClaimRecord(claimPath);
  if (claimRecord) {
    return !isProcessAlive(claimRecord.claimantPid);
  }
  const lockMeta = await readRotationLock(claimPath);
  if (lockMeta) {
    return !isProcessAlive(lockMeta.pid);
  }
  return true;
}

export async function safelyReclaimStaleLock(
  configDir: string,
  staleMetadata?: RotationLockMetadata | null,
  hooks?: SafelyReclaimStaleLockHooks,
): Promise<boolean> {
  const lockPath = path.join(configDir, 'rotate.lock');
  const reclaimGatePath = path.join(configDir, RECLAIM_GATE_FILENAME);
  const gateNonce = randomUUID();
  const gatePayload: RotationLockMetadata = {
    pid: process.pid,
    createdAt: Date.now(),
    nonce: gateNonce,
  };

  // Step 1: Acquire reclaim gate atomically
  let gateAcquired = false;
  try {
    await writeFile(reclaimGatePath, JSON.stringify(gatePayload) + '\n', { flag: 'wx', mode: 0o600 });
    gateAcquired = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      return false;
    }

    // Gate exists: check if holder is still alive
    const existingGate = await readRotationLock(reclaimGatePath);
    if (!existingGate || !isProcessAlive(existingGate.pid)) {
      // Stale or crashed reclaim gate: acquire exclusive claim with our PID + nonce
      let staleGateId: string;
      if (existingGate?.nonce) {
        staleGateId = existingGate.nonce;
      } else {
        try {
          const st = await stat(reclaimGatePath);
          staleGateId = `corrupt-${st.ino}-${Math.round(st.birthtimeMs || st.mtimeMs)}`;
        } catch {
          staleGateId = `corrupt-${randomUUID().slice(0, 8)}`;
        }
      }
      const staleGateClaimPath = path.join(configDir, `rotate.reclaim.gate.claim-${staleGateId}`);
      const claimAcquired = await acquireExclusiveClaim(
        staleGateClaimPath,
        staleGateId,
        gateNonce,
        hooks ? {
          onBeforeTakeoverMutation: hooks.onBeforeClaimTakeoverMutation,
          onBeforeTakeoverLockReclaim: hooks.onBeforeTakeoverLockReclaim,
        } : undefined,
      );
      if (!claimAcquired) {
        return false;
      }

      try {
        if (hooks?.onAfterClaimAcquiredBeforeUnlink) {
          await hooks.onAfterClaimAcquiredBeforeUnlink({ claimPath: staleGateClaimPath, staleGateId });
        }

        // Only the winning claimant may replace reclaimGatePath
        // Defense-in-depth: re-verify target gate before atomic replacement
        const cur = await readRotationLock(reclaimGatePath);
        if (cur && isProcessAlive(cur.pid)) {
          // Target gate was replaced by a live gate: abort without touching!
          return false;
        }
        if (cur && cur.nonce !== staleGateId) {
          return false;
        }

        // Atomically replace reclaimGatePath using a unique temp gate file and POSIX rename
        const tempGatePath = path.join(configDir, `rotate.reclaim.gate.temp-${gateNonce}`);
        await writeFile(tempGatePath, JSON.stringify(gatePayload) + '\n', { flag: 'wx', mode: 0o600 });
        try {
          await rename(tempGatePath, reclaimGatePath);
          gateAcquired = true;
        } catch {
          await unlink(tempGatePath).catch(() => {});
          return false;
        }
      } finally {
        // Clean up claim path after takeover attempt completes - verify our nonce
        await releaseExclusiveClaim(staleGateClaimPath, gateNonce);
      }
    } else {
      // Reclaim gate is held by a live process: refuse to proceed
      return false;
    }
  }

  if (!gateAcquired) {
    return false;
  }

  // Clean up any lingering dead claim or takeover files in configDir with token/inode verification
  try {
    const entries = await readdir(configDir);
    for (const entry of entries) {
      if (
        entry.startsWith('rotate.reclaim.gate.claim-')
        || entry.startsWith('rotate.lock.claim-')
        || entry.startsWith('rotate.reclaim.lock.stale-')
      ) {
        const entryPath = path.join(configDir, entry);
        let st;
        try {
          st = await stat(entryPath);
        } catch {
          continue;
        }
        const claim = await readClaimRecord(entryPath);
        if (claim && !isProcessAlive(claim.claimantPid)) {
          await safeCleanupDeadClaim(entryPath, claim.claimantNonce, st.ino);
        } else if (!claim) {
          const lock = await readRotationLock(entryPath);
          if (lock && !isProcessAlive(lock.pid)) {
            // Re-verify before unlinking rotation lock metadata file
            const cur = await readRotationLock(entryPath);
            if (cur && cur.nonce === lock.nonce && !isProcessAlive(cur.pid)) {
              await unlink(entryPath).catch(() => {});
            }
          }
        }
      } else if (entry.includes('.takeover-') || entry.includes('.attempt-')) {
        // Clean up abandoned attempt or takeover files from dead processes older than 30s
        const entryPath = path.join(configDir, entry);
        try {
          const st = await stat(entryPath);
          if (Date.now() - st.mtimeMs > 30_000) {
            const lock = await readRotationLock(entryPath);
            if (lock && !isProcessAlive(lock.pid)) {
              await unlink(entryPath).catch(() => {});
            }
          }
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }

  // Step 2: Under exclusive reclaim gate, verify rotate.lock is truly stale and quarantine via link CAS
  try {
    let lockExists = false;
    try {
      await stat(lockPath);
      lockExists = true;
    } catch {
      lockExists = false;
    }
    if (!lockExists) {
      return false;
    }

    const current = await readRotationLock(lockPath);
    // If current lock is held by a live process, NEVER reclaim or steal it!
    if (current && isProcessAlive(current.pid)) {
      return false;
    }

    // If staleMetadata was provided, ensure nonce and pid match what was detected
    if (staleMetadata && (!current || current.nonce !== staleMetadata.nonce || current.pid !== staleMetadata.pid)) {
      return false;
    }

    // Atomic CAS: create a unique claim file for this specific stale lock
    let staleLockId: string;
    if (current?.nonce) {
      staleLockId = current.nonce;
    } else if (staleMetadata?.nonce) {
      staleLockId = staleMetadata.nonce;
    } else {
      const st = await stat(lockPath);
      staleLockId = `corrupt-${st.ino}-${Math.round(st.birthtimeMs || st.mtimeMs)}`;
    }
    const staleLockClaimPath = path.join(configDir, `rotate.lock.claim-${staleLockId}`);
    const lockClaimAcquired = await acquireExclusiveClaim(
      staleLockClaimPath,
      staleLockId,
      gateNonce,
      hooks?.onBeforeClaimTakeoverMutation
        ? { onBeforeTakeoverMutation: hooks.onBeforeClaimTakeoverMutation }
        : undefined,
    );
    if (!lockClaimAcquired) {
      return false;
    }

    try {
      const stalePath = path.join(configDir, `rotate.lock.stale-${staleLockId}`);
      try {
        await link(lockPath, stalePath);
      } catch {
        // ignore if already linked from prior crash
      }

      // Defense-in-depth: re-verify nonce before unlink
      try {
        const cur = await readRotationLock(lockPath);
        if (cur && isProcessAlive(cur.pid)) {
          return false;
        }
        if (!cur || cur.nonce === staleLockId) {
          await unlink(lockPath);
        } else {
          return false;
        }
      } catch {
        // ignore
      }

      if (hooks?.onDuringReclaimGateHeld) {
        await hooks.onDuringReclaimGateHeld();
      }

      return true;
    } finally {
      await releaseExclusiveClaim(staleLockClaimPath, gateNonce);
    }
  } catch {
    return false;
  } finally {
    await releaseReclaimGate(configDir, gateNonce);
  }
}

export async function recoverDeviceRotation(
  configDir = path.join(os.homedir(), '.config', '94ai-usage-dashboard'),
  currentLockNonce?: string,
): Promise<{ oldDeviceId: string; newDeviceId: string } | null> {
  // If an active rotation is in progress by another process/context, do NOT race around it
  const lockPath = path.join(configDir, 'rotate.lock');
  const existingLock = await readRotationLock(lockPath);
  if (
    existingLock
    && existingLock.nonce !== currentLockNonce
    && isProcessAlive(existingLock.pid)
  ) {
    return null;
  }

  // If stale-lock reclamation is actively in progress, do NOT observe "no lock" and race around it
  const reclaimGatePath = path.join(configDir, RECLAIM_GATE_FILENAME);
  const existingReclaim = await readRotationLock(reclaimGatePath);
  if (
    existingReclaim
    && existingReclaim.nonce !== currentLockNonce
    && isProcessAlive(existingReclaim.pid)
  ) {
    return null;
  }

  const preparePath = path.join(configDir, 'device-lineage.prepare.json');
  let prepareRecord: DeviceRotationRecord;
  try {
    const raw = await readFile(preparePath, 'utf8');
    prepareRecord = JSON.parse(raw);
    if (!prepareRecord || !UUID_RE.test(prepareRecord.fromDeviceId) || !UUID_RE.test(prepareRecord.toDeviceId)) {
      return null;
    }
  } catch {
    return null;
  }

  const deviceIdPath = path.join(configDir, 'device-id');
  const lineagePath = path.join(configDir, 'device-lineage.json');

  let currentId: string | null = null;
  try {
    currentId = (await readFile(deviceIdPath, 'utf8')).trim();
  } catch {
    // device-id file missing
  }

  // If currentId is unrelated C (not missing, not fromDeviceId, not toDeviceId):
  // DO NOT overwrite! Quarantine stale prepare and return null
  if (currentId !== null && currentId !== prepareRecord.fromDeviceId && currentId !== prepareRecord.toDeviceId) {
    const conflictTimestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const conflictPath = path.join(configDir, `device-lineage.prepare.conflict-${conflictTimestamp}.json`);
    try {
      await rename(preparePath, conflictPath);
    } catch {
      // ignore
    }
    return null;
  }

  // If device-id is not yet switched to toDeviceId, switch it atomically now
  if (currentId !== prepareRecord.toDeviceId) {
    const tempDevicePath = path.join(configDir, `device-id.tmp-${randomUUID()}`);
    await writeFile(tempDevicePath, `${prepareRecord.toDeviceId}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(tempDevicePath, deviceIdPath);
  }

  // Ensure lineage is committed
  let store: DeviceLineageStore = { version: 1, rotations: [] };
  try {
    const raw = await readFile(lineagePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.version === 1 && Array.isArray(parsed.rotations)) {
      store = parsed;
    }
  } catch {
    // fresh store
  }

  const alreadyRecorded = store.rotations.some(
    (r) => r.fromDeviceId === prepareRecord.fromDeviceId && r.toDeviceId === prepareRecord.toDeviceId,
  );
  if (!alreadyRecorded) {
    store.rotations.push(prepareRecord);
    const tempLineagePath = path.join(configDir, `device-lineage.tmp-${randomUUID()}`);
    await writeFile(tempLineagePath, JSON.stringify(store, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    await rename(tempLineagePath, lineagePath);
  }

  // Delete prepare file
  try {
    await unlink(preparePath);
  } catch {
    // ignore
  }

  return { oldDeviceId: prepareRecord.fromDeviceId, newDeviceId: prepareRecord.toDeviceId };
}

export async function rotateDeviceId(
  configDir = path.join(os.homedir(), '.config', '94ai-usage-dashboard'),
  reason = 'user_requested',
  hooks?: RotateDeviceIdHooks,
): Promise<{ oldDeviceId: string; newDeviceId: string }> {
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(configDir, 'rotate.lock');
  const reclaimGatePath = path.join(configDir, RECLAIM_GATE_FILENAME);
  const nonce = randomUUID();

  // Acquire local concurrency lock with stale lock detection and recovery
  const start = Date.now();
  let lockAcquired = false;
  const lockTimeoutMs = hooks?.lockTimeoutMs ?? 5000;

  while (!lockAcquired) {
    // If stale reclamation is actively underway by another live process, refuse to proceed and wait
    const reclaimGate = await readRotationLock(reclaimGatePath);
    if (reclaimGate && isProcessAlive(reclaimGate.pid)) {
      if (Date.now() - start > lockTimeoutMs) {
        throw new Error('Timed out waiting for rotate.lock');
      }
      await new Promise((r) => setTimeout(r, 25));
      continue;
    }

    const lockPayload: RotationLockMetadata = {
      pid: process.pid,
      createdAt: Date.now(),
      nonce,
    };
    try {
      await writeFile(lockPath, JSON.stringify(lockPayload) + '\n', { flag: 'wx', mode: 0o600 });
      lockAcquired = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;

      // Lock file already exists: check if reclaim gate is held first
      const gateCheck = await readRotationLock(reclaimGatePath);
      if (gateCheck && isProcessAlive(gateCheck.pid)) {
        if (Date.now() - start > lockTimeoutMs) {
          throw new Error('Timed out waiting for rotate.lock');
        }
        await new Promise((r) => setTimeout(r, 25));
        continue;
      }

      // Determine whether owner is still alive or lock is stale
      const existing = await readRotationLock(lockPath);
      const isStale = !existing || !isProcessAlive(existing.pid);

      if (isStale) {
        await safelyReclaimStaleLock(
          configDir,
          existing,
          hooks ? {
            onDuringReclaimGateHeld: hooks.onDuringReclaimGateHeld,
            onAfterClaimAcquiredBeforeUnlink: hooks.onAfterClaimAcquiredBeforeUnlink,
            onBeforeClaimTakeoverMutation: hooks.onBeforeClaimTakeoverMutation,
            onBeforeTakeoverLockReclaim: hooks.onBeforeTakeoverLockReclaim,
          } : undefined,
        );
        continue;
      }

      // Active lock owned by a live process: do NOT steal, wait and retry
      if (Date.now() - start > lockTimeoutMs) {
        throw new Error('Timed out waiting for rotate.lock');
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  try {
    const deviceIdPath = path.join(configDir, 'device-id');

    // Step 0: Recover any incomplete prepared rotation first
    const recovered = await recoverDeviceRotation(configDir, nonce);
    if (recovered) {
      return recovered;
    }

    const oldDeviceId = await getOrCreateDeviceId(deviceIdPath);
    const newDeviceId = randomUUID();

    const preparePath = path.join(configDir, 'device-lineage.prepare.json');
    const lineagePath = path.join(configDir, 'device-lineage.json');

    const rotationRecord: DeviceRotationRecord = {
      fromDeviceId: oldDeviceId,
      toDeviceId: newDeviceId,
      rotatedAt: new Date().toISOString(),
      reason,
    };

    // Step 1: Durable prepare
    const tempPreparePath = path.join(configDir, `device-lineage.prepare.tmp-${randomUUID()}`);
    await writeFile(tempPreparePath, JSON.stringify(rotationRecord, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    await rename(tempPreparePath, preparePath);

    if (hooks?.onAfterPrepare) {
      await hooks.onAfterPrepare(rotationRecord);
    }

    // Step 2: Switch current device-id (atomic write + rename)
    const tempDevicePath = path.join(configDir, `device-id.tmp-${randomUUID()}`);
    await writeFile(tempDevicePath, `${newDeviceId}\n`, { encoding: 'utf8', mode: 0o600 });

    if (hooks?.onAfterTempDeviceWrite) {
      await hooks.onAfterTempDeviceWrite(tempDevicePath);
    }

    await rename(tempDevicePath, deviceIdPath);

    if (hooks?.onAfterDeviceRename) {
      await hooks.onAfterDeviceRename();
    }

    // Step 3: Durable commit: write device-lineage.json and delete prepare file
    if (hooks?.onBeforeLineageCommit) {
      await hooks.onBeforeLineageCommit();
    }

    let store: DeviceLineageStore = { version: 1, rotations: [] };
    try {
      const raw = await readFile(lineagePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && parsed.version === 1 && Array.isArray(parsed.rotations)) {
        store = parsed;
      }
    } catch {
      // start fresh store
    }

    const alreadyRecorded = store.rotations.some(
      (r) => r.fromDeviceId === rotationRecord.fromDeviceId && r.toDeviceId === rotationRecord.toDeviceId,
    );
    if (!alreadyRecorded) {
      store.rotations.push(rotationRecord);
    }

    const tempLineagePath = path.join(configDir, `device-lineage.tmp-${randomUUID()}`);
    await writeFile(tempLineagePath, JSON.stringify(store, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    await rename(tempLineagePath, lineagePath);

    if (hooks?.onAfterLineageCommit) {
      await hooks.onAfterLineageCommit();
    }

    try {
      await unlink(preparePath);
    } catch {
      // ignore
    }

    return { oldDeviceId, newDeviceId };
  } finally {
    await releaseRotationLock(configDir, nonce);
  }
}

export async function getDeviceLineage(
  configDir = path.join(os.homedir(), '.config', '94ai-usage-dashboard'),
): Promise<DeviceLineageResult> {
  try {
    await recoverDeviceRotation(configDir);
    const deviceIdPath = path.join(configDir, 'device-id');
    let currentDeviceId: string | undefined;
    try {
      const raw = (await readFile(deviceIdPath, 'utf8')).trim();
      if (UUID_RE.test(raw)) {
        currentDeviceId = raw;
      }
    } catch {
      // no device id
    }

    if (!currentDeviceId) {
      return { verified: false };
    }

    // Read device-lineage.json
    const lineagePath = path.join(configDir, 'device-lineage.json');
    let store: DeviceLineageStore | undefined;
    try {
      const raw = await readFile(lineagePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && parsed.version === 1 && Array.isArray(parsed.rotations)) {
        store = parsed;
      }
    } catch {
      // no verified lineage store
    }

    // Reconstruct verified chain ending at currentDeviceId
    const verifiedPredecessors: string[] = [];
    if (store) {
      let target = currentDeviceId;
      const maxHops = 50;
      let hops = 0;
      while (hops++ < maxHops) {
        const record = store.rotations.find((r) => r.toDeviceId === target && UUID_RE.test(r.fromDeviceId));
        if (!record || verifiedPredecessors.includes(record.fromDeviceId)) {
          break;
        }
        verifiedPredecessors.unshift(record.fromDeviceId);
        target = record.fromDeviceId;
      }
    }

    // Scan for unverified / legacy device-id.pre-* files
    const unverifiedPredecessors: string[] = [];
    try {
      const entries = await readdir(configDir);
      const preFiles = entries.filter((e) => e.startsWith('device-id.pre-')).sort();
      for (const file of preFiles) {
        try {
          const id = (await readFile(path.join(configDir, file), 'utf8')).trim();
          if (UUID_RE.test(id) && !verifiedPredecessors.includes(id) && id !== currentDeviceId && !unverifiedPredecessors.includes(id)) {
            unverifiedPredecessors.push(id);
          }
        } catch {
          // ignore unreadable
        }
      }
    } catch {
      // ignore
    }

    if (verifiedPredecessors.length > 0) {
      const replacedDeviceId = verifiedPredecessors[verifiedPredecessors.length - 1];
      return {
        verified: true,
        ...(replacedDeviceId ? { replacedDeviceId } : {}),
        predecessorDeviceIds: verifiedPredecessors,
        ...(unverifiedPredecessors.length ? { unverifiedPredecessors } : {}),
      };
    }

    return {
      verified: false,
      ...(unverifiedPredecessors.length ? { unverifiedPredecessors } : {}),
    };
  } catch {
    return { verified: false };
  }
}

export async function getOrCreateDeviceId(filePath = defaultDeviceIdPath()): Promise<string> {
  const configDir = path.dirname(filePath);
  await recoverDeviceRotation(configDir);

  try {
    const existing = (await readFile(filePath, 'utf8')).trim();
    if (!UUID_RE.test(existing)) throw new Error('stored device id is invalid');
    return existing;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw error;
  }

  const id = randomUUID();
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  try {
    await writeFile(filePath, `${id}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return id;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const existing = (await readFile(filePath, 'utf8')).trim();
    if (!UUID_RE.test(existing)) throw new Error('stored device id is invalid');
    return existing;
  }
}
