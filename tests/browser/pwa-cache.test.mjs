import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import test from 'node:test';
import { chromium } from 'playwright';
import ts from 'typescript';

// Real browser/storage, synthetic loopback app only. Not an installed-PWA assertion.
const rawWorker = fs.readFileSync(process.env.PWA_TEST_WORKER_SOURCE ?? new URL('../../apps/web/public/sw.js', import.meta.url), 'utf8');
const updateModule = ts.transpileModule(fs.readFileSync(new URL('../../apps/web/src/pwa-update.ts', import.meta.url), 'utf8'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const workerFor = revision => rawWorker.replace(/^const BUILD_REVISION = '[^']+';/m, `const BUILD_REVISION = '${revision}';`);

test('real Chrome rejects SPA asset rewrites, evicts poison offline, and follows explicit update and rollback', { timeout: 30000 }, async t => {
  let revision = 'a', visits = 0;
  const server = http.createServer((req, res) => {
    res.setHeader('cache-control', 'no-store');
    if (req.url === '/sw.js') { res.setHeader('content-type', 'text/javascript'); res.end(workerFor(revision)); return; }
    if (req.url === '/update.js') { res.setHeader('content-type', 'text/javascript'); res.end(updateModule); return; }
    if (req.url === '/manifest.webmanifest') { res.setHeader('content-type', 'application/manifest+json'); res.end('{}'); return; }
    if (req.url === `/assets/app-${revision}.js`) { res.setHeader('content-type', 'text/javascript'); res.end(`globalThis.window.loadedRevision='${revision}';`); return; }
    if (req.url === '/') visits++;
    res.setHeader('content-type', 'text/html');
    res.end(`<p>Owned fixture ${revision}</p><script src="/assets/app-${revision}.js"></script><script type="module">import {registerPwaUpdates} from '/update.js'; registerPwaUpdates();</script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch({ headless: true,
    ...(process.env.PWA_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.PWA_TEST_BROWSER_EXECUTABLE } : {}) });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage(), origin = `http://127.0.0.1:${server.address().port}`;
  await page.goto(origin); await page.waitForFunction(() => Boolean(globalThis.navigator.serviceWorker.controller));
  assert.equal(await page.evaluate(() => globalThis.document.querySelector('#pwa-update-notice')), null);
  const rewritten = await page.evaluate(async () => { const r = await fetch('/assets/removed.js'); return { status: r.status, mime: r.headers.get('content-type') }; });
  assert.equal(rewritten.status, 404); assert.equal(rewritten.mime, 'text/plain; charset=utf-8');
  assert.equal(await page.evaluate(async () => { for (const key of await globalThis.caches.keys()) if (await (await globalThis.caches.open(key)).match('/assets/removed.js')) return true; return false; }), false);
  await page.evaluate(async () => { const key = (await globalThis.caches.keys()).find(k => k.startsWith('94ai-usage-dashboard-')); await (await globalThis.caches.open(key)).put(new Request(new URL('/assets/poison.js', globalThis.location.origin), { headers: { 'x-cache-test': 'old' } }), new Response('<html>poison</html>', { headers: { 'content-type': 'text/html', vary: 'x-cache-test' } })); });
  await context.setOffline(true);
  assert.equal(await page.evaluate(async () => (await fetch('/assets/poison.js')).status), 404);
  assert.equal(await page.evaluate(async () => { for (const key of await globalThis.caches.keys()) if (await (await globalThis.caches.open(key)).match('/assets/poison.js', { ignoreVary: true })) return true; return false; }), false);
  await context.setOffline(false);
  const beforeUpdate = visits;
  revision = 'b'; await page.evaluate(async () => { const r = await globalThis.navigator.serviceWorker.getRegistration(); await r.update(); });
  await page.waitForSelector('#pwa-update-notice');
  assert.equal(await page.locator('#pwa-update-notice').count(), 1);
  // A notice does not navigate the current page or interrupt active work.
  assert.equal(await page.evaluate(() => globalThis.window.loadedRevision), 'a');
  await page.click('#pwa-update-notice button');
  await page.waitForFunction(() => globalThis.window.loadedRevision === 'b');
  await page.waitForFunction(() => !globalThis.document.querySelector('#pwa-update-notice'));
  assert.ok(visits >= beforeUpdate + 1);
  revision = 'a';
  await page.evaluate(async () => { const r = await globalThis.navigator.serviceWorker.getRegistration(); await r.update(); });
  await page.waitForSelector('#pwa-update-notice');
  assert.equal(await page.evaluate(() => globalThis.window.loadedRevision), 'b');
  await page.click('#pwa-update-notice button');
  await page.waitForFunction(() => globalThis.window.loadedRevision === 'a');
  await page.waitForFunction(() => !globalThis.document.querySelector('#pwa-update-notice'));
  await context.close();
});
