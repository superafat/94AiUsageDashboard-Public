import { chmod, mkdtemp, mkdir, readdir, readFile, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// Test-only: synthetic fixtures are generated at test time. The reader itself uses /usr/bin/sqlite3.
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readLocalUsageHistory, type LocalUsageHistoryOptions } from './local-history';
import { decodeAntigravityGeneration } from './antigravity-proto';
import { bfield, vfield, generationBlob, stepMetadata, type GenerationFixture } from './antigravity-test-proto';

const clock = new Date('2026-11-30T08:00:00.000Z');
const noon = (date: string) => new Date(`${date}T12:00:00`);
const secondsAt = (date: string, hour = 12) => Math.floor(new Date(`${date}T${String(hour).padStart(2, '0')}:00:00`).getTime() / 1000);

interface Row { idx: number; data: Buffer | null; step?: Buffer }
const gen = (idx: number, date: string, fixture: GenerationFixture, hour = 12): Row => ({
  idx, data: generationBlob({ model: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen (High)', ...fixture }), step: stepMetadata(secondsAt(date, hour)),
});

function createDatabase(file: string, rows: Row[], options: { steps?: boolean } = {}): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
  db.exec('CREATE TABLE `gen_metadata` (`idx` integer,`data` blob,`size` integer NOT NULL DEFAULT 0,PRIMARY KEY (`idx`))');
  if (options.steps !== false) db.exec('CREATE TABLE `steps` (`idx` integer,`step_type` integer NOT NULL DEFAULT 0,`metadata` blob,PRIMARY KEY (`idx`))');
  insert(db, rows, options.steps !== false);
  return db;
}

function insert(db: DatabaseSync, rows: Row[], steps = true) {
  const gen = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');
  const step = steps ? db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)') : undefined;
  for (const row of rows) {
    gen.run(row.idx, row.data, row.data?.length ?? 0);
    if (row.step && step) step.run(row.idx, row.step);
  }
}

describe('Antigravity native history', () => {
  let homeDir: string;
  let cacheDir: string;
  let stores: string;
  const collect = (extra: Partial<LocalUsageHistoryOptions> = {}) => readLocalUsageHistory({
    now: clock, homeDir, cacheDir, collectorDeviceId: 'device', providerIds: ['antigravity'], ...extra,
  });
  const antigravityOf = (result: Awaited<ReturnType<typeof collect>>) => result.providers.find((p) => p.providerId === 'antigravity');
  const place = async (store: string, name: string, rows: Row[], date: string, options: { steps?: boolean } = {}) => {
    const directory = join(stores, store, 'conversations');
    await mkdir(directory, { recursive: true });
    const file = join(directory, name);
    createDatabase(file, rows, options).close();
    await utimes(file, noon(date), noon(date));
    return file;
  };

  beforeEach(async () => {
    homeDir = await mkdtemp(join(tmpdir(), 'usage-agy-'));
    cacheDir = join(homeDir, 'cache');
    stores = join(homeDir, '.gemini');
    await mkdir(stores, { recursive: true });
  });
  afterEach(() => rm(homeDir, { force: true, recursive: true }));

  it('reads every store once, sums per local day and leaves cost unknown without writing next to the databases', async () => {
    await place('antigravity', 'a.db', [
      gen(1, '2026-11-28', { systemPrompt: 100, input: 10, output: 30, thinking: 20, cacheRead: 1_000 }),
      gen(2, '2026-11-28', { input: 5, output: 5 }, 23),
      { idx: 3, data: generationBlob({ systemPrompt: 9_999 }), step: stepMetadata(secondsAt('2026-11-28')) },
      gen(4, '2026-11-29', { input: 1, output: 1 }),
    ], '2026-11-29');
    await place('antigravity-cli', 'b.db', [gen(1, '2026-11-29', { input: 7, output: 3 })], '2026-11-29');
    await symlink(join(stores, 'antigravity'), join(stores, 'antigravity-2'));
    await mkdir(join(stores, 'antigravity-ide'));
    const before = await Promise.all(['antigravity', 'antigravity-cli'].map((store) => readdir(join(stores, store, 'conversations'))));
    const result = await collect();
    expect(result.incomplete).toBe(false);
    expect(antigravityOf(result)).toEqual({
      providerId: 'antigravity', sourceScope: 'device-local', sourceId: 'antigravity:local-usage:device',
      sourceRevision: 'local-antigravity-v1',
      periods: { yesterday: { tokens: 12 }, last30Days: { tokens: 1_162 } },
      daily: [
        // f9/f10 (thinking/visible) are inside f3 and not added again; the bookkeeping row is skipped.
        { date: '2026-11-28', tokens: 1_140 + 10, finalized: true },
        { date: '2026-11-29', tokens: 2 + 10, finalized: true },
      ],
    });
    const after = await Promise.all(['antigravity', 'antigravity-cli'].map((store) => readdir(join(stores, store, 'conversations'))));
    expect(after).toEqual(before);
    const cache = await readFile(join(cacheDir, 'antigravity.json'), 'utf8');
    expect(cache).not.toContain(homeDir);
    expect(cache).not.toContain('PRIVATE');
    expect(cache).not.toContain('gemini');
    expect(await collect()).toEqual(result);
  });

  it('resumes from the last index, and rescans a database that changed identity or shrank', async () => {
    const file = await place('antigravity', 'a.db', [gen(1, '2026-11-29', { input: 100 }), gen(2, '2026-11-29', { input: 20 })], '2026-11-29');
    expect(antigravityOf(await collect())?.daily[0]?.tokens).toBe(120);
    // Rows are append-only; a resumed scan reads only rows after the last index it saw.
    const db = new DatabaseSync(file);
    db.exec('DELETE FROM gen_metadata WHERE idx = 1');
    insert(db, [gen(3, '2026-11-29', { input: 3 })]);
    db.close();
    await utimes(file, noon('2026-11-29'), new Date(noon('2026-11-29').getTime() + 60_000));
    expect(antigravityOf(await collect())?.daily[0]?.tokens).toBe(123);
    // A replaced file (new identity) is read from the start.
    const replacement = join(homeDir, 'replacement.db');
    createDatabase(replacement, [gen(1, '2026-11-29', { input: 9 })]).close();
    await rename(replacement, file);
    await utimes(file, noon('2026-11-29'), noon('2026-11-29'));
    expect(antigravityOf(await collect())?.daily[0]?.tokens).toBe(9);
  });

  it('includes uncheckpointed WAL content of a database that Antigravity holds open', async () => {
    const directory = join(stores, 'antigravity', 'conversations');
    await mkdir(directory, { recursive: true });
    const file = join(directory, 'live.db');
    const db = createDatabase(file, [gen(1, '2026-11-29', { input: 40 })]);
    try {
      const before = (await readdir(directory)).sort();
      expect(before).toEqual(['live.db', 'live.db-shm', 'live.db-wal']);
      const first = await collect();
      expect(first.incomplete).toBe(false);
      expect(antigravityOf(first)?.daily).toEqual([{ date: '2026-11-29', tokens: 40, finalized: true }]);
      insert(db, [gen(2, '2026-11-29', { input: 2 })]);
      expect(antigravityOf(await collect())?.daily[0]?.tokens).toBe(42);
      expect((await readdir(directory)).sort()).toEqual(before);
    } finally {
      db.close();
    }
  });

  it('marks only the day of a malformed oversized blob partial and reports its range', async () => {
    const oversized = Buffer.concat([generationBlob({ model: 'm', input: 1 }), Buffer.alloc(1_048_577 - generationBlob({ model: 'm', input: 1 }).length)]);
    await place('antigravity', 'a.db', [
      gen(1, '2026-11-27', { input: 10 }),
      { idx: 2, data: oversized, step: stepMetadata(secondsAt('2026-11-28')) },
      gen(3, '2026-11-28', { input: 5 }),
    ], '2026-11-28');
    const result = await collect();
    expect(result.incomplete).toBe(true);
    expect(antigravityOf(result)?.daily).toEqual([
      { date: '2026-11-27', tokens: 10, finalized: true },
      { date: '2026-11-28', tokens: 5, finalized: false, completeness: 'partial', completenessReason: 'source_incomplete' },
    ]);
    expect(antigravityOf(result)?.incompleteRanges).toEqual([{ from: '2026-11-28', to: '2026-11-28', reason: 'source_incomplete' }]);
  });

  it('counts oversized blobs exactly by streaming them, and leaves only blobs over the 64 MiB cap partial', async () => {
    const big = (input: number, padding: number) => Buffer.concat([
      bfield(2, 'xx'),
      bfield(1, Buffer.concat([bfield(2, Buffer.alloc(padding, 0x41)), bfield(4, vfield(2, input)), bfield(19, 'm')])),
    ]);
    const counted = big(77, 3 * 1024 * 1024);
    expect(decodeAntigravityGeneration(counted, stepMetadata(secondsAt('2026-11-27')))).toMatchObject({ tokens: 77 });
    await place('antigravity', 'a.db', [
      { idx: 1, data: counted, step: stepMetadata(secondsAt('2026-11-27')) },
      gen(2, '2026-11-27', { input: 3 }),
      { idx: 3, data: big(5, 64 * 1024 * 1024), step: stepMetadata(secondsAt('2026-11-28')) },
      gen(4, '2026-11-28', { input: 1 }),
    ], '2026-11-28');
    const result = await collect();
    expect(antigravityOf(result)?.daily).toEqual([
      { date: '2026-11-27', tokens: 80, finalized: true },
      { date: '2026-11-28', tokens: 1, finalized: false, completeness: 'partial', completenessReason: 'source_incomplete' },
    ]);
  }, 30_000);

  it('bounds an undated or malformed generation and an unreadable database by the database dates', async () => {
    await place('antigravity', 'old.db', [gen(1, '2026-11-20', { input: 50 })], '2026-11-20');
    await place('antigravity', 'undated.db', [
      gen(1, '2026-11-26', { input: 6 }),
      { idx: 2, data: generationBlob({ model: 'm', input: 9 }) },
    ], '2026-11-26', { steps: true });
    const result = await collect();
    expect(antigravityOf(result)?.daily).toEqual([
      { date: '2026-11-20', tokens: 50, finalized: true },
      { date: '2026-11-26', tokens: 6, finalized: false, completeness: 'partial', completenessReason: 'source_incomplete' },
    ]);
    const corrupt = join(stores, 'antigravity', 'conversations', 'corrupt.db');
    await writeFile(corrupt, 'not a database');
    await utimes(corrupt, noon('2026-11-20'), noon('2026-11-20'));
    const withCorrupt = await collect();
    expect(withCorrupt.incomplete).toBe(true);
    expect(antigravityOf(withCorrupt)?.daily[0]).toMatchObject({ date: '2026-11-20', completeness: 'partial' });
  });

  it('reports databases left unread by the scan budget or a missing sqlite3 as partial, then catches up', async () => {
    await place('antigravity', 'a.db', [gen(1, '2026-11-29', { input: 10 })], '2026-11-29');
    expect(await collect({ scanBudgetMs: -1 })).toEqual({ providers: [], incomplete: true });
    expect(await collect({ sqlitePath: join(homeDir, 'missing-sqlite3') })).toEqual({ providers: [], incomplete: true });
    const result = await collect();
    expect(result.incomplete).toBe(false);
    expect(antigravityOf(result)?.daily).toEqual([{ date: '2026-11-29', tokens: 10, finalized: true }]);
  });

  it('counts a conversation copied into two stores once', async () => {
    await place('antigravity', 'same.db', [gen(1, '2026-11-29', { input: 10 })], '2026-11-29');
    await place('antigravity-cli', 'same.db', [gen(1, '2026-11-29', { input: 10 }), gen(2, '2026-11-29', { input: 1 })], '2026-11-29');
    expect(antigravityOf(await collect())?.daily[0]?.tokens).toBe(11);
  });

  it('does not read Antigravity databases when the provider is not selected', async () => {
    await place('antigravity', 'a.db', [gen(1, '2026-11-29', { input: 10 })], '2026-11-29');
    expect(await collect({ providerIds: ['codex', 'claude'] })).toEqual({ providers: [], incomplete: false });
    await expect(readdir(cacheDir)).resolves.not.toContain('antigravity.json');
  });

  it('keeps dates outside the 180-day window out of history', async () => {
    await place('antigravity', 'a.db', [gen(1, '2026-01-01', { input: 10 }), gen(2, '2026-11-29', { input: 1 })], '2026-11-29');
    expect(antigravityOf(await collect())?.daily).toEqual([{ date: '2026-11-29', tokens: 1, finalized: true }]);
  });

  describe('review hardening', () => {
    // A stand-in for sqlite3 that delegates to the real binary but stalls on queries matching a pattern.
    const stallingSqlite = async (pattern: string) => {
      const script = join(homeDir, 'slow-sqlite3');
      await writeFile(script, `#!/bin/sh\ncase "$*" in *'${pattern}'*) exec /bin/sleep 30 ;; esac\nexec /usr/bin/sqlite3 "$@"\n`);
      await chmod(script, 0o700);
      return script;
    };

    it('treats a never-read database as unbounded so older days of a copied file are not finalized early', async () => {
      await place('antigravity', 'old.db', [gen(1, '2026-11-20', { input: 50 })], '2026-11-20');
      expect(antigravityOf(await collect())?.daily).toEqual([{ date: '2026-11-20', tokens: 50, finalized: true }]);
      // A conversation copied without its times: created and modified 11-28, records from 11-10.
      await place('antigravity-cli', 'copied.db', [gen(1, '2026-11-10', { input: 9 })], '2026-11-28');
      const unread = await collect({ scanBudgetMs: -1 });
      expect(antigravityOf(unread)?.daily).toEqual([
        { date: '2026-11-20', tokens: 50, finalized: false, completeness: 'partial', completenessReason: 'source_coverage_unbounded' },
      ]);
      expect(antigravityOf(unread)?.incompleteRanges).toEqual([{ to: '2026-11-28', reason: 'source_coverage_unbounded' }]);
    });

    it('returns Codex and Claude history when Antigravity queries stall past the budget', async () => {
      await mkdir(join(homeDir, '.codex/sessions'), { recursive: true });
      await writeFile(join(homeDir, '.codex/sessions/rollout-a.jsonl'), [
        { timestamp: '2026-11-30T07:00:00.000Z', type: 'session_meta', payload: { id: 'a' } },
        { timestamp: '2026-11-30T07:00:00.000Z', type: 'token_usage_record', payload: { response_id: 'r', usage: { total_tokens: 30 } } },
      ].map((row) => JSON.stringify(row)).join('\n') + '\n');
      await place('antigravity', 'a.db', [gen(1, '2026-11-29', { input: 10 })], '2026-11-29');
      const started = Date.now();
      const result = await collect({ providerIds: ['codex', 'claude', 'antigravity'], scanBudgetMs: 300, sqlitePath: await stallingSqlite('gen_metadata') });
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(result.incomplete).toBe(true);
      expect(result.providers.find((p) => p.providerId === 'codex')?.daily[0]?.tokens).toBe(30);
    });

    it('keeps the cursor of rows read before a cut and resumes at the unfinished large blob', async () => {
      const big = Buffer.concat([bfield(1, Buffer.concat([bfield(2, Buffer.alloc(2 * 1024 * 1024, 0x41)), bfield(4, vfield(2, 70)), bfield(19, 'm')]))]);
      await place('antigravity', 'a.db', [
        gen(1, '2026-11-27', { input: 5 }),
        { idx: 2, data: big, step: stepMetadata(secondsAt('2026-11-27')) },
        gen(3, '2026-11-27', { input: 1 }),
      ], '2026-11-27');
      const cut = await collect({ scanBudgetMs: 300, sqlitePath: await stallingSqlite('idx = 2;') });
      expect(antigravityOf(cut)?.daily).toEqual([{ date: '2026-11-27', tokens: 5, finalized: false, completeness: 'partial', completenessReason: 'source_incomplete' }]);
      const resumed = await collect();
      expect(resumed.incomplete).toBe(false);
      expect(antigravityOf(resumed)?.daily).toEqual([{ date: '2026-11-27', tokens: 76, finalized: true }]);
    });

    it('waits for a future-dated record instead of leaving the database partial forever', async () => {
      await place('antigravity', 'a.db', [gen(1, '2026-11-25', { input: 4 }), gen(2, '2026-12-03', { input: 6 })], '2026-11-25');
      const early = await collect();
      // Rows after the held one are not read yet, so the last counted day through today stays partial.
      expect(antigravityOf(early)?.daily).toEqual([{ date: '2026-11-25', tokens: 4, finalized: false, completeness: 'partial', completenessReason: 'source_incomplete' }]);
      const later = await collect({ now: new Date('2026-12-04T08:00:00.000Z') });
      expect(later.incomplete).toBe(false);
      expect(antigravityOf(later)?.daily).toEqual([
        { date: '2026-11-25', tokens: 4, finalized: true },
        { date: '2026-12-03', tokens: 6, finalized: true },
      ]);
    });

    it('keeps every day after a held future-dated row partial, then skips the row after a day and counts the rest', async () => {
      await place('antigravity', 'a.db', [
        gen(1, '2026-11-25', { input: 4 }),
        gen(2, '2027-03-01', { input: 99 }),
        gen(3, '2026-11-27', { input: 6 }),
        gen(4, '2026-11-29', { input: 8 }),
      ], '2026-11-29');
      const held = await collect();
      expect(antigravityOf(held)?.daily).toEqual([
        { date: '2026-11-25', tokens: 4, finalized: false, completeness: 'partial', completenessReason: 'source_incomplete' },
      ]);
      expect(antigravityOf(held)?.incompleteRanges).toEqual([{ from: '2026-11-25', to: '2026-11-30', reason: 'source_incomplete' }]);
      // Still held a few hours later: still partial, never finalized.
      const stillHeld = await collect({ now: new Date('2026-11-30T20:00:00.000Z') });
      expect(antigravityOf(stillHeld)?.daily[0]).toMatchObject({ completeness: 'partial' });
      // After a day the row is set aside as unreadable for its own (future) date and later rows count.
      const released = await collect({ now: new Date('2026-12-01T10:00:00.000Z') });
      expect(antigravityOf(released)?.daily).toEqual([
        { date: '2026-11-25', tokens: 4, finalized: true },
        { date: '2026-11-27', tokens: 6, finalized: true },
        { date: '2026-11-29', tokens: 8, finalized: true },
      ]);
      expect(antigravityOf(released)?.incompleteRanges).toEqual([{ from: '2027-03-01', to: '2027-03-01', reason: 'source_incomplete' }]);
    });

    it('marks days partial where two copies of one conversation diverge', async () => {
      await place('antigravity', 'same.db', [gen(1, '2026-11-27', { input: 10 }), gen(2, '2026-11-29', { input: 5 })], '2026-11-29');
      await place('antigravity-cli', 'same.db', [gen(1, '2026-11-27', { input: 10 }), gen(2, '2026-11-29', { input: 7 })], '2026-11-29');
      const result = await collect();
      expect(antigravityOf(result)?.daily).toEqual([
        { date: '2026-11-27', tokens: 10, finalized: true },
        expect.objectContaining({ date: '2026-11-29', finalized: false, completeness: 'partial', completenessReason: 'source_incomplete' }),
      ]);
    });
  });
});
