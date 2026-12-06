import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { isSnapshotStale, isValidIsoCalendarDate, parseUsageSnapshot, type UsageSnapshot } from '@94ai/core';
import { composeSignal, encodeMap, restDocumentUrl, usageDocPath, type FetchLike } from '@94ai/firebase';
import { SYNC_STATE_DIR, readSyncState, writeSyncState } from './sync-state';

export type QuotaSnapshotWriteResult = 'written' | 'unchanged' | 'superseded';
type ObservedVersion = { observedAt: string; updateTime: string };

const READ_FIELDS = ['userId', 'deviceId', 'providerId', 'fetchedAt'] as const;
// Firestore maps revision conflicts to different status codes for missing, newly created and changed documents.
const REVISION_RECHECK_STATUSES = new Set([400, 404, 409, 412]);

function isVersion(value: unknown): value is ObservedVersion {
  if (!value || typeof value !== 'object' || !('observedAt' in value) || typeof value.observedAt !== 'string'
    || !('updateTime' in value) || typeof value.updateTime !== 'string') return false;
  return isValidIsoCalendarDate(value.observedAt) && isValidIsoCalendarDate(value.updateTime);
}

function maskedVersion(
  raw: unknown,
  expectedName: string,
  snapshot: UsageSnapshot,
): ObservedVersion {
  if (!raw || typeof raw !== 'object' || !('name' in raw) || raw.name !== expectedName
    || !('updateTime' in raw) || !('fields' in raw) || !raw.fields || typeof raw.fields !== 'object') {
    throw new Error('firestore_quota_response_mismatch');
  }
  const field = (key: typeof READ_FIELDS[number]): unknown => {
    const data = (raw.fields as Record<string, unknown>)[key];
    return data && typeof data === 'object' && 'stringValue' in data ? data.stringValue : undefined;
  };
  if (field('userId') !== snapshot.userId || field('deviceId') !== snapshot.deviceId || field('providerId') !== snapshot.providerId) {
    throw new Error('firestore_quota_response_mismatch');
  }
  const version = { observedAt: field('fetchedAt'), updateTime: raw.updateTime };
  if (!isVersion(version)) throw new Error('firestore_quota_response_mismatch');
  return version;
}

/** Keep a local confirmed revision and let Firestore's updateTime precondition guard every write. */
export function createQuotaSnapshotWriter(
  projectId: string,
  options: { root?: string; fetch?: FetchLike; now?: () => number } = {},
): (
  auth: { uid: string; idToken: string },
  snapshot: UsageSnapshot,
  signal?: AbortSignal,
) => Promise<QuotaSnapshotWriteResult> {
  const root = options.root ?? SYNC_STATE_DIR;
  const request = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  return async (auth, value, signal) => {
    const snapshot = parseUsageSnapshot(value);
    if (snapshot.userId !== auth.uid) throw new Error('quota_identity_mismatch');
    if (!isValidIsoCalendarDate(snapshot.fetchedAt) || isSnapshotStale(snapshot, now())) throw new Error('quota_observation_stale');

    const documentPath = usageDocPath(auth.uid, snapshot.deviceId, snapshot.providerId);
    const expectedName = `projects/${projectId}/databases/(default)/documents/${documentPath}`;
    const url = new URL(restDocumentUrl(projectId, documentPath));
    const commitUrl = new URL(`https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents:commit`);
    for (const field of READ_FIELDS) url.searchParams.append('mask.fieldPaths', field);
    const hash = createHash('sha256').update(JSON.stringify([projectId, auth.uid, snapshot.deviceId, snapshot.providerId])).digest('hex');
    const localPath = path.join(root, 'quota-watermarks', `${hash}.json`);
    const observedAt = Date.parse(snapshot.fetchedAt);
    const headers = { authorization: `Bearer ${auth.idToken}`, accept: 'application/json' };
    const { signal: effectiveSignal, cleanup } = composeSignal(signal);

    async function readCloud(): Promise<ObservedVersion | undefined> {
      const response = await request(url, { method: 'GET', headers, signal: effectiveSignal });
      if (response.status === 404) return undefined;
      if (!response.ok) throw new Error('firestore_quota_read_failed');
      return maskedVersion(await response.json(), expectedName, snapshot);
    }

    async function remember(version: ObservedVersion | undefined): Promise<void> {
      try {
        if (version) await writeSyncState(localPath, version);
        else await rm(localPath, { force: true });
      } catch {
        // The cache is optional. A missing or obsolete revision forces another safe server check.
      }
    }

    function previouslyObserved(version: ObservedVersion | undefined): 'unchanged' | 'superseded' | undefined {
      if (!version) return undefined;
      const previousAt = Date.parse(version.observedAt);
      if (previousAt > now()) throw new Error('firestore_quota_future_observation');
      if (previousAt === observedAt) return 'unchanged';
      if (previousAt > observedAt) return 'superseded';
      return undefined;
    }

    try {
      const cached = await readSyncState(localPath).catch(() => undefined);
      const confirmed = isVersion(cached) ? cached : await readCloud();
      if (isSnapshotStale(snapshot, now())) throw new Error('quota_observation_stale');
      const skip = previouslyObserved(confirmed);
      if (skip) {
        if (!isVersion(cached)) await remember(confirmed);
        return skip;
      }
      const response = await request(commitUrl, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ writes: [{
          update: { name: expectedName, fields: encodeMap(snapshot as unknown as Record<string, unknown>) },
          currentDocument: confirmed ? { updateTime: confirmed.updateTime } : { exists: false },
        }] }),
        signal: effectiveSignal,
      });
      if (response.ok) {
        const payload = await response.json() as { writeResults?: Array<{ updateTime?: unknown }> } | null;
        const committed = { observedAt: snapshot.fetchedAt, updateTime: payload?.writeResults?.[0]?.updateTime };
        if (!Array.isArray(payload?.writeResults) || payload.writeResults.length !== 1 || !isVersion(committed)) {
          throw new Error('firestore_quota_response_mismatch');
        }
        await remember(committed);
        return 'written';
      }
      if (!REVISION_RECHECK_STATUSES.has(response.status)) throw new Error('firestore_quota_write_failed');
      // A lost response or concurrent update can leave a newer document. Confirm it once and leave
      // any still-needed write for the next normal sync tick.
      const current = await readCloud();
      const recovered = previouslyObserved(current);
      await remember(current);
      if (recovered) return recovered;
      throw new Error('firestore_quota_revision_conflict');
    } finally {
      cleanup();
    }
  };
}
