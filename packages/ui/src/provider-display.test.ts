import { describe, expect, it } from 'vitest';
import type { UsageSnapshot } from '@94ai/core';
import { providerFamily, providerName, providerSort, resourceEntries } from './provider-display';
import { activeSources, isRetiredLegacySource } from './provider-display';

const base: UsageSnapshot = {
  schemaVersion: 1,
  userId: 'alice',
  deviceId: 'device-1',
  providerId: 'codex',
  fetchedAt: '2026-09-06T00:00:00.000Z',
  syncedAt: '2026-09-06T00:00:05.000Z',
  expiresAt: '2026-09-06T00:05:00.000Z',
  stale: false,
  resources: {},
};

describe('shared provider presentation', () => {
  it('maps account-scoped provider ids to their product family', () => {
    expect(providerFamily('codex@work')).toBe('codex');
    expect(providerFamily('antigravity@personal')).toBe('antigravity');
    expect(providerFamily('claude@work')).toBe('claude');
    expect(providerName({ ...base, providerId: 'claude@work' })).toBe('Claude Code');
  });

  it('keeps stable quota labels and excludes reset credits from quota rows', () => {
    const entries = resourceEntries({
      ...base,
      resources: {
        session: { kind: 'consumption', unit: 'percent', remaining: 51 },
        weekly: { kind: 'consumption', unit: 'percent', remaining: 48 },
        rateLimitResets: { kind: 'balance', unit: 'count', available: 3 },
      },
    });
    expect(entries.map((item) => [item.key, item.label])).toEqual([
      ['session', '5 小時額度'],
      ['weekly', '每週額度'],
    ]);
  });
  it('uses Traditional Chinese labels and stable order for OpenCode quota resources', () => {
    const entries = resourceEntries({
      ...base,
      providerId: 'opencode',
      resources: {
        monthly: { kind: 'consumption', unit: 'percent', remaining: 79 },
        session: { kind: 'consumption', unit: 'percent', remaining: 100 },
        weekly: { kind: 'consumption', unit: 'percent', remaining: 100 },
      },
    });
    expect(entries.map((item) => [item.key, item.label])).toEqual([
      ['session', '5 小時額度'],
      ['weekly', '每週額度'],
      ['monthly', '每月額度'],
    ]);
  });

  it('sorts guaranteed provider families before generic providers', () => {
    const snapshots = [
      { ...base, providerId: 'other' },
      { ...base, providerId: 'claude' },
      { ...base, providerId: 'antigravity' },
      { ...base, providerId: 'codex' },
    ];
    snapshots.sort(providerSort);
    expect(snapshots.map((item) => item.providerId)).toEqual(['codex', 'antigravity', 'claude', 'other']);
  });

  it('supports catalog display for all 11 verified OpenUsage families', () => {
    const families = [
      ['codex', 'Codex'],
      ['antigravity', 'Antigravity'],
      ['claude', 'Claude Code'],
      ['copilot', 'Copilot'],
      ['cursor', 'Cursor'],
      ['devin', 'Devin'],
      ['grok', 'Grok'],
      ['ollama', 'Ollama (Cloud)'],
      ['opencode', 'OpenCode'],
      ['openrouter', 'OpenRouter'],
      ['zai', 'Zai'],
    ] as const;

    for (const [family, label] of families) {
      expect(providerFamily(family)).toBe(family);
      expect(providerFamily(`${family}@custom-account`)).toBe(family);
      expect(providerName({ ...base, providerId: family })).toBe(label);
    }
    expect(providerFamily('custom-unknown-provider')).toBe('other');
    expect(providerName({ ...base, providerId: 'custom-unknown-provider' })).toBe('custom-unknown-provider');
  });
});

describe('retired legacy sources', () => {
  const now = new Date('2026-09-06T09:01:00.000Z');
  const base = {
    schemaVersion: 1 as const, userId: 'u', deviceId: 'd1', providerId: 'codex', fetchedAt: '2026-09-06T09:00:00.000Z',
    syncedAt: '2026-09-06T09:00:05.000Z', expiresAt: '2026-09-06T09:05:00.000Z', stale: false, resources: {},
  };
  const live = { ...base, providerId: 'codex.ou2.' + 'a'.repeat(32) };
  const stopped = { ...base, deviceId: 'old', fetchedAt: '2026-08-01T09:00:00.000Z', syncedAt: '2026-08-01T09:00:05.000Z', expiresAt: '2026-08-01T09:05:00.000Z' };
  it('retires only stale legacy sources whose family has a live account-scoped replacement', () => {
    expect(isRetiredLegacySource(stopped, [live, stopped], now)).toBe(true);
    expect(isRetiredLegacySource(stopped, [stopped], now)).toBe(false);
    expect(isRetiredLegacySource({ ...live, fetchedAt: '2026-08-01T09:00:00.000Z', syncedAt: '2026-08-01T09:00:05.000Z', expiresAt: '2026-08-01T09:05:00.000Z' }, [live, stopped], now)).toBe(false);
    const staleReplacement = { ...live, fetchedAt: '2026-08-03T09:00:00.000Z', syncedAt: '2026-08-03T09:00:05.000Z', expiresAt: '2026-08-03T09:05:00.000Z' };
    expect(isRetiredLegacySource(stopped, [staleReplacement, stopped], now)).toBe(false);
    expect(isRetiredLegacySource(base, [live, base], now)).toBe(false);
    expect(activeSources([live, stopped, base], now)).toEqual([live, base]);
  });
});
