import type { AppLocation } from '@94ai/client';
import { isSnapshotStale, PROVIDER_CATALOG, resolveResetCredits, type UsageHistorySnapshot, type UsageSnapshot } from '@94ai/core';
import { BeeMascot } from '../components/BeeMascot';
import { ProviderSummaryCard } from '../components/ProviderSummaryCard';
import { UsageSummaryCard } from '../components/UsageSummaryCard';
import { accountLabel, isRetiredLegacySource, providerFamily, providerSort } from '../provider-display';

export interface DashboardScreenProps {
  userName: string;
  items: UsageSnapshot[];
  historyItems: UsageHistorySnapshot[];
  now: Date;
  offline: boolean;
  loading?: boolean;
  readError?: string | undefined;
  hasStale?: boolean;
  macSyncStale?: boolean;
  historyUnavailable?: boolean;
  onNavigate: (location: AppLocation) => void;
  isFamilyEnabled?: (family: string) => boolean;
}

export function DashboardScreen({ userName, items, historyItems, now, offline, loading, readError, hasStale, macSyncStale, historyUnavailable, onNavigate, isFamilyEnabled }: DashboardScreenProps) {
  const isEnabled = isFamilyEnabled ?? ((family: string) => ['codex', 'antigravity', 'claude'].includes(family));
  const enabled = [...items].filter((item) => isEnabled(providerFamily(item.providerId))).sort(providerSort);
  const retired = enabled.filter((item) => isRetiredLegacySource(item, enabled, now));
  const providers = enabled.filter((item) => !retired.includes(item));
  const codex = providers.filter((item) => providerFamily(item.providerId) === 'codex');
  const singleCodex = codex.length === 1 ? codex[0] : undefined;
  const observedReset = singleCodex?.resources.rateLimitResets;
  const reset = observedReset?.kind === 'balance' ? observedReset : undefined;
  const staleReset = Boolean(reset && singleCodex && isSnapshotStale(singleCodex, now));
  const resolvedReset = resolveResetCredits(reset, now);
  const resetCount = resolvedReset.availableCount;
  const expected = PROVIDER_CATALOG
    .filter((entry) => isEnabled(entry.family))
    .map((entry) => ({ id: entry.family, label: entry.name }));
  const missing = expected.filter((entry) => !providers.some((item) => providerFamily(item.providerId) === entry.id));
  const latest = providers.reduce<string | undefined>((value, item) => !value || item.fetchedAt > value ? item.fetchedAt : value, undefined);
  const latestLabel = latest ? new Date(latest).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : undefined;
  const initial = userName.trim().slice(0, 1).toUpperCase() || 'AI';
  return <section className="home-screen">
    <header className="home-header"><div><div className="home-header__brand"><BeeMascot size={28} /><h1>蜂神榜 Ai 額度儀表板</h1></div><p>掌握使用情況，讓 AI 陪你走得更遠</p></div><button type="button" className="profile-avatar" aria-label={`帳號 ${userName}`} onClick={() => onNavigate({ route: 'settings' })}>{initial}</button></header>
    <button type="button" className="inspiration-card" onClick={() => onNavigate({ route: 'usage' })}><span className="leaf-mark" aria-hidden="true"><i /><i /></span><span><strong>善用 AI，創造更多可能</strong><small>合理分配 · 持續前進</small></span><b aria-hidden="true">›</b></button>
    {offline ? <div className="home-alert" role="alert"><strong>目前離線</strong><span>顯示最近取得的資料，恢復連線後會自動更新。</span></div> : null}
    {macSyncStale ? <div className="home-alert" role="alert"><strong>Mac 同步可能已中斷</strong><span>目前顯示最近一次同步的資料。請確認 Mac 已開機且背景同步正在運作。</span></div> : null}
    {hasStale && !macSyncStale ? <div className="home-alert" role="alert"><strong>部分來源資料較舊</strong><span>有些來源尚未更新到最新時間，先顯示最近一次成功取得的資料。</span></div> : null}
    {readError ? <div className="home-alert home-alert--danger" role="alert"><strong>額度暫時無法讀取</strong><span>目前可用的資料仍可查看。請確認網路連線後再試一次。</span></div> : null}
    <section className="home-section"><div className="home-section__heading"><div><p>額度總覽</p><h2>額度使用情況</h2></div><span>{latestLabel ? `觀測 ${latestLabel}` : '等待同步'}</span></div>
      {providers.some((item) => accountLabel(item, providers) !== undefined) ? <p className="empty-inline">帳號按 Mac 分開顯示。若同一帳號出現在不同 Mac，請逐筆查看額度。</p> : null}
      {loading ? <div className="state-card">正在讀取額度…</div> : providers.length ? <><div className="provider-summary-grid">{providers.map((item) => <ProviderSummaryCard key={`${item.deviceId}:${item.providerId}`} snapshot={item} label={accountLabel(item, providers)} now={now} onOpen={() => onNavigate({ route: 'provider', providerId: item.providerId, deviceId: item.deviceId })} />)}</div>{retired.length ? <details className="retired-sources" role="group" aria-label="已停止更新的舊版來源"><summary>已停止更新的舊版來源（{retired.length}）</summary><p className="empty-inline">OpenUsage 升級後改用新版帳號同步。這些是升級前最後一次觀測的資料，已不再更新，也不列入過期提醒；資料保留未刪除。</p><div className="provider-summary-grid">{retired.map((item) => <ProviderSummaryCard key={`${item.deviceId}:${item.providerId}`} snapshot={item} label={accountLabel(item, enabled)} now={now} onOpen={() => onNavigate({ route: 'provider', providerId: item.providerId, deviceId: item.deviceId })} />)}</div></details> : null}{missing.length ? <div className="missing-provider-grid">{missing.map((entry) => <section className="missing-provider-card" aria-label={`${entry.label} 尚未連接`} key={entry.id}><span className="provider-icon" data-family={entry.id} aria-hidden="true"><span /></span><div><strong>{entry.label}</strong><p>尚未收到可用的額度資料。請在 Mac 開啟 OpenUsage，確認帳號已連接。若剛更新 OpenUsage，可能需要重新連接帳號。</p></div></section>)}</div> : null}</> : <div className="state-card"><strong>目前沒有可顯示的額度資料</strong><p>確認 Mac 同步程式與資料來源正常後會自動出現。</p></div>}
    </section>
    {historyUnavailable ? <div className="home-alert" role="status"><strong>歷史 Token 統計暫時無法讀取</strong><span>目前可用的額度資料仍可查看。</span></div> : null}
    <UsageSummaryCard items={historyItems} usageItems={providers} now={now} onOpen={() => onNavigate({ route: 'usage' })} />
    <section className="reset-teaser"><div className="reset-teaser__icon" aria-hidden="true">↻</div><div><span>Codex 重置券</span><strong>{staleReset ? '資料較舊' : reset ? (resolvedReset.total === 0 ? '0 張可用' : resolvedReset.availableCount > 0 ? `${resetCount} 張可用` : (resolvedReset.expiredCount > 0 ? '0 張可用（已過期）' : `${resetCount} 張可用`)) : codex.length > 1 ? '依帳號查看' : '尚無資料'}</strong><small>{(() => {
      const nextAvailable = resolvedReset.items.find((i) => i.status === 'available')?.expiry;
      if (nextAvailable) return `最近到期 ${new Date(nextAvailable).toLocaleDateString('zh-TW')}`;
      const firstExpired = resolvedReset.items.find((i) => i.status === 'expired')?.expiry;
      if (firstExpired) return `已於 ${new Date(firstExpired).toLocaleDateString('zh-TW')} 到期`;
      return '到期資料依來源提供';
    })()}</small></div><button type="button" className="round-arrow" aria-label="查看重置額度" onClick={() => onNavigate({ route: 'resets' })}>›</button></section>
    <p className="home-privacy-note">服務憑證留在你的 Mac；雲端只同步必要的額度與使用統計。</p>
  </section>;
}
