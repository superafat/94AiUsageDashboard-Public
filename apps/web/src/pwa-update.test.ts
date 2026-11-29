import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerPwaUpdates } from './pwa-update';

describe('explicit PWA update recovery', () => {
  let worker: EventTarget & { controller: object | null; register: ReturnType<typeof vi.fn> };
  const reload = vi.fn(), update = vi.fn().mockResolvedValue(undefined);
  beforeEach(() => {
    document.body.innerHTML = '';
    reload.mockClear(); update.mockClear();
    worker = Object.assign(new EventTarget(), { controller: {} as object | null,
      register: vi.fn().mockResolvedValue({ update }) });
    vi.stubGlobal('navigator', { serviceWorker: worker });
    vi.stubGlobal('location', { reload });
  });
  afterEach(() => { vi.unstubAllGlobals(); });
  it('registers without HTTP cache and checks for an update without reloading', async () => {
    registerPwaUpdates(); await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(worker.register).toHaveBeenCalledWith('/sw.js', { updateViaCache: 'none' });
    expect(reload).not.toHaveBeenCalled();
  });
  it('a changed controller offers one notice and reloads only on one explicit click', () => {
    registerPwaUpdates(); worker.dispatchEvent(new Event('controllerchange'));
    worker.dispatchEvent(new Event('controllerchange'));
    expect(document.querySelectorAll('#pwa-update-notice')).toHaveLength(1);
    expect(reload).not.toHaveBeenCalled();
    const button = document.querySelector('button')!;
    button.click(); button.click();
    expect(reload).toHaveBeenCalledOnce(); expect(button.disabled).toBe(true);
  });
  it('initial controller acquisition does not interrupt the first usable page', () => {
    worker.controller = null; registerPwaUpdates(); worker.controller = {};
    worker.dispatchEvent(new Event('controllerchange'));
    expect(document.getElementById('pwa-update-notice')).toBeNull();
    expect(reload).not.toHaveBeenCalled();
  });
  it('update failures remain nonfatal and missing worker support is harmless', async () => {
    worker.register.mockRejectedValue(new Error('offline')); registerPwaUpdates();
    await Promise.resolve(); await Promise.resolve();
    expect(reload).not.toHaveBeenCalled();
    vi.stubGlobal('navigator', {}); expect(() => registerPwaUpdates()).not.toThrow();
  });
});
