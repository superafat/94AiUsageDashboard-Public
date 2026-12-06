import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { SYNC_STATE_DIR, readSyncState, writeSyncState } from './sync-state';

export const HISTORY_SYNC_INTERVAL_MS = 60 * 60 * 1_000;

export type HistorySyncError = 'history_source_unavailable' | 'history_write_failed';
export interface HistoryAttempt {
  id: string;
  attemptedAt: number;
  errorCode?: HistorySyncError;
}
export interface HistorySchedule {
  claim(now: number): Promise<{ due: boolean; attempt: HistoryAttempt }>;
  finish(attempt: HistoryAttempt, errorCode?: HistorySyncError): Promise<void>;
}

/** One durable hourly attempt per backend/user/device, including failed attempts. */
export function createHistorySchedule(
  scope: { backendId: string; userId: string; deviceId: string },
  root = path.join(SYNC_STATE_DIR, 'history-schedule'),
): HistorySchedule {
  const hash = createHash('sha256').update(JSON.stringify([scope.backendId, scope.userId, scope.deviceId])).digest('hex');
  const file = path.join(root, `${hash}.json`);
  const read = async (): Promise<HistoryAttempt | undefined> => {
    const value = await readSyncState(file);
    if (value === undefined) return undefined;
    if (!value || typeof value !== 'object'
      || !('id' in value) || typeof value.id !== 'string'
      || !('attemptedAt' in value) || typeof value.attemptedAt !== 'number' || !Number.isFinite(value.attemptedAt)
      || ('errorCode' in value && value.errorCode !== 'history_source_unavailable' && value.errorCode !== 'history_write_failed')) {
      throw new Error('invalid_history_schedule');
    }
    return value as HistoryAttempt;
  };
  const locked = async <T>(operation: () => Promise<T>): Promise<T> => {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const release = await lockfile.lock(file, { realpath: false, retries: { retries: 5, minTimeout: 10, maxTimeout: 50 } });
    try { return await operation(); } finally { await release(); }
  };
  return {
    claim: (now) => locked(async () => {
      if (!Number.isFinite(now)) throw new Error('invalid_history_time');
      const previous = await read();
      if (previous && now < previous.attemptedAt) {
        // Keep the failure state and re-anchor the cooldown without making another history request.
        const attempt = { ...previous, attemptedAt: now };
        await writeSyncState(file, attempt);
        return { due: false, attempt };
      }
      if (previous && now - previous.attemptedAt < HISTORY_SYNC_INTERVAL_MS) {
        return { due: false, attempt: previous };
      }
      // Persist before I/O: a crash or overlapping manual sync cannot cause five-minute retries.
      const attempt: HistoryAttempt = { id: randomUUID(), attemptedAt: now, errorCode: 'history_source_unavailable' };
      await writeSyncState(file, attempt);
      return { due: true, attempt };
    }),
    finish: (attempt, errorCode) => locked(async () => {
      const current = await read();
      if (current?.id !== attempt.id) return;
      await writeSyncState(file, {
        id: current.id,
        attemptedAt: current.attemptedAt,
        ...(errorCode ? { errorCode } : {}),
      });
    }),
  };
}
