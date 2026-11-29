/**
 * Counterexamples for PR #56, baseline 9a8503e.
 * Runs exact repository functions with Node's test runner; not the full Vitest/UI gate.
 * Only the @94ai/core barrel is narrowed to its actual imported modules. No business
 * functions are mocked. Run at repository root:
 *   TZ=Asia/Taipei node --test scripts/review/usage-history-counterexamples.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const cache = new Map();
function load(relative) {
  const filename = path.join(root, relative);
  if (cache.has(filename)) return cache.get(filename).exports;
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  const errors = (compiled.diagnostics ?? []).filter((d) => d.category === ts.DiagnosticCategory.Error);
  assert.equal(errors.length, 0, `${relative}: TypeScript transpilation errors`);
  const module = { exports: {} };
  cache.set(filename, module);
  function localRequire(id) {
    if (id === '@94ai/core') {
      return {
        ...load('packages/core/src/freshness.ts'),
        ...load('packages/core/src/history.ts'),
        ...load('packages/core/src/history-accounting.ts'),
      };
    }
    assert.ok(id.startsWith('.'), `Unexpected external runtime dependency: ${id}`);
    return load(path.relative(root, path.resolve(path.dirname(filename), `${id}.ts`)));
  }
  const fn = vm.runInThisContext(`(function(exports,require,module){${compiled.outputText}\n})`, { filename });
  fn(module.exports, localRequire, module);
  return module.exports;
}

const { historyForDisplay } = load('packages/ui/src/history-display.ts');
const { summarizeHistory, parseUsageHistorySnapshot } = load('packages/core/src/history.ts');
const now = Date.parse('2026-09-23T02:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const day = (date, tokens, estimatedCostUsd, finalized = true) => ({
  date, tokens, finalized, ...(estimatedCostUsd === undefined ? {} : { estimatedCostUsd }),
});
const shared = () => [day('2026-09-20', 100, 1), day('2026-09-21', 110, 1.1), day('2026-09-22', 120, 1.2)];
const zeros = () => ['2026-09-20', '2026-09-21', '2026-09-22'].map((date) => day(date, 0, 0));
function history(deviceId, daily, options = {}) {
  return {
    schemaVersion: 1, userId: 'alice', deviceId, providerId: 'codex',
    syncedAt: iso(now - 60_000), currency: 'USD', periods: {}, daily, ...options,
  };
}
function usage(deviceId, options = {}) {
  return {
    schemaVersion: 1, userId: 'alice', deviceId, providerId: 'codex',
    fetchedAt: iso(now - 60_000), syncedAt: iso(now - 55_000),
    expiresAt: iso(now + 4 * 60_000), stale: false, resources: {}, ...options,
  };
}
const tokens = (items) => items.reduce((sum, item) => sum + summarizeHistory(item, '7d', new Date(now)).tokens, 0);

console.log(`# Toolchain: ${process.version}; TypeScript ${ts.version}; TZ=${process.env.TZ ?? '(default)'}`);

test('C1 single history is unchanged', () => {
  const h = history('one', shared());
  assert.deepEqual(historyForDisplay([h], [usage('one')], now), [h]);
});

test('C2 distinct provider/account IDs remain separate', () => {
  const a = history('a', shared(), { providerId: 'codex@personal' });
  const b = history('b', shared(), { providerId: 'codex@work' });
  assert.equal(historyForDisplay([a, b], [], now).length, 2);
});

test('R1 three idle days cannot prove that two Macs are the same source', () => {
  const a = history('active-a', [...zeros(), day('2026-09-23', 200, 2, false)]);
  const b = history('offline-b', [...zeros(), day('2026-09-23', 100, 1, false)], { syncedAt: iso(now - 60 * 60_000) });
  const actual = historyForDisplay([a, b], [usage('active-a')], now);
  assert.equal(tokens(actual), 300, 'Independent local usage must not disappear after three shared zero-token dates');
});

test('R2 historical totals cannot change just because a freshness timer expires', () => {
  const a = history('a', [...shared(), day('2026-09-23', 200, 2, false)]);
  const b = history('b', [...shared(), day('2026-09-23', 100, 1, false)]);
  const before = tokens(historyForDisplay([a, b], [usage('a'), usage('b')], now));
  const after = tokens(historyForDisplay([a, b], [usage('a'), usage('b')], now + 8 * 60_000));
  assert.equal(after, before, 'Same snapshots and same calendar window must retain the same accounting total');
});

test('R3 helper must never merge histories across authenticated users', () => {
  const a = history('a', shared(), { userId: 'alice' });
  const b = history('b', shared(), { userId: 'bob', syncedAt: iso(now - 60 * 60_000) });
  const actual = historyForDisplay([a, b], [usage('a')], now);
  assert.equal(actual.length, 2, 'Cross-user inputs must be rejected or isolated, not coalesced');
});

test('R4 adding old daily tokens must invalidate an incompatible 30-day period cost', () => {
  const a = history('a', shared(), {
    replacedDeviceId: 'b',
    periods: { last30Days: { tokens: 330, estimatedCostUsd: 3.3 } },
  });
  const b = history('b', [day('2026-09-19', 1000, 10), ...shared()], { syncedAt: iso(now - 60 * 60_000) });
  const merged = historyForDisplay([a, b], [usage('a')], now);
  const actual = summarizeHistory(merged[0], '30d', new Date(now));
  assert.equal(actual.tokens, 1330);
  assert.ok(!actual.costComplete || Math.abs(actual.estimatedCostUsd - 13.3) < 1e-9,
    `Expanded 1330-token scope cannot remain complete at the old 330-token cost: ${JSON.stringify(actual)}`);
});

test('R5 unfinished old cost cannot silently fill the current source', () => {
  const a = history('a', [...shared(), day('2026-09-23', 200, undefined, false)], { replacedDeviceId: 'b' });
  const b = history('b', [...shared(), day('2026-09-23', 200, 99, false)], { syncedAt: iso(now - 60 * 60_000) });
  const actual = historyForDisplay([a, b], [usage('a')], now)[0].daily.find((d) => d.date === '2026-09-23');
  assert.equal(actual.estimatedCostUsd, undefined, 'Matching total tokens do not prove matching pricing provenance');
});

test('R6 duplicate callbacks for the exact same identity must remain idempotent', () => {
  const a = history('a', shared());
  const once = historyForDisplay([a], [usage('a')], now);
  const twice = historyForDisplay([a, structuredClone(a)], [usage('a')], now);
  assert.equal(tokens(twice), tokens(once), 'Repeated identical input must not double accounting');
});

test('R7 coalesced output must still obey the 180-day history contract', () => {
  const final = Date.parse('2026-09-22T12:00:00.000Z');
  const series = (end) => Array.from({ length: 180 }, (_, i) => day(iso(end - (179 - i) * 86400000).slice(0, 10), 100, 1));
  const a = history('a', series(final), { replacedDeviceId: 'b' });
  const b = history('b', series(final - 177 * 86400000), { syncedAt: iso(now - 177 * 86400000) });
  parseUsageHistorySnapshot(a);
  parseUsageHistorySnapshot(b);
  const actual = historyForDisplay([a, b], [usage('a')], now)[0];
  assert.doesNotThrow(() => parseUsageHistorySnapshot(actual), `Coalescing returned ${actual.daily.length} days`);
});

test('R8 already-combined upstream history needs source scope before multi-Mac summation', () => {
  // Fixture premise: these are two uploads of one OpenUsage Across-your-Macs view.
  // The current v1 snapshot encodes sourceScope: 'combined' for Across-your-Macs.
  const a = history('a', [...shared(), day('2026-09-23', 300, 3, false)], { sourceScope: 'combined' });
  const b = history('b', structuredClone(a.daily), { sourceScope: 'combined' });
  const actual = tokens(historyForDisplay([a, b], [usage('a'), usage('b')], now));
  assert.equal(actual, 630, 'An already-combined 630-token upstream view must not be reported as 1260');
});

test('N1 offline Mac keeps historical accounting intact', () => {
  const offline = history('offline-mac', shared());
  const actual = historyForDisplay([offline], [], now);
  assert.equal(actual.length, 1);
  assert.equal(tokens(actual), 330, 'Offline Mac history must not be discarded');
});

test('N2 clock advance handles calendar window correctly without mutating stored history', () => {
  const h = history('a', shared());
  const futureNow = now + 7 * 86400000;
  const actual = historyForDisplay([h], [usage('a')], futureNow);
  assert.equal(actual.length, 1);
  // After 7 days, shared days (Sep 20-22) fall out of a 7d window centered at Sep 30
  assert.equal(summarizeHistory(actual[0], '7d', new Date(futureNow)).tokens, 0);
  // But they remain in 30d window
  assert.equal(summarizeHistory(actual[0], '30d', new Date(futureNow)).tokens, 330);
});

test('N3 sparse dates are preserved accurately', () => {
  const sparse = [day('2026-09-01', 50, 0.5), day('2026-09-15', 75, 0.75), day('2026-09-22', 100, 1)];
  const h = history('a', sparse);
  const actual = historyForDisplay([h], [usage('a')], now);
  assert.equal(actual[0].daily.length, 3);
  assert.equal(summarizeHistory(actual[0], '30d', new Date(now)).tokens, 225);
});

test('N4 unverified distinct devices without lineage remain additive and separate', () => {
  const a = history('mac-1', shared());
  const b = history('mac-2', shared());
  const actual = historyForDisplay([a, b], [usage('mac-1'), usage('mac-2')], now);
  assert.equal(actual.length, 2, 'Unrelated devices must not be collapsed');
  assert.equal(tokens(actual), 660, 'Both devices contribute to total');
});

test('N5 multi-Mac Cursor: same account-wide Cursor history observed by two collectors counts once', () => {
  const a = history('mac-1', shared(), {
    providerId: 'cursor',
    sourceScope: 'account-wide',
    sourceId: 'cursor:account-wide',
    sourceRevision: '2026-09-23T01:00:00.000Z',
  });
  const b = history('mac-2', shared(), {
    providerId: 'cursor',
    sourceScope: 'account-wide',
    sourceId: 'cursor:account-wide',
    sourceRevision: '2026-09-23T01:00:00.000Z',
    syncedAt: iso(now - 10_000),
  });
  const actual = historyForDisplay([a, b], [usage('mac-1'), usage('mac-2')], now);
  assert.equal(actual.length, 1, 'Account-wide Cursor history must not double-count across collectors');
  assert.equal(tokens(actual), 330, 'Single account-wide total must be preserved');
});

test('N6 two independent Codex device-local histories with identical fetchedAt remain additive', () => {
  const fetchedAt = '2026-09-23T01:00:00.000Z';
  const a = history('mac-1', [day('2026-09-23', 200, 2, false)], {
    providerId: 'codex',
    sourceScope: 'device-local',
    sourceId: 'codex:device-local:mac-1',
    sourceRevision: fetchedAt,
  });
  const b = history('mac-2', [day('2026-09-23', 100, 1, false)], {
    providerId: 'codex',
    sourceScope: 'device-local',
    sourceId: 'codex:device-local:mac-2',
    sourceRevision: fetchedAt,
  });
  const actual = historyForDisplay([a, b], [usage('mac-1'), usage('mac-2')], now);
  assert.equal(actual.length, 2, 'Independent device-local histories must not collapse');
  assert.equal(tokens(actual), 300, 'Both independent device usages must be counted');
});

test('N7 unverified lineage must never cause historical accounting deletion or folding', () => {
  const older = history('old-mac', shared());
  const current = history('current-mac', shared(), {
    lineage: {
      predecessorDeviceIds: ['old-mac'],
      unverified: true,
    },
  });
  const actual = historyForDisplay([older, current], [usage('current-mac')], now);
  assert.equal(actual.length, 2, 'Unverified lineage must not fold history');
  assert.equal(tokens(actual), 660, 'Both devices remain additive');
});

test('N8 combined covering mac-a + mac-b counts once and independent mac-c remains additive', () => {
  const combined = history('mac-a', [...shared(), day('2026-09-23', 500, 5, false)], {
    providerId: 'claude',
    sourceScope: 'combined',
    coveredDeviceIds: ['mac-a', 'mac-b'],
  });
  const subsumedB = history('mac-b', [day('2026-09-23', 200, 2, false)], {
    providerId: 'claude',
    sourceScope: 'device-local',
  });
  const independentC = history('mac-c', [day('2026-09-23', 100, 1, false)], {
    providerId: 'claude',
    sourceScope: 'device-local',
  });
  const actual = historyForDisplay([combined, subsumedB, independentC], [], now);
  assert.equal(actual.length, 2, 'Combined cohort and independent local remain');
  assert.equal(tokens(actual), 830 + 100, 'Combined counts once and local mac-c is additive');
});

test('N9 combined + unknown overlap surfaces uncertainty without silently dropping or double counting', () => {
  const combined = history('mac-a', shared(), {
    providerId: 'claude',
    sourceScope: 'combined',
    coveredDeviceIds: ['mac-a', 'mac-b'],
  });
  const unknown = history('mac-unknown', [day('2026-09-23', 100, 1, false)], {
    providerId: 'claude',
    sourceScope: 'unknown',
  });
  const actual = historyForDisplay([combined, unknown], [], now);
  assert.equal(actual.length, 2, 'Legacy unknown is never silently dropped');
  for (const snap of actual) {
    assert.equal(snap.uncertainCoverage, true);
    assert.equal(snap.hasConflict, true);
    assert.equal(snap.conflictReason, 'ambiguous_overlap');
    const summary = summarizeHistory(snap, '7d', new Date(now));
    assert.equal(summary.tokens, 0);
    assert.equal(summary.costComplete, false);
  }
});

test('N10 account-wide migration backfills non-overlapping older finalized days without double-counting', () => {
  const recentDays = [
    day('2026-09-21', 100, 1),
    day('2026-09-22', 100, 1),
    day('2026-09-23', 200, 2, false),
  ];
  const accountWide = history('mac-current', recentDays, {
    providerId: 'cursor',
    sourceScope: 'account-wide',
  });
  const legacyDays = [
    day('2026-09-18', 30, 0.3),
    day('2026-09-19', 40, 0.4),
    day('2026-09-20', 50, 0.5),
    day('2026-09-21', 999, 9.99),
  ];
  const legacyLocal = history('mac-legacy', legacyDays, {
    providerId: 'cursor',
    sourceScope: 'device-local',
    syncedAt: iso(now - 86_400_000),
  });
  const actual = historyForDisplay([accountWide, legacyLocal], [], now);
  assert.equal(actual.length, 1);
  const canonical = actual[0];
  const dates = canonical.daily.map((d) => d.date);
  assert.deepEqual(dates, ['2026-09-18', '2026-09-19', '2026-09-20', '2026-09-21', '2026-09-22', '2026-09-23']);
  assert.equal(tokens(actual), 520, 'Non-overlapping older days backfilled, overlapping date not double counted');
});

test('N11 same sourceId + sourceRevision conflict surfaces payload mismatch without double-counting', () => {
  const rev = '2026-09-23T01:00:00.000Z';
  const sourceId = 'codex:device-local:shared';
  const snapA = history('mac-1', [day('2026-09-23', 200, 2, false)], {
    providerId: 'codex',
    sourceId,
    sourceRevision: rev,
  });
  const snapB = history('mac-2', [day('2026-09-23', 300, 3, false)], {
    providerId: 'codex',
    sourceId,
    sourceRevision: rev,
  });
  const forward = historyForDisplay([snapA, snapB], [], now);
  const backward = historyForDisplay([snapB, snapA], [], now);
  assert.deepEqual(forward, backward, 'Conflict detection is invariant under arrival order');
  assert.equal(forward.length, 1);
  assert.equal(forward[0].hasConflict, true);
  assert.equal(forward[0].conflictReason, 'payload_mismatch');
  const summary = summarizeHistory(forward[0], '7d', new Date(now));
  assert.equal(summary.tokens, 0);
  assert.equal(summary.costComplete, false);
});
