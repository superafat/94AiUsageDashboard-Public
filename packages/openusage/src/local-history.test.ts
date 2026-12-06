import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile, appendFile, utimes } from 'node:fs/promises';
import { toLocalDateKey } from '@94ai/core';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync, zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readLocalUsageHistory } from './local-history';

const clock = new Date('2026-11-30T08:00:00.000Z');
const timestamp = '2026-11-30T07:00:00.000Z';
const jsonl = (...rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
const codexUsage = (tokens: number) => ({ total_tokens: tokens, input_tokens: tokens - 10, output_tokens: 10 });
const codexMeta = (id = 'original') => ({ timestamp, type: 'session_meta', payload: { id } });
const codexResponse = (id: string, tokens: number) => ({
  timestamp, type: 'token_usage_record',
  payload: { response_id: id, thread_id: 'test-thread', usage: codexUsage(tokens) },
});
const legacy = (total: number, delta: number) => ({
  timestamp, type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: codexUsage(total), last_token_usage: codexUsage(delta),
  } },
});
const claudeResponse = (responseId: string, requestId: string, output: number, model = 'claude-sonnet-4-6') => ({
  timestamp, type: 'assistant', requestId, message: {
    id: responseId, model, content: [{ text: 'PRIVATE TEST CONTENT' }], usage: {
      input_tokens: 10, output_tokens: output, cache_read_input_tokens: 100, cache_creation_input_tokens: 50,
      cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 20 },
      service_tier: 'standard', speed: 'standard',
    },
  },
});

describe('local history sources', () => {
  let homeDir: string;
  let cacheDir: string;
  const collect = () => readLocalUsageHistory({ now: clock, homeDir, cacheDir, collectorDeviceId: 'device' });
  beforeEach(async () => {
    homeDir = await mkdtemp(join(tmpdir(), 'usage-history-'));
    cacheDir = join(homeDir, 'cache');
    for (const directory of ['.codex/sessions', '.codex/archived_sessions', '.claude/projects']) {
      await mkdir(join(homeDir, directory), { recursive: true });
    }
  });
  afterEach(() => rm(homeDir, { force: true, recursive: true }));

  it('deduplicates Codex exact responses across live, archive, and forks; ignores repeated cumulative reports', async () => {
    const source = jsonl(codexMeta(), legacy(90, 90), codexResponse('private-response', 90));
    await writeFile(join(homeDir, '.codex/sessions/rollout-1.jsonl'), source);
    await writeFile(join(homeDir, '.codex/archived_sessions/rollout-1.jsonl.zst'), zstdCompressSync(source));
    await writeFile(join(homeDir, '.codex/sessions/rollout-2.jsonl.gz'), gzipSync(jsonl(
      codexMeta('fork'), codexResponse('private-response', 90), codexResponse('second-response', 70),
    )));
    const initial = await collect();
    expect(initial.providers[0]?.daily[0]?.tokens).toBe(160);
    const cache = await readFile(join(cacheDir, 'codex.json'), 'utf8');
    expect(cache).not.toContain('private-response');
    expect(cache).not.toContain(homeDir);
    const live = join(homeDir, '.codex/sessions/rollout-1.jsonl');
    await appendFile(live, jsonl(codexResponse('third-response', 60)).trimEnd());
    const fragmented = await collect();
    expect(fragmented.providers[0]?.daily[0]?.tokens).toBe(160);
    expect(fragmented.incomplete).toBe(true);
    await appendFile(live, '\n');
    expect((await collect()).providers[0]?.daily[0]?.tokens).toBe(220);
    expect(await collect()).toEqual(await collect());
  });

  it('counts legacy Codex counter increments without replaying inherited totals or rate-limit echoes', async () => {
    await writeFile(join(homeDir, '.codex/sessions/rollout-legacy.jsonl'), jsonl(
      codexMeta(), legacy(2_000, 80), legacy(2_000, 80), legacy(2_060, 60),
    ));
    expect((await collect()).providers[0]?.daily[0]?.tokens).toBe(140);
  });

  it('counts completed Claude message metadata across files and omits cost when any model is unknown', async () => {
    const main = join(homeDir, '.claude/projects/session.jsonl');
    await writeFile(main, jsonl(claudeResponse('a', 'ra', 3), claudeResponse('a', 'ra', 12)));
    await writeFile(join(homeDir, '.claude/projects/duplicate.jsonl'), jsonl(claudeResponse('a', 'ra', 12)));
    const observed = (await collect()).providers[0]?.daily[0];
    expect(observed?.tokens).toBe(172);
    expect(observed?.estimatedCostUsd).toBeCloseTo(.0004725);
    await appendFile(main, jsonl(claudeResponse('b', 'rb', 1, 'unknown-model')));
    expect((await collect()).providers[0]?.daily[0]).toEqual({ date: '2026-11-30', tokens: 333, finalized: false });
    expect(await readFile(join(cacheDir, 'claude.json'), 'utf8')).not.toContain('PRIVATE TEST CONTENT');
  });

  it('keeps the verified legacy prefix when a session starts emitting exact response records', async () => {
    const response = codexResponse('new', 60);
    await writeFile(join(homeDir, '.codex/sessions/rollout-updated.jsonl'), jsonl(
      codexMeta(), legacy(90, 90),
      { ...response, payload: { ...response.payload, thread_token_usage: codexUsage(150) } },
      legacy(150, 60),
    ));
    const result = await collect();
    expect(result.incomplete).toBe(false);
    expect(result.providers[0]?.daily[0]?.tokens).toBe(150);
  });

  it('skips symlinked transcripts and refuses to write through a symlinked cache', async () => {
    const outside = join(homeDir, 'outside.jsonl');
    await writeFile(outside, jsonl(claudeResponse('unrelated', 'unrelated', 50)));
    await symlink(outside, join(homeDir, '.claude/projects/redirect.jsonl'));
    expect((await collect()).providers).toEqual([]);
    await rm(cacheDir, { recursive: true });
    await symlink(join(homeDir, '.claude/projects'), cacheDir);
    await expect(collect()).rejects.toThrow('local_history_cache_not_private');
  });

  it('reports a terminal unsealed line as incomplete until an append seals it', async () => {
    const file = join(homeDir, '.claude/projects/live.jsonl');
    await writeFile(file, jsonl(claudeResponse('a', 'ra', 10)).trimEnd());
    expect(await collect()).toEqual({ providers: [], incomplete: true });
    await appendFile(file, '\n');
    const result = await collect();
    expect(result.incomplete).toBe(false);
    expect(result.providers[0]?.daily[0]?.tokens).toBe(170);
  });

  it('keeps independent legacy threads with equal counters and timestamps', async () => {
    for (const id of ['a', 'b']) {
      await writeFile(join(homeDir, '.codex/sessions/rollout-' + id + '.jsonl'), jsonl(codexMeta(id), legacy(50, 50)));
    }
    expect((await collect()).providers[0]?.daily[0]?.tokens).toBe(100);
  });

  it('rebuilds a rewritten and grown file instead of resuming an old cursor', async () => {
    const file = join(homeDir, '.claude/projects/live.jsonl');
    await writeFile(file, jsonl(claudeResponse('a', 'ra', 10)));
    expect((await collect()).providers[0]?.daily[0]?.tokens).toBe(170);
    await writeFile(file, jsonl(claudeResponse('b', 'rb', 22), claudeResponse('c', 'rc', 33)));
    expect((await collect()).providers[0]?.daily[0]?.tokens).toBe(375);
  });

  it('reports missing or malformed coverage per provider and withholds unverified finalization and estimates', async () => {
    const yesterday = '2026-11-29T07:00:00.000Z';
    const file = join(homeDir, '.claude/projects/live.jsonl');
    const valid = { ...claudeResponse('a', 'ra', 10), timestamp: yesterday };
    const missingCache = { timestamp: yesterday, type: 'assistant',
      message: { id: 'b', usage: { input_tokens: 8, output_tokens: 1 } } };
    await writeFile(file, jsonl(valid, missingCache));
    const result = await collect();
    expect(result.incomplete).toBe(true);
    expect(result.providers[0]?.sourceRevision).toBe('local-claude-v1');
    expect(result.providers[0]?.daily).toEqual([{ date: '2026-11-29', tokens: 170, finalized: false, completeness: 'partial', completenessReason: 'source_incomplete' }]);
  });

  describe('date-level completeness', () => {
    const noon = (date: string) => new Date(`${date}T12:00:00`);
    const stamped = <T extends object>(row: T, date: string) => ({ ...row, timestamp: noon(date).toISOString() });
    const place = async (relative: string, content: string | Buffer, date: string) => {
      const file = join(homeDir, relative);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, content);
      await utimes(file, noon(date), noon(date));
    };
    const session = (id: string, tokens: number, date: string) =>
      jsonl(stamped(codexMeta(id), date), stamped(codexResponse(`${id}-1`, tokens), date));
    const codexOf = (result: Awaited<ReturnType<typeof collect>>) => result.providers.find((p) => p.providerId === 'codex');

    it('bounds an unreadable archive in a dated session directory to those dates; other days still settle', async () => {
      await place('.codex/sessions/2026/11/18/rollout-2026-11-18T12-00-00-a.jsonl', session('a', 40, '2026-11-18'), '2026-11-18');
      await place('.codex/sessions/2026/11/20/rollout-2026-11-20T09-00-00-b.jsonl', session('b', 60, '2026-11-20'), '2026-11-20');
      await place('.codex/sessions/2026/11/25/rollout-2026-11-25T12-00-00-c.jsonl', session('c', 70, '2026-11-25'), '2026-11-25');
      await place('.codex/sessions/2026/11/20/rollout-2026-11-20T12-00-00-bad.jsonl.gz', Buffer.from('not a gzip stream'), '2026-11-20');
      await writeFile(join(homeDir, '.claude/projects/session.jsonl'), jsonl(claudeResponse('a', 'ra', 10)));
      const result = await collect();
      expect(result.incomplete).toBe(true);
      expect(codexOf(result)?.sourceRevision).toBe('local-codex-v1');
      // Only the archive's own dates are partial; 11-19 and 11-21 have no rows instead of invented zeros.
      expect(codexOf(result)?.daily).toEqual([
        { date: '2026-11-18', tokens: 40, finalized: true },
        { date: '2026-11-20', tokens: 60, finalized: false, completeness: 'partial', completenessReason: 'source_incomplete' },
        { date: '2026-11-25', tokens: 70, finalized: true },
      ]);
      const claude = result.providers.find((p) => p.providerId === 'claude');
      expect(claude?.sourceRevision).toBe('local-claude-v1');
      expect(claude?.daily.every((item) => item.completeness === undefined)).toBe(true);
    });

    it('keeps every possibly-affected date partial when an unreadable archive has no provable date', async () => {
      await place('.codex/sessions/2026/11/25/rollout-2026-11-25T12-00-00-c.jsonl', session('c', 70, '2026-11-25'), '2026-11-25');
      await place('.codex/sessions/2026/11/29/rollout-2026-11-29T12-00-00-d.jsonl', session('d', 20, '2026-11-29'), '2026-11-29');
      await place('.codex/archived_sessions/rollout-undated.jsonl.gz', Buffer.from('not a gzip stream'), '2026-11-27');
      const result = await collect();
      expect(codexOf(result)?.sourceRevision).toBe('local-codex-v1');
      expect(codexOf(result)?.daily).toEqual([
        { date: '2026-11-25', tokens: 70, finalized: false, completeness: 'partial', completenessReason: 'source_coverage_unbounded' },
        { date: '2026-11-29', tokens: 20, finalized: true },
      ]);
      // The unreadable range is reported so already-synced days inside it can be downgraded too.
      expect(codexOf(result)?.incompleteRanges).toEqual([{ to: '2026-11-27', reason: 'source_coverage_unbounded' }]);
    });

    it('reports the bounded unreadable range of a dated archive', async () => {
      await place('.codex/sessions/2026/11/25/rollout-2026-11-25T12-00-00-c.jsonl', session('c', 70, '2026-11-25'), '2026-11-25');
      await place('.codex/sessions/2026/11/20/rollout-2026-11-20T12-00-00-bad.jsonl.gz', Buffer.from('not a gzip stream'), '2026-11-20');
      expect(codexOf(await collect())?.incompleteRanges).toEqual([{ from: '2026-11-19', to: '2026-11-20', reason: 'source_incomplete' }]);
    });

    const claudeAt = (id: string, date: string) => stamped(claudeResponse(id, `r-${id}`, 10), date);
    const claudeOf = (result: Awaited<ReturnType<typeof collect>>) => result.providers.find((p) => p.providerId === 'claude');

    it('bounds a malformed Claude transcript by its creation date instead of marking every older day partial', async () => {
      await place('.claude/projects/old.jsonl', jsonl(claudeAt('a', '2026-11-20')), '2026-11-20');
      const bad = join(homeDir, '.claude/projects/bad.jsonl');
      await writeFile(bad, jsonl(claudeAt('b', '2026-11-29'), { timestamp: noon('2026-11-29').toISOString(), type: 'assistant', message: { id: 'x', usage: { input_tokens: -1 } } }));
      // On APFS, moving the modification time before the creation time moves the creation time too.
      await utimes(bad, noon('2026-11-28'), noon('2026-11-28'));
      await utimes(bad, noon('2026-11-29'), noon('2026-11-29'));
      expect(toLocalDateKey((await stat(bad)).birthtimeMs)).toBe('2026-11-28');
      const result = await collect();
      expect(result.incomplete).toBe(true);
      expect(claudeOf(result)?.daily).toEqual([
        expect.objectContaining({ date: '2026-11-20', finalized: true }),
        { date: '2026-11-29', tokens: 170, finalized: false, completeness: 'partial', completenessReason: 'source_incomplete' },
      ]);
      expect(claudeOf(result)?.daily[0]?.completeness).toBeUndefined();
    });

    it('treats an unterminated last line of a transcript still being written as pending, not as a gap', async () => {
      await place('.claude/projects/old.jsonl', jsonl(claudeAt('a', '2026-11-25')), '2026-11-25');
      const live = join(homeDir, '.claude/projects/live.jsonl');
      await writeFile(live, jsonl(claudeAt('b', '2026-11-30')) + JSON.stringify(claudeAt('c', '2026-11-30')));
      await utimes(live, clock, clock);
      const result = await collect();
      expect(result.incomplete).toBe(true);
      expect(claudeOf(result)?.daily.map((item) => [item.date, item.finalized, item.completeness])).toEqual([
        ['2026-11-25', true, undefined],
        ['2026-11-30', false, undefined],
      ]);
      expect(claudeOf(result)?.incompleteRanges).toBeUndefined();
    });
  });

  it('caches an archive over the decompression cap without rescanning or blocking other files and providers', async () => {
    const live = join(homeDir, '.codex/sessions/rollout-live.jsonl');
    await writeFile(live, jsonl(codexMeta('live'), codexResponse('live-1', 30)));
    await writeFile(join(homeDir, '.claude/projects/session.jsonl'), jsonl(claudeResponse('a', 'ra', 10)));
    // Lines over MAX_LINE_BYTES are dropped cheaply; four of them push decompressed output past 64 MiB.
    const padding = Buffer.alloc(17 * 1024 * 1024, 0x20);
    const archive = join(homeDir, '.codex/archived_sessions/rollout-big.jsonl.gz');
    const newline = Buffer.from('\n');
    await writeFile(archive, gzipSync(Buffer.concat([
      Buffer.from(jsonl(codexMeta('big'), codexResponse('big-1', 50))),
      padding, newline, padding, newline, padding, newline, padding, newline,
    ])));
    const codexOf = (result: Awaited<ReturnType<typeof collect>>) => result.providers.find((p) => p.providerId === 'codex');
    await utimes(archive, clock, clock);
    const first = await collect();
    expect(first.incomplete).toBe(true);
    // The archive name carries no date, so every day up to its modification time stays explicitly partial.
    expect(codexOf(first)).toMatchObject({ sourceRevision: 'local-codex-v1', daily: [{ tokens: 30, finalized: false, completeness: 'partial', completenessReason: 'source_coverage_unbounded' }] });
    expect(first.providers.find((p) => p.providerId === 'claude')?.sourceRevision).toBe('local-claude-v1');
    const cached = JSON.parse(await readFile(join(cacheDir, 'codex.json'), 'utf8')) as { files: Record<string, { complete: boolean; incomplete: boolean; records: unknown[] }> };
    expect(Object.values(cached.files)).toContainEqual(expect.objectContaining({ complete: true, incomplete: true, records: [] }));
    // The archive is not re-decompressed: its checkpoint is reused verbatim while other files advance.
    await appendFile(live, jsonl(codexResponse('live-2', 20)));
    const second = await collect();
    expect(codexOf(second)?.daily[0]?.tokens).toBe(50);
    const after = JSON.parse(await readFile(join(cacheDir, 'codex.json'), 'utf8')) as typeof cached;
    const archiveKey = Object.keys(cached.files).find((key) => cached.files[key]!.records.length === 0)!;
    expect(after.files[archiveKey]).toEqual(cached.files[archiveKey]);
    // Unknown archive content stays reported as partial; it is never presented as a settled total.
    const nextDay = await readLocalUsageHistory({ now: new Date(clock.getTime() + 86_400_000), homeDir, cacheDir, collectorDeviceId: 'device' });
    expect(codexOf(nextDay)).toMatchObject({ sourceRevision: 'local-codex-v1', daily: [{ date: '2026-11-30', tokens: 50, finalized: false, completeness: 'partial', completenessReason: 'source_coverage_unbounded' }] });
  });

  it('preserves the healthy provider when another provider reports malformed usage', async () => {
    await writeFile(join(homeDir, '.codex/sessions/rollout-1.jsonl'), jsonl(codexMeta(), codexResponse('a', 30)));
    await writeFile(join(homeDir, '.claude/projects/session.jsonl'), jsonl(
      { timestamp, type: 'assistant', message: { id: 'a', usage: { input_tokens: -10 } } },
    ));
    const result = await collect();
    expect(result.incomplete).toBe(true);
    expect(result.providers.map((provider) => provider.providerId)).toEqual(['codex']);
  });
});
