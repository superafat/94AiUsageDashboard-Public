import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHistorySchedule, HISTORY_SYNC_INTERVAL_MS } from './history-schedule';

const scope = { backendId: 'demo-backend', userId: 'test-user', deviceId: 'test-device' };
const roots: string[] = [];
async function root() { const value = await mkdtemp(path.join(os.tmpdir(), 'history-schedule-')); roots.push(value); return value; }
afterEach(async () => { await Promise.all(roots.splice(0).map(value => rm(value, { recursive: true, force: true }))); });

describe('durable hourly history scheduling', () => {
  it('admits only 24 batches across 288 five-minute invocations, including process restarts', async () => {
    const directory = await root();
    let admitted = 0;
    for (let tick = 0; tick < 288; tick++) {
      const schedule = createHistorySchedule(scope, directory);
      const claim = await schedule.claim(tick * 300_000);
      if (claim.due) { admitted++; await schedule.finish(claim.attempt); }
      else expect(claim.attempt.errorCode).toBeUndefined();
    }
    expect(admitted).toBe(24);
    // Three sources with full 180-day histories: 2,664 writes/day instead of 31,968.
    expect(admitted * 3 * 37).toBe(2664);
  });

  it('retains failures and interrupted attempts until the next retry, then clears on success', async () => {
    const schedule = createHistorySchedule(scope, await root());
    const first = await schedule.claim(0);
    expect((await schedule.claim(300_000))).toMatchObject({ due: false, attempt: { errorCode: 'history_source_unavailable' } });
    await schedule.finish(first.attempt, 'history_write_failed');
    expect((await schedule.claim(600_000)).attempt.errorCode).toBe('history_write_failed');
    const retry = await schedule.claim(HISTORY_SYNC_INTERVAL_MS);
    expect(retry.due).toBe(true);
    await schedule.finish(retry.attempt);
    expect((await schedule.claim(HISTORY_SYNC_INTERVAL_MS + 1)).attempt.errorCode).toBeUndefined();
  });

  it('isolates backend, account and device and serializes simultaneous claims', async () => {
    const directory = await root();
    const claims = await Promise.all(Array.from({ length: 5 }, () => createHistorySchedule(scope, directory).claim(0)));
    expect(claims.filter(claim => claim.due)).toHaveLength(1);
    for (const key of ['backendId', 'userId', 'deviceId'] as const) {
      expect((await createHistorySchedule({ ...scope, [key]: 'other' }, directory).claim(0)).due).toBe(true);
    }
  });

  it('does not run a second attempt immediately on clock rollback or allow an old completion to overwrite it', async () => {
    const schedule = createHistorySchedule(scope, await root());
    const first = await schedule.claim(10_000);
    expect((await schedule.claim(0)).due).toBe(false);
    expect((await schedule.claim(HISTORY_SYNC_INTERVAL_MS - 1)).due).toBe(false);
    const second = await schedule.claim(HISTORY_SYNC_INTERVAL_MS);
    expect(second.due).toBe(true);
    await schedule.finish(second.attempt, 'history_write_failed');
    await schedule.finish(first.attempt);
    expect((await schedule.claim(HISTORY_SYNC_INTERVAL_MS + 1)).attempt.errorCode).toBe('history_write_failed');
  });
});
