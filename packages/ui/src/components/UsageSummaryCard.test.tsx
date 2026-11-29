import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { UsageHistorySnapshot, UsageSnapshot } from '@94ai/core';
import { UsageSummaryCard } from './UsageSummaryCard';

function history(deviceId: string, syncedAt: string, dailyTokens: number, currentDayTokens = dailyTokens, replacedDeviceId?: string): UsageHistorySnapshot {
  const daily = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(2026, 7, 31 + index, 12);
    const tokens = index < 6 ? dailyTokens : currentDayTokens;
    return {
      date: `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`,
      tokens,
      estimatedCostUsd: tokens / 1_000_000,
      finalized: index < 6,
    };
  });
  return {
    schemaVersion: 1,
    userId: 'alice',
    deviceId,
    providerId: 'codex',
    syncedAt,
    currency: 'USD',
    periods: {},
    daily,
    ...(replacedDeviceId ? { replacedDeviceId } : {}),
  };
}

function usage(deviceId: string): UsageSnapshot {
  return {
    schemaVersion: 1,
    userId: 'alice',
    deviceId,
    providerId: 'codex',
    fetchedAt: '2026-09-06T09:59:00.000Z',
    syncedAt: '2026-09-06T09:59:05.000Z',
    expiresAt: '2026-09-06T10:04:00.000Z',
    stale: false,
    resources: {},
  };
}

describe('UsageSummaryCard', () => {
  it('does not double-count a stale replacement device', () => {
    render(
      <UsageSummaryCard
        items={[
          history('device-old', '2026-09-06T01:00:00.000Z', 2_000_000, 1_000_000),
          history('device-new', '2026-09-06T03:00:00.000Z', 2_000_000, 2_000_000, 'device-old'),
        ]}
        usageItems={[usage('device-new')]}
        now={new Date('2026-09-06T10:00:00.000Z')}
        onOpen={vi.fn()}
      />,
    );

    expect(screen.getByRole('region', { name: '近 7 天 AI 使用' })).toHaveTextContent('14.00M');
    expect(screen.getByRole('region', { name: '近 7 天 AI 使用' })).not.toHaveTextContent('27.00M');
  });

  it('adds machine-local history from two currently active Macs', () => {
    render(
      <UsageSummaryCard
        items={[
          history('device-a', '2026-09-06T03:00:00.000Z', 1_000_000),
          history('device-b', '2026-09-06T03:00:00.000Z', 2_000_000),
        ]}
        usageItems={[usage('device-a'), usage('device-b')]}
        now={new Date('2026-09-06T10:00:00.000Z')}
        onOpen={vi.fn()}
      />,
    );

    expect(screen.getByRole('region', { name: '近 7 天 AI 使用' })).toHaveTextContent('21.00M');
  });

  it('surfaces visible warning on payload_mismatch without counting false totals', () => {
    const conflictedSnap: UsageHistorySnapshot = {
      schemaVersion: 1,
      userId: 'alice',
      deviceId: 'device-a',
      providerId: 'codex',
      syncedAt: '2026-09-06T10:00:00.000Z',
      currency: 'USD',
      periods: {},
      daily: [],
      hasConflict: true,
      conflictReason: 'payload_mismatch',
    };

    render(
      <UsageSummaryCard
        items={[conflictedSnap]}
        now={new Date('2026-09-06T10:00:00.000Z')}
        onOpen={vi.fn()}
      />,
    );

    const card = screen.getByRole('region', { name: '近 7 天 AI 使用' });
    expect(card).toHaveTextContent('0 tokens');
    expect(screen.getByRole('status', { name: '資料衝突警告' })).toHaveTextContent(/歷史資料存在版本衝突/);
  });

  it('surfaces visible warning on ambiguous_overlap without counting false totals', () => {
    const uncertainSnap: UsageHistorySnapshot = {
      schemaVersion: 1,
      userId: 'alice',
      deviceId: 'device-a',
      providerId: 'claude',
      syncedAt: '2026-09-06T10:00:00.000Z',
      currency: 'USD',
      periods: {},
      daily: [],
      hasConflict: true,
      uncertainCoverage: true,
      conflictReason: 'ambiguous_overlap',
    };

    render(
      <UsageSummaryCard
        items={[uncertainSnap]}
        now={new Date('2026-09-06T10:00:00.000Z')}
        onOpen={vi.fn()}
      />,
    );

    const card = screen.getByRole('region', { name: '近 7 天 AI 使用' });
    expect(card).toHaveTextContent('0 tokens');
    expect(screen.getByRole('status', { name: '資料衝突警告' })).toHaveTextContent(/涵蓋範圍未明/);
  });
});
