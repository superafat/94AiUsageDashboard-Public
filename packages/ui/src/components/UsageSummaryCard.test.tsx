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
  it('distinguishes missing history from a recorded zero', () => {
    const now = new Date('2026-09-06T10:00:00.000Z');
    const { rerender } = render(<UsageSummaryCard items={[]} now={now} onOpen={vi.fn()} />);
    const card = screen.getByRole('region', { name: '近 7 天 AI 使用' });
    expect(card).toHaveTextContent('尚無歷史資料');
    expect(card).not.toHaveTextContent('0 tokens');
    rerender(<UsageSummaryCard items={[history('device-a', now.toISOString(), 0)]} now={now} onOpen={vi.fn()} />);
    expect(card).toHaveTextContent('0 tokens');
  });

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

  it('retains confirmed history when a successor only has a partial scan', () => {
    const older = history('device-old', '2026-09-06T01:00:00.000Z', 1_000_000);
    const partial = {
      ...history('device-new', '2026-09-06T03:00:00.000Z', 2_000_000, 2_000_000, older.deviceId),
      sourceRevision: 'local-codex-v1-partial',
    };
    render(<UsageSummaryCard items={[older, partial]} now={new Date('2026-09-06T10:00:00.000Z')} onOpen={vi.fn()} />);
    expect(screen.getByRole('region', { name: '近 7 天 AI 使用' })).toHaveTextContent('7.00M');
    expect(screen.getByRole('status')).toHaveTextContent('部分歷史資料仍在讀取');
  });

  it('counts a snapshot with per-day partial or conflict markers and says the history is not complete', () => {
    const now = new Date('2026-09-06T10:00:00.000Z');
    const base = history('device-a', now.toISOString(), 1_000_000);
    const marked: UsageHistorySnapshot = { ...base, sourceRevision: 'local-codex-v1', daily: base.daily.map((day, index) => index === 2
      ? { date: day.date, tokens: day.tokens, finalized: false, completeness: 'partial', completenessReason: 'source_incomplete' }
      : day) };
    const { rerender } = render(<UsageSummaryCard items={[base]} now={now} onOpen={vi.fn()} />);
    expect(screen.queryByRole('status')).toBeNull();
    rerender(<UsageSummaryCard items={[marked]} now={now} onOpen={vi.fn()} />);
    const card = screen.getByRole('region', { name: '近 7 天 AI 使用' });
    expect(card).toHaveTextContent('7.00M');
    expect(card).toHaveTextContent('費用資料累積中');
    expect(screen.getByRole('status')).toHaveTextContent('部分日期資料未完成確認');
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
    expect(card).toHaveTextContent('尚無歷史資料');
    expect(screen.getByRole('status', { name: '資料衝突警告' })).toHaveTextContent(/歷史資料存在版本衝突/);
  });

  it('counts dates reported by one device and announces ambiguous_overlap dates excluded from the totals', () => {
    const now = new Date('2026-09-06T10:00:00.000Z');
    const local = { ...history('device-a', '2026-09-06T09:00:00.000Z', 1_000_000), sourceScope: 'device-local' as const };
    const base = history('device-b', now.toISOString(), 5_000_000);
    // Combined doc without declared coverage overlapping the last two dates of the device-local doc.
    const combined: UsageHistorySnapshot = { ...base, sourceScope: 'combined', daily: base.daily.slice(-2) };

    render(<UsageSummaryCard items={[local, combined]} now={now} onOpen={vi.fn()} />);

    const card = screen.getByRole('region', { name: '近 7 天 AI 使用' });
    // Five dates only device-a reported (1M each); the two shared dates count from neither device.
    expect(card).toHaveTextContent('5.00M');
    expect(screen.getByRole('status', { name: '部分日期不計入統計' }))
      .toHaveTextContent('有 2 天的資料同時來自多台無法確認關係的裝置，這些日期不計入統計，其餘日期照常顯示。');
    expect(screen.queryByRole('status', { name: '資料衝突警告' })).not.toBeInTheDocument();
  });

  it('announces carried days excluded from the totals', () => {
    const now = new Date('2026-09-06T10:00:00.000Z');
    const base = history('device-a', now.toISOString(), 1_000_000);
    const carried: UsageHistorySnapshot = { ...base, sourceRevision: 'local-codex-v1', daily: base.daily.map((day, index) => index === 0
      ? { date: day.date, tokens: day.tokens, finalized: true, completeness: 'unverified', completenessReason: 'source_changed', carriedFrom: 'b'.repeat(32) }
      : day) };
    render(<UsageSummaryCard items={[carried]} now={now} onOpen={vi.fn()} />);
    expect(screen.getByRole('status')).toHaveTextContent('部分日期資料未完成確認');
  });
});
