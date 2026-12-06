import { useEffect, useMemo, useRef, useState } from 'react';
import type { PushProducerRecord, UsageSnapshot } from '@94ai/core';
import { isSnapshotStale, resolveResetCredits } from '@94ai/core';
import type { ResetCommandProgress, ResetCommandService, ResetVerifiedInventory } from '@94ai/client';
import { ResetCreditList } from '../components/ResetCreditList';
import { accountLabel, activeSources, providerFamily } from '../provider-display';

const PRODUCER_FRESHNESS_MS = 10 * 60_000;

function freshResetProducers(producers: PushProducerRecord[], nowMs: number): PushProducerRecord[] {
  return producers
    .filter((item) => {
      const updatedAt = Date.parse(item.updatedAt);
      return Number.isFinite(updatedAt)
        && updatedAt <= nowMs + 60_000
        && nowMs - updatedAt <= PRODUCER_FRESHNESS_MS;
    })
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.deviceId.localeCompare(b.deviceId));
}

function macDisplayName(deviceId: string, producers: PushProducerRecord[]): string {
  if (producers.length <= 1) return '這台 Mac';
  const index = producers.findIndex((item) => item.deviceId === deviceId);
  return index >= 0 ? `Mac ${index + 1}` : '這台 Mac';
}

function formatResetExpiry(value: string | null | undefined): string {
  if (!value) return '未提供到期時間';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '到期時間無法讀取';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function terminalLabel(progress: ResetCommandProgress | undefined): string | null {
  if (!progress) return null;
  if (progress.status === 'waiting') return '等待 Mac';
  if (progress.status === 'executing') return '執行中';
  if (progress.status === 'unverified') return '無法驗證 Mac 回報';
  if (progress.status === 'uncertain') return '結果不確定，請勿再次使用重置券';
  if (progress.status !== 'terminal' || progress.receipt.type !== 'terminal') return null;
  const { result } = progress.receipt;
  if (result.state === 'unknown' || result.code === 'unknown_outcome' || result.code === 'reconcile_required' || result.code === 'timeout') {
    return '結果不確定，請勿再次使用重置券';
  }
  switch (result.code) {
    case 'reset': return '已確認使用 1 張重置券';
    case 'nothingToReset': return '目前沒有需要重置的額度';
    case 'noCredit': return '目前沒有可用重置券';
    case 'alreadyRedeemed': return '這張重置券已使用';
    case 'credit_expired': return '重置券已過期';
    case 'account_mismatch': return '帳號已變更，未使用重置券';
    case 'r3_authorization_required': return '安全連線已驗證，尚未開放實際使用重置券';
    default: return result.state === 'failed' ? '重置券未使用成功' : 'Mac 已回報結果';
  }
}

function sameConfirmationSnapshot(a: ResetVerifiedInventory | undefined, b: ResetVerifiedInventory): boolean {
  if (!a || a.status !== 'ready' || b.status !== 'ready') return false;
  return a.pin.backendId === b.pin.backendId
    && a.pin.userId === b.pin.userId
    && a.pin.deviceId === b.pin.deviceId
    && a.pin.publicKey === b.pin.publicKey
    && a.envelope.signature === b.envelope.signature
    && a.envelope.inventory.accountId === b.envelope.inventory.accountId
    && a.credit.creditId === b.credit.creditId
    && a.credit.expiresAt === b.credit.expiresAt;
}

export function ResetCreditsScreen({
  items,
  now = new Date(),
  userId,
  resetCommands,
}: {
  items: UsageSnapshot[];
  now?: Date;
  userId?: string;
  resetCommands?: ResetCommandService | undefined;
}) {
  // Stopped legacy sources (superseded by live account-scoped ones) carry outdated reset credits.
  const codex = activeSources(items, now).filter((item) => providerFamily(item.providerId) === 'codex');
  const singleSource = codex.length === 1 ? codex[0] : undefined;
  const observedResource = singleSource?.resources.rateLimitResets;
  const resource = observedResource?.kind === 'balance' ? observedResource : undefined;
  const staleObservation = Boolean(resource && singleSource && isSnapshotStale(singleSource, now));
  const resolved = resolveResetCredits(resource, now);
  const nowMs = now.getTime();
  const [producers, setProducers] = useState<PushProducerRecord[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [inventory, setInventory] = useState<ResetVerifiedInventory>({ status: 'unavailable' });
  const [pairEpoch, setPairEpoch] = useState(0);
  const [confirmation, setConfirmation] = useState<ResetVerifiedInventory>();
  const [progressByDevice, setProgressByDevice] = useState<Record<string, ResetCommandProgress>>({});
  const [submitting, setSubmitting] = useState(false);
  const [commandError, setCommandError] = useState<string>();
  const resultStops = useRef<Map<string, () => void>>(new Map());

  useEffect(() => () => {
    for (const stop of resultStops.current.values()) stop();
    resultStops.current.clear();
  }, []);

  useEffect(() => {
    if (!resetCommands || !userId) { setProducers([]); return; }
    return resetCommands.subscribeProducers(userId, (next) => {
      const fresh = freshResetProducers(next, nowMs);
      setProducers(fresh);
      setSelectedDeviceId((current) => {
        const currentProducer = current ? fresh.find((item) => item.deviceId === current) : undefined;
        if (currentProducer) {
          const currentPin = resetCommands.getPairing(userId, currentProducer.deviceId);
          if (!currentPin || currentPin.publicKey === currentProducer.publicKey) return current;
        }
        const validPaired = fresh.find((item) => {
          const pin = resetCommands.getPairing(userId, item.deviceId);
          return pin?.publicKey === item.publicKey;
        });
        return validPaired?.deviceId ?? fresh[0]?.deviceId ?? '';
      });
    }, () => setCommandError('無法讀取 Mac 配對狀態'));
  }, [resetCommands, userId, nowMs]);

  const producer = useMemo(
    () => producers.find((item) => item.deviceId === selectedDeviceId),
    [producers, selectedDeviceId],
  );

  const activeInventory: ResetVerifiedInventory = inventory.status === 'ready'
    && producer
    && inventory.pin.deviceId === producer.deviceId
    ? inventory
    : inventory.status === 'ready'
      ? { status: 'unavailable' }
      : inventory;

  useEffect(() => {
    setConfirmation(undefined);
    setCommandError(undefined);
    setInventory({ status: 'unavailable' });
    if (!resetCommands || !userId || !producer) { setInventory({ status: 'unavailable' }); return; }
    if (!resetCommands.getPairing(userId, producer.deviceId)) {
      setInventory({ status: 'unpaired' });
      return;
    }
    return resetCommands.subscribeInventory(userId, producer, setInventory, () => setInventory({ status: 'unverified' }));
  }, [resetCommands, userId, producer, pairEpoch]);

  useEffect(() => {
    if (!confirmation) return;
    if (!sameConfirmationSnapshot(confirmation, activeInventory)) {
      setConfirmation(undefined);
      setCommandError('重置券資料已更新，請重新確認');
    }
  }, [confirmation, activeInventory]);

  const handlePair = () => {
    if (!resetCommands || !userId || !producer) return;
    try {
      resetCommands.pair(userId, producer);
      setPairEpoch((value) => value + 1);
    } catch {
      setInventory({ status: 'key_mismatch' });
    }
  };

  const confirmReset = async () => {
    if (!resetCommands || !userId || !producer || inventory.status !== 'ready' || confirmation?.status !== 'ready' || submitting) return;
    if (!sameConfirmationSnapshot(confirmation, activeInventory)) {
      setConfirmation(undefined);
      setCommandError('重置券資料已更新，請重新確認');
      return;
    }
    setSubmitting(true);
    setConfirmation(undefined);
    setCommandError(undefined);
    setInventory({ status: 'unavailable' });
    try {
      const request = await resetCommands.dispatch(confirmation);
      setInventory({ status: 'unavailable' });
      const deviceId = request.command.targetDeviceId;
      resultStops.current.get(deviceId)?.();
      const stop = resetCommands.watchResult(userId, producer, request, (next) => {
        setProgressByDevice((current) => ({ ...current, [deviceId]: next }));
      }, () => {
        setProgressByDevice((current) => ({ ...current, [deviceId]: { status: 'uncertain', request } }));
      });
      resultStops.current.set(deviceId, stop);
    } catch {
      setCommandError('無法送出重置指令，沒有使用任何重置券');
    } finally {
      setSubmitting(false);
    }
  };

  const progress = producer ? progressByDevice[producer.deviceId] : undefined;
  const progressLabel = terminalLabel(progress);
  const producerLabel = producer ? macDisplayName(producer.deviceId, producers) : '這台 Mac';
  const showInventoryTrustError = !progressLabel && (activeInventory.status === 'key_mismatch' || activeInventory.status === 'unverified');
  const hasCommandLane = Boolean(resetCommands && userId);
  const paired = Boolean(resetCommands && userId && producer && resetCommands.getPairing(userId, producer.deviceId));

  return <section className="product-screen reset-screen">
    <header className="screen-heading"><div><p className="screen-eyebrow">{codex.length ? 'Codex' : '重置券'}</p><h1>重置額度</h1><p>查看免費重置券與到期時間。</p></div></header>
    <section className="reset-hero"><span className="reset-hero__icon" aria-hidden="true">↻</span><div><span>{resource ? staleObservation ? '上次觀測' : '目前可用' : '重置券概況'}</span><strong>{resource ? resolved.availableCount : codex.length > 1 ? '依來源查看' : '尚無資料'}</strong><small>{resource ? `張重置券${resolved.expiredCount > 0 ? `（另有 ${resolved.expiredCount} 張已過期）` : ''}` : '重置券數量依來源提供'}</small></div></section>
    {staleObservation ? <div className="home-alert" role="status"><strong>重置券資料較舊</strong><span>實際可用張數等待 Mac 更新。</span></div> : null}
    <section className="section"><div className="section-title-row"><div><p className="screen-eyebrow">可用重置券</p><h2>可用額度</h2></div></div>{codex.length > 1 ? codex.map((item, index) => {
      const label = accountLabel(item, codex);
      return <section key={JSON.stringify([item.deviceId, item.providerId])}>
        <h3>Codex · {label === '舊版來源' ? `${label} ${index + 1}` : label ?? `Mac ${index + 1}`}</h3>
        <ResetCreditList resource={item.resources.rateLimitResets} now={now} stale={isSnapshotStale(item, now)} />
      </section>;
    }) : <ResetCreditList resource={resource} now={now} stale={staleObservation} />}</section>

    {hasCommandLane ? <section className="section reset-command-panel" aria-label="重置券安全操作">
      <div className="section-title-row"><div><p className="screen-eyebrow">已配對的 Mac</p><h2>安全使用重置券</h2></div></div>
      {producers.length > 1 ? <label className="reset-device-select">選擇 Mac<select aria-label="選擇 Mac" value={selectedDeviceId} onChange={(event) => { setSelectedDeviceId(event.target.value); setInventory({ status: 'unavailable' }); setConfirmation(undefined); setCommandError(undefined); }}>{producers.map((item, index) => <option key={item.deviceId} value={item.deviceId}>{`Mac ${index + 1}`}</option>)}</select></label> : null}
      {producer ? <p className="reset-device-meta"><strong>{producerLabel} 已連線</strong></p> : <p className="empty-inline">尚未偵測到可配對的 Mac 同步程式</p>}
      {producer && !paired ? <button type="button" className="primary-button" onClick={handlePair}>配對這台 Mac</button> : null}
      {showInventoryTrustError ? <div className="info-note" role="alert"><strong>這台 Mac 需要重新建立安全連線</strong><span>目前無法確認這台 Mac 的安全資料，請重新配對後再試。</span></div> : null}
      {paired && activeInventory.status === 'unavailable' && !progressLabel ? <p className="empty-inline">等待 Mac 更新可用重置券</p> : null}
      {activeInventory.status === 'ready' ? <div className="reset-action-card">
        <p>帳號：<strong>目前登入的 Codex 帳號</strong></p>
        <p>券到期：<strong>{formatResetExpiry(activeInventory.credit.expiresAt)}</strong></p>
        <button type="button" className="primary-button" disabled={submitting} onClick={() => setConfirmation(activeInventory)}>使用 1 張重置券</button>
      </div> : null}
      {progressLabel ? <div className="info-note" role={progress?.status === 'unverified' || progress?.status === 'uncertain' ? 'alert' : 'status'}><strong>{progressLabel}</strong></div> : null}
      {commandError ? <div className="info-note" role="alert"><strong>{commandError}</strong></div> : null}
    </section> : <div className="info-note"><strong>目前僅供查看</strong><span>使用重置券屬於不可逆操作，只有已配對且可驗證的 Mac 才能開啟二次確認。</span></div>}

    {confirmation?.status === 'ready' ? <div className="reset-confirm-backdrop" role="presentation">
      <div className="reset-confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="reset-confirm-title">
        <h2 id="reset-confirm-title">確認使用重置券</h2>
        <p>裝置：<strong>{macDisplayName(confirmation.pin.deviceId, producers)}</strong></p>
        <p>帳號：<strong>目前登入的 Codex 帳號</strong></p>
        <p>券到期：<strong>{formatResetExpiry(confirmation.credit.expiresAt)}</strong></p>
        <p className="reset-confirm-warning"><strong>這次只會使用 1 張重置券。</strong>此操作不可逆，不會自動改用其他券。</p>
        <div className="reset-confirm-actions"><button type="button" onClick={() => setConfirmation(undefined)}>取消</button><button type="button" className="primary-button" disabled={submitting} onClick={() => void confirmReset()}>確認使用 1 張重置券</button></div>
      </div>
    </div> : null}
  </section>;
}
