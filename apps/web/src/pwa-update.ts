/** Local update/recovery notice. Refresh is explicit; never interrupt an active operation. */
export function registerPwaUpdates(): void {
  if (!('serviceWorker' in navigator)) return;
  const serviceWorker = navigator.serviceWorker;
  let controlled = Boolean(serviceWorker.controller);
  let refreshing = false;
  const showNotice = () => {
    if (document.getElementById('pwa-update-notice')) return;
    const notice = document.createElement('aside');
    notice.id = 'pwa-update-notice';
    notice.setAttribute('role', 'status');
    notice.setAttribute('aria-live', 'polite');
    const text = document.createElement('p');
    text.textContent = '有更新或載入需要重新整理。請先完成目前操作，再重新整理。';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '完成後重新整理';
    button.addEventListener('click', () => {
      if (refreshing) return;
      refreshing = true;
      button.disabled = true;
      location.reload();
    });
    notice.append(text, button);
    document.body.append(notice);
  };
  serviceWorker.addEventListener('controllerchange', () => {
    if (controlled) showNotice();
    controlled = Boolean(serviceWorker.controller);
  });
  window.addEventListener('vite:preloadError', showNotice);
  void serviceWorker.register('/sw.js', { updateViaCache: 'none' })
    .then(registration => registration.update())
    .catch(() => { /* Offline/update failure must not break the usable current app. */ });
}
