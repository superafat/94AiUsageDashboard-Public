/* global window, document, location, navigator, HTMLScriptElement */
(() => {
  const startup = document.getElementById('app-startup');
  const message = document.getElementById('app-startup-message');
  const retry = document.getElementById('app-startup-retry');
  if (!startup || !message || !retry) return;

  const recoveryParam = '_94ai_recover';
  let started = false;
  const showFailure = (text) => {
    if (started) return;
    message.textContent = text;
    retry.hidden = false;
  };
  const showLoadError = () => showFailure('儀表板的程式檔未能載入。請確認網路，再載入最新版本。');

  window.addEventListener('error', (event) => {
    if (event.target instanceof HTMLScriptElement && event.target.type === 'module') showLoadError();
  }, true);
  window.addEventListener('vite:preloadError', showLoadError);
  window.addEventListener('94ai:app-startup-failed', () => {
    showFailure('無法啟動儀表板。請試著載入最新版本；若仍無法開啟，請聯絡管理員確認服務設定。');
  }, { once: true });
  window.addEventListener('94ai:app-started', () => {
    started = true;
    startup.remove();
    const current = new URL(location.href);
    if (current.searchParams.has(recoveryParam)) {
      current.searchParams.delete(recoveryParam);
      window.history.replaceState(window.history.state, '', current.href);
    }
  }, { once: true });

  retry.addEventListener('click', () => {
    if (retry.disabled) return;
    retry.disabled = true;
    // Only static-shell requests without a query are handled by the old worker.
    const target = new URL(location.href);
    target.searchParams.set(recoveryParam, String(Date.now()));
    if ('serviceWorker' in navigator) {
      void navigator.serviceWorker.getRegistration()
        .then((worker) => worker?.update()).catch(() => undefined);
    }
    location.replace(target.href);
  });
})();
