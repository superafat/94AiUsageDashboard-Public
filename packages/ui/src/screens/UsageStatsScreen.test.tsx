import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { UsageHistorySnapshot, UsageSnapshot } from '@94ai/core';
import { UsageStatsScreen } from './UsageStatsScreen';

function history(providerId: string, completeCost: boolean): UsageHistorySnapshot {
  const daily = Array.from({ length: 31 }, (_, index) => {
    const date = new Date(2026, 7, 7 + index, 12);
    const tokens = (index + 1) * 1_000_000;
    return {
      date: `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`,
      tokens,
      ...(completeCost ? { estimatedCostUsd: index + 1 } : index >= 29 ? { estimatedCostUsd: index + 1 } : {}),
      finalized: index < 30,
    };
  });
  return {
    schemaVersion: 1, userId: 'alice', deviceId: 'device-1', providerId,
    syncedAt: '2026-09-06T02:00:00.000Z', currency: 'USD', daily,
    periods: {
      today: { tokens: 31_000_000, estimatedCostUsd: 31 },
      yesterday: { tokens: 30_000_000, estimatedCostUsd: 30 },
      last30Days: { tokens: 495_000_000, estimatedCostUsd: 495 },
    },
  };
}

function usage(providerId: string, deviceId: string): UsageSnapshot {
  return {
    schemaVersion: 1,
    userId: 'alice',
    deviceId,
    providerId,
    fetchedAt: '2026-09-06T09:59:00.000Z',
    syncedAt: '2026-09-06T09:59:05.000Z',
    expiresAt: '2026-09-06T10:04:00.000Z',
    stale: false,
    resources: {},
  };
}

describe('UsageStatsScreen', () => {
  it('describes partial source coverage and excludes it from exact totals and trends', () => {
    const partial = { ...history('codex', true), sourceRevision: 'local-codex-v1-partial' };
    render(<UsageStatsScreen items={[partial]} now={new Date('2026-09-06T10:00:00.000Z')} />);
    expect(screen.getByRole('status', { name: '部分歷史資料仍在讀取' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Token 使用量' })).toHaveTextContent('資料未取得');
    expect(screen.queryByRole('img', { name: /每日 Token 使用趨勢/ })).not.toBeInTheDocument();
  });

  it('tells the user when days carried from a previous source are excluded from totals', () => {
    const now = new Date('2026-09-06T10:00:00.000Z');
    const plain = history('codex', true);
    const carried: UsageHistorySnapshot = { ...plain, daily: plain.daily.map((day, index) => index < 10
      ? { ...day, completeness: 'unverified', completenessReason: 'source_changed', carriedFrom: 'a'.repeat(32) }
      : day) };
    render(<UsageStatsScreen items={[carried]} now={now} />);
    expect(screen.getByRole('status', { name: '部分日期資料未完成確認' })).toBeInTheDocument();
  });

  it('keeps per-day partial or conflicting history in the statistics and labels those dates as unconfirmed', () => {
    const now = new Date('2026-09-06T10:00:00.000Z');
    const plain = history('codex', true);
    const { rerender } = render(<UsageStatsScreen items={[plain]} now={now} />);
    expect(screen.queryByRole('status', { name: '部分日期資料未完成確認' })).toBeNull();
    const marked: UsageHistorySnapshot = { ...plain, daily: plain.daily.map((day, index) => index === 28
      ? { ...day, completeness: 'conflict', completenessReason: 'legacy_native_mismatch',
        conflict: { nativeTokens: 1, nativeSourceRevision: 'local-codex-v1' } }
      : day) };
    rerender(<UsageStatsScreen items={[marked]} now={now} />);
    expect(screen.getByRole('status', { name: '部分日期資料未完成確認' })).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: '部分歷史資料仍在讀取' })).toBeNull();
  });

  it('switches day, 7-day and 30-day summaries without inventing incomplete cost', () => {
    render(<UsageStatsScreen items={[history('codex', true), history('antigravity', false)]} now={new Date('2026-09-06T10:00:00.000Z')} />);
    expect(screen.getByRole('heading', { name: '使用統計' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '近 7 天' })).toHaveAttribute('data-active', 'true');
    const pendingCost = screen.getByRole('region', { name: '估算 API 等值費用' });
    expect(within(pendingCost).getByText('費用資料累積中')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '近 30 天' }));
    const costCard = screen.getByRole('region', { name: '估算 API 等值費用' });
    expect(within(costCard).getByText(/US\$/)).toBeInTheDocument();
    expect(screen.queryByText(/實際花費|帳單|已扣款/)).not.toBeInTheDocument();
  });

  it('provides exactly 5 period selectors: 1d, 7d, 30d, 90d, 180d', () => {
    render(<UsageStatsScreen items={[history('codex', true)]} now={new Date('2026-09-06T10:00:00.000Z')} />);
    const buttons = screen.getAllByRole('button').filter((btn) =>
      ['今日', '近 7 天', '近 30 天', '近 90 天', '近 180 天'].includes(btn.textContent ?? '')
    );
    expect(buttons).toHaveLength(5);
    expect(screen.getByRole('button', { name: '近 90 天' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '近 180 天' })).toBeInTheDocument();
  });

  it('truthfully indicates partial available range when selected 90d or 180d with shorter history', () => {
    render(<UsageStatsScreen items={[history('codex', true)]} now={new Date('2026-09-06T10:00:00.000Z')} />);
    fireEvent.click(screen.getByRole('button', { name: '近 90 天' }));
    const notice = screen.getByRole('status', { name: /資料涵蓋範圍|歷史資料涵蓋範圍/ });
    expect(notice).toBeInTheDocument();
    expect(notice).toHaveTextContent(/31/);

    fireEvent.click(screen.getByRole('button', { name: '近 180 天' }));
    expect(notice).toHaveTextContent(/31/);
    expect(notice).not.toHaveTextContent(/已完整收錄 180 天/);
  });

  it('renders provider history as separate truthful breakdowns', () => {
    render(<UsageStatsScreen items={[history('codex', true), history('antigravity', true)]} now={new Date('2026-09-06T10:00:00.000Z')} />);
    expect(screen.getAllByText('Codex').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('Antigravity').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('img', { name: /每日 Token 使用趨勢/ })).toBeInTheDocument();
  });

  it('coalesces a replacement device only when finalized history proves the same source', () => {
    const newestDaily = Array.from({ length: 7 }, (_, index) => {
      const date = new Date(2026, 7, 31 + index, 12);
      return {
        date: `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`,
        tokens: 2_000_000,
        estimatedCostUsd: 2,
        finalized: index < 6,
      };
    });
    const olderDaily = newestDaily.map((item, index) => index < 6
      ? item
      : { ...item, tokens: 1_000_000, estimatedCostUsd: 1 });
    const older: UsageHistorySnapshot = {
      schemaVersion: 1, userId: 'alice', deviceId: 'device-old', providerId: 'codex',
      syncedAt: '2026-09-06T01:00:00.000Z', currency: 'USD', periods: {}, daily: olderDaily,
    };
    const newest: UsageHistorySnapshot = {
      ...older,
      deviceId: 'device-new',
      replacedDeviceId: 'device-old',
      syncedAt: '2026-09-06T03:00:00.000Z',
      daily: newestDaily,
    };

    const { container } = render(<UsageStatsScreen items={[older, newest]} usageItems={[usage('codex', 'device-new')]} now={new Date('2026-09-06T10:00:00.000Z')} />);

    expect(container.querySelectorAll('.history-provider-card')).toHaveLength(1);
    const tokenCard = screen.getByRole('region', { name: 'Token 使用量' });
    expect(within(tokenCard).getByText('14.00M')).toBeInTheDocument();
    expect(tokenCard).not.toHaveTextContent('27.00M');
    expect(screen.getByRole('img', { name: /每日 Token 使用趨勢，共 14\.0M tokens/ })).toBeInTheDocument();
  });

  it('keeps two currently active Macs separate and sums their machine-local history', () => {
    const macA = { ...history('codex', true), deviceId: 'device-a', daily: history('codex', true).daily.map((day) => ({ ...day, tokens: 1_000_000, estimatedCostUsd: 1 })) };
    const macB = { ...history('codex', true), deviceId: 'device-b', daily: history('codex', true).daily.map((day) => ({ ...day, tokens: 2_000_000, estimatedCostUsd: 2 })) };

    const { container } = render(
      <UsageStatsScreen
        items={[macA, macB]}
        usageItems={[usage('codex', 'device-a'), usage('codex', 'device-b')]}
        now={new Date('2026-09-06T10:00:00.000Z')}
      />,
    );

    expect(container.querySelectorAll('.history-provider-card')).toHaveLength(2);
    expect(screen.getAllByText('Codex · Mac 1').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('Codex · Mac 2').length).toBeGreaterThanOrEqual(1);
    const tokenCard = screen.getByRole('region', { name: 'Token 使用量' });
    expect(within(tokenCard).getByText('21.00M')).toBeInTheDocument();
  });

  it('keeps account-scoped provider histories separate and labels them distinctly', () => {
    const personal = { ...history('codex@personal', true), deviceId: 'device-a' };
    const work = { ...history('codex@work', true), deviceId: 'device-b' };

    const { container } = render(<UsageStatsScreen items={[personal, work]} now={new Date('2026-09-06T10:00:00.000Z')} />);

    expect(container.querySelectorAll('.history-provider-card')).toHaveLength(2);
    expect(screen.getAllByText('Codex · personal').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('Codex · work').length).toBeGreaterThanOrEqual(1);
  });

  it('truthfully formats sparse non-consecutive dates notice without implying consecutive days', () => {
    const sparseSnapshot: UsageHistorySnapshot = {
      schemaVersion: 1, userId: 'alice', deviceId: 'device-1', providerId: 'codex',
      syncedAt: '2026-09-06T02:00:00.000Z', currency: 'USD',
      periods: {},
      daily: [
        { date: '2026-07-01', tokens: 1000, finalized: true },
        { date: '2026-08-15', tokens: 2000, finalized: true },
        { date: '2026-09-06', tokens: 3000, finalized: false },
      ],
    };
    render(<UsageStatsScreen items={[sparseSnapshot]} now={new Date('2026-09-06T10:00:00.000Z')} />);
    fireEvent.click(screen.getByRole('button', { name: '近 90 天' }));
    const notice = screen.getByRole('status', { name: /資料涵蓋範圍|歷史資料涵蓋範圍/ });
    expect(notice).toBeInTheDocument();
    expect(notice).not.toHaveTextContent(/涵蓋近 3 天|近 3 天/);
    expect(notice).toHaveTextContent(/實際有資料的 3 個日期|實際有資料共 3 天|實際記錄 3 個資料日期|實際涵蓋 3 個有資料日期/);
    expect(notice).toHaveTextContent(/2026\/07\/01/);
    expect(notice).toHaveTextContent(/2026\/09\/06/);
    expect(notice).toHaveTextContent(/不捏造歷史/);
  });

  it('surfaces visible alert on payload_mismatch and excludes conflicted tokens from statistics', () => {
    const validSnap = history('codex', true);
    const conflictedSnap: UsageHistorySnapshot = {
      schemaVersion: 1,
      userId: 'alice',
      deviceId: 'device-conflict',
      providerId: 'antigravity',
      syncedAt: '2026-09-06T10:00:00.000Z',
      currency: 'USD',
      periods: {},
      daily: [
        { date: '2026-09-06', tokens: 99_000_000, estimatedCostUsd: 99, finalized: true },
      ],
      hasConflict: true,
      conflictReason: 'payload_mismatch',
    };

    const { container } = render(
      <UsageStatsScreen
        items={[validSnap, conflictedSnap]}
        now={new Date('2026-09-06T10:00:00.000Z')}
      />,
    );

    const alert = screen.getByRole('alert', { name: '資料衝突警告' });
    expect(alert).toHaveTextContent(/payload_mismatch/);
    expect(alert).toHaveTextContent(/衝突來源已閉合保護/);

    expect(container.querySelector('.history-provider-card--conflict')).toBeInTheDocument();
    expect(screen.getByText('⚠️ 資料衝突 (payload_mismatch)')).toBeInTheDocument();
    expect(screen.getByText('暫不計入統計')).toBeInTheDocument();

    const tokenCard = screen.getByRole('region', { name: 'Token 使用量' });
    expect(tokenCard).not.toHaveTextContent('99.0M');
    expect(within(tokenCard).getByText('196.0M')).toBeInTheDocument();
  });

  it('announces ambiguous_overlap dates as a status notice and counts each shared date from no device', () => {
    const validSnap = history('codex', true);
    // A combined doc without declared coverage from another Mac, reporting a date device-1 also reported.
    const overlappingSnap: UsageHistorySnapshot = {
      schemaVersion: 1,
      userId: 'alice',
      deviceId: 'device-uncertain',
      providerId: 'codex',
      syncedAt: '2026-09-06T10:00:00.000Z',
      currency: 'USD',
      sourceScope: 'combined',
      periods: {},
      daily: [
        { date: '2026-09-06', tokens: 50_000_000, estimatedCostUsd: 50, finalized: true },
      ],
    };

    const { container } = render(
      <UsageStatsScreen
        items={[validSnap, overlappingSnap]}
        now={new Date('2026-09-06T10:00:00.000Z')}
      />,
    );

    expect(screen.getByRole('status', { name: '部分日期不計入統計' }))
      .toHaveTextContent('有 1 天的資料同時來自多台無法確認關係的裝置，這些日期不計入統計，其餘日期照常顯示。');
    expect(screen.queryByRole('alert', { name: '資料衝突警告' })).not.toBeInTheDocument();
    expect(container.querySelector('.history-provider-card--conflict')).not.toBeInTheDocument();
    expect(screen.queryByText('暫不計入統計')).not.toBeInTheDocument();

    // 7d = 08-31..09-06 from device-1 (25M..31M) minus the shared 09-06 (31M from device-1, 50M from the other Mac).
    const tokenCard = screen.getByRole('region', { name: 'Token 使用量' });
    expect(within(tokenCard).getByText('165.0M')).toBeInTheDocument();
  });

  it('pre-conflicted snapshot with non-empty daily rows contributes neither totals nor trend chart data', () => {
    const conflictedWithDaily: UsageHistorySnapshot = {
      schemaVersion: 1,
      userId: 'alice',
      deviceId: 'device-conflict',
      providerId: 'codex',
      syncedAt: '2026-09-06T10:00:00.000Z',
      currency: 'USD',
      periods: {},
      daily: [
        { date: '2026-09-05', tokens: 88_000_000, estimatedCostUsd: 88, finalized: true },
        { date: '2026-09-06', tokens: 99_000_000, estimatedCostUsd: 99, finalized: false },
      ],
      hasConflict: true,
      conflictReason: 'payload_mismatch',
    };

    render(
      <UsageStatsScreen
        items={[conflictedWithDaily]}
        now={new Date('2026-09-06T10:00:00.000Z')}
      />,
    );

    // Unconfirmed history must not appear as a measured zero.
    const tokenCard = screen.getByRole('region', { name: 'Token 使用量' });
    expect(tokenCard).toHaveTextContent('資料未取得');
    expect(tokenCard).not.toHaveTextContent('88');
    expect(tokenCard).not.toHaveTextContent('99');
    expect(tokenCard).not.toHaveTextContent('187');

    // Trend chart must NOT contain conflicted tokens or points
    // When all items are conflicted, trend has length 0 and renders '尚無歷史資料'
    expect(screen.getByText('尚無歷史資料')).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: /每日 Token 使用趨勢/ })).not.toBeInTheDocument();
  });
});


