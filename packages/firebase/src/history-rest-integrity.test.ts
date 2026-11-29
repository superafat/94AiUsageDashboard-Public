import { describe, expect, it } from 'vitest';
import { type UsageHistorySnapshot } from '@94ai/core';
import { encodeMap, readUsageHistoryRest } from './rest';
import { splitHistoryForStorage, HISTORY_MAX_CHUNKS } from './history-storage';

// Synthetic serialized REST responses only: these tests do not prove Firestore authorization.
const history: UsageHistorySnapshot = {
  schemaVersion: 1, userId: 'alice', deviceId: 'mac-a', providerId: 'codex',
  syncedAt: '2026-10-07T00:00:00.000Z', currency: 'USD', periods: {},
  daily: [{ date: '2026-10-06', tokens: 10, finalized: true }],
};
const name = 'projects/demo/databases/(default)/documents/users/alice/devices/mac-a/history/codex';
const stored = splitHistoryForStorage(history);
const summary = { name, fields: encodeMap(stored.summary as unknown as Record<string, unknown>) };
const chunk = { name: `${name}/historyChunks/0`, fields: encodeMap(stored.chunks[0] as unknown as Record<string, unknown>) };

function read(summaryValue: unknown = summary, pageValue: unknown = { documents: [chunk] }) {
  const requests: string[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    requests.push(String(input));
    expect(init?.method).toBe('GET');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-id-token');
    return new Response(JSON.stringify(requests.length === 1 ? summaryValue : pageValue), { status: 200 });
  };
  return { requests, result: readUsageHistoryRest('demo', 'synthetic-id-token', 'alice', 'mac-a', 'codex', fetchImpl) };
}

describe('history REST resource integrity', () => {
  it('retains canonical roundtrip and bounded read-only requests', async () => {
    const { requests, result } = read();
    await expect(result).resolves.toEqual(history);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toContain(`historyChunks?pageSize=${HISTORY_MAX_CHUNKS}`);
  });

  it.each([
    undefined,
    name.replace('projects/demo/', 'projects/other/'),
    name.replace('/users/alice/', '/users/bob/'),
    name.replace('/devices/mac-a/', '/devices/mac-b/'),
    name.replace('/history/codex', '/history/claude'),
  ])('rejects a summary from another/missing resource before chunk requests: %s', async resource => {
    const { requests, result } = read({ ...summary, name: resource });
    await expect(result).rejects.toThrow(/history document path mismatch/);
    expect(requests).toHaveLength(1);
  });

  it.each([
    undefined,
    `${name.replace('/users/alice/', '/users/bob/')}/historyChunks/0`,
    `${name.replace('/devices/mac-a/', '/devices/mac-b/')}/historyChunks/0`,
    `${name.replace('/history/codex', '/history/claude')}/historyChunks/0`,
    `${name}/historyChunks/1`,
    `${name}/historyChunks/0/extra`,
  ])('rejects chunk resource/declared ID mismatch despite matching owner fields: %s', async resource => {
    await expect(read(summary, { documents: [{ ...chunk, name: resource }] }).result)
      .rejects.toThrow(/history chunk document path mismatch/);
  });

  it.each([null, [], { documents: null }, { documents: {} }, { documents: [chunk], nextPageToken: 0 },
    { documents: [chunk], nextPageToken: false }, { documents: [chunk], nextPageToken: 'more' },
    { documents: [chunk], unexpected: true }])('rejects malformed/incomplete chunk envelopes: %j', async page => {
    await expect(read(summary, page).result).rejects.toThrow(/history chunks/);
  });

  it('rejects over-bound pages even when extra generations could be silently filtered', async () => {
    const stale = { ...stored.chunks[0], syncedAt: '2026-10-06T00:00:00.000Z' };
    const staleDoc = { name: `${name}/historyChunks/0`, fields: encodeMap(stale as unknown as Record<string, unknown>) };
    await expect(read(summary, { documents: [chunk, ...Array(HISTORY_MAX_CHUNKS).fill(staleDoc)] }).result)
      .rejects.toThrow(/history chunks exceed bounds/);
  });

  it('accepts an explicit empty continuation token with a complete page', async () => {
    await expect(read(summary, { documents: [chunk], nextPageToken: '' }).result).resolves.toEqual(history);
  });

  it('binds legacy unchunked and empty chunked histories to their resource too', async () => {
    for (const fields of [encodeMap(history as unknown as Record<string, unknown>),
      encodeMap({ ...stored.summary, dayCount: 0, chunkCount: 0 })]) {
      const { requests, result } = read({ name: name.replace('/users/alice/', '/users/bob/'), fields });
      await expect(result).rejects.toThrow(/history document path mismatch/);
      expect(requests).toHaveLength(1);
    }
  });
  it.each(['userId', 'deviceId', 'providerId'] as const)('rejects wrong claimed %s in extra chunks rather than silently filtering', async key => {
    const extra = { ...stored.chunks[0], chunkId: '1', [key]: 'other-owner' };
    const extraDoc = { name: `${name}/historyChunks/1`, fields: encodeMap(extra as unknown as Record<string, unknown>) };
    await expect(read(summary, { documents: [chunk, extraDoc] }).result).rejects.toThrow(/history chunk identity mismatch/);
  });

  it.each([null, [], { name: chunk.name }, { ...chunk, fields: [] }])('rejects malformed chunk documents: %j', async document => {
    await expect(read(summary, { documents: [document] }).result).rejects.toThrow(/history chunks document structure/);
  });

  it('preserves legacy canonical and empty chunked responses without requesting chunks', async () => {
    const legacy = read({ name, fields: encodeMap(history as unknown as Record<string, unknown>) });
    await expect(legacy.result).resolves.toEqual(history);
    expect(legacy.requests).toHaveLength(1);
    const emptyHistory = { ...history, daily: [] };
    const empty = read({ name, fields: encodeMap(splitHistoryForStorage(emptyHistory).summary as unknown as Record<string, unknown>) });
    await expect(empty.result).resolves.toEqual(emptyHistory);
    expect(empty.requests).toHaveLength(1);
  });

});
