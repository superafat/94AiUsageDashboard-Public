import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import lockfile from 'proper-lockfile';
import { type UsageHistorySnapshot } from '@94ai/core';
import { SYNC_STATE_DIR, readSyncState, writeSyncState } from './sync-state';

/** Serialize launchd and manual sync before either opens Firebase or touches local sync state. */
export async function withCompanionSyncLock<T>(
  operation: () => Promise<T>,
  root = SYNC_STATE_DIR,
): Promise<T> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  let release: () => Promise<void>;
  try {
    release = await lockfile.lock(path.join(root, 'companion-sync'), {
      realpath: false,
      stale: 30 * 60 * 1_000,
      retries: 0,
      onCompromised: () => { throw new Error('companion_sync_lock_lost'); },
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOCKED') throw new Error('companion_sync_busy');
    throw new Error('companion_sync_lock_unavailable');
  }
  try { return await operation(); } finally { await release(); }
}

const MIN_QUOTA_BACKOFF_MS = 15 * 60 * 1_000;
const MAX_QUOTA_BACKOFF_MS = 60 * 60 * 1_000;
type FetchTransport = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function retryDelay(value: string | null, now: number): number {
  if (!value) return MIN_QUOTA_BACKOFF_MS;
  const ms = /^\d+$/.test(value) ? Number(value) * 1_000 : Date.parse(value) - now;
  if (Number.isNaN(ms)) return MIN_QUOTA_BACKOFF_MS;
  return Math.max(MIN_QUOTA_BACKOFF_MS, Math.min(ms, MAX_QUOTA_BACKOFF_MS));
}

/** Only a quota response from the configured Firestore API opens the circuit. */
export function createFirestoreQuotaTransport(
  projectId: string,
  options: { root?: string; now?: () => number; fetch?: FetchTransport } = {},
): FetchTransport {
  const root = options.root ?? SYNC_STATE_DIR;
  const now = options.now ?? Date.now;
  const request = options.fetch ?? fetch;
  const projectPath = `/v1/projects/${encodeURIComponent(projectId)}/databases/`;
  const scope = createHash('sha256').update(projectId).digest('hex');
  const file = path.join(root, 'firestore-quota', `${scope}.json`);
  let currentState: Promise<{ startedAt: number; retryAt: number } | undefined> | undefined;
  const load = async () => {
    const state = await readSyncState(file);
    if (state === undefined) return undefined;
    if (!state || typeof state !== 'object'
      || !('startedAt' in state) || typeof state.startedAt !== 'number' || !Number.isFinite(state.startedAt)
      || !('retryAt' in state) || typeof state.retryAt !== 'number' || !Number.isFinite(state.retryAt)
      || state.retryAt <= state.startedAt || state.retryAt - state.startedAt > MAX_QUOTA_BACKOFF_MS) {
      throw new Error('invalid_firestore_quota_state');
    }
    return { startedAt: state.startedAt, retryAt: state.retryAt };
  };

  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== 'https://firestore.googleapis.com' || !url.pathname.startsWith(projectPath)) {
      return request(input, init);
    }
    const timestamp = now();
    const active = await (currentState ??= load());
    if (active && timestamp < active.startedAt) {
      // Re-anchor after a wall-clock correction without sending a premature request.
      const reset = { startedAt: timestamp, retryAt: timestamp + (active.retryAt - active.startedAt) };
      currentState = Promise.resolve(reset);
      await writeSyncState(file, reset);
      throw new Error('firestore_quota_backoff');
    }
    if (active && timestamp < active.retryAt) throw new Error('firestore_quota_backoff');
    const response = await request(input, init);
    if (response.status === 429) {
      const startedAt = now();
      const next = { startedAt, retryAt: startedAt + retryDelay(response.headers.get('Retry-After'), startedAt) };
      currentState = Promise.resolve(next);
      await writeSyncState(file, next);
    }
    return response;
  };
}

export function isHistoryUnchanged(previous: UsageHistorySnapshot | undefined, next: UsageHistorySnapshot): boolean {
  return previous !== undefined && isDeepStrictEqual(previous, { ...next, syncedAt: previous.syncedAt });
}
