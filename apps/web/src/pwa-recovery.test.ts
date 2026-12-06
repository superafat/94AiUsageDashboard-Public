import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const script = readFileSync('public/pwa-recovery.js', 'utf8');

describe('startup recovery outside the application bundle', () => {
  let dispose: AbortController;
  const replace = vi.fn();
  beforeEach(() => {
    dispose = new AbortController();
    document.body.innerHTML = '<div id="app-startup"><p id="app-startup-message"></p><button id="app-startup-retry" hidden></button></div>';
    replace.mockClear();
    vi.stubGlobal('location', { href: 'https://dashboard.example/?fixture=demo#/usage', replace });
    const listen = window.addEventListener.bind(window);
    // Fixture owns the lifecycle of the plain browser script.
    vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
      listen(type, listener, { ...(typeof options === 'boolean' ? { capture: options } : options), signal: dispose.signal });
    });
    window.eval(script);
  });
  afterEach(() => { dispose.abort(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('offers a manual cache bypass when the entry module fails, with no automatic reload', () => {
    const entry = document.createElement('script');
    entry.type = 'module';
    entry.src = '/assets/old-entry.js';
    document.body.append(entry);
    entry.dispatchEvent(new Event('error'));
    const retry = document.querySelector<HTMLButtonElement>('#app-startup-retry')!;
    expect(retry.hidden).toBe(false);
    expect(replace).not.toHaveBeenCalled();
    retry.click();
    expect(replace).toHaveBeenCalledOnce();
    const target = new URL(replace.mock.calls[0]![0]);
    expect(target.origin).toBe('https://dashboard.example');
    expect(target.searchParams.has('_94ai_recover')).toBe(true);
    expect(target.searchParams.get('fixture')).toBe('demo');
    expect(target.hash).toBe('#/usage');
  });

  it('describes a startup failure and hides the fallback on normal startup', () => {
    window.dispatchEvent(new Event('94ai:app-startup-failed'));
    expect(document.getElementById('app-startup-message')?.textContent).toContain('服務設定');
    expect(document.querySelector<HTMLButtonElement>('#app-startup-retry')?.hidden).toBe(false);
    window.dispatchEvent(new Event('94ai:app-started'));
    expect(document.getElementById('app-startup')).toBeNull();
    expect(replace).not.toHaveBeenCalled();
  });
});
