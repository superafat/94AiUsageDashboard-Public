import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
const source = fs.readFileSync(new URL('../apps/web/public/sw.js', import.meta.url), 'utf8');
function worker(fetchImpl, initial = []) {
  const events = new Map(), rows = new Map(initial), writes = [], deleted = [];
  const key = value => new URL(typeof value === 'string' ? value : value.url, 'https://dashboard.example').pathname;
  const cache = {
    put: async (request, response) => { writes.push(key(request)); rows.set(key(request), response.clone()); },
    match: async request => rows.get(key(request))?.clone(),
    delete: async request => { deleted.push(key(request)); return rows.delete(key(request)); },
    addAll: async paths => { for (const path of paths) await cache.put(path, await fetchImpl(path)); },
  };
  vm.runInNewContext(source, { self: { location: { origin: 'https://dashboard.example' },
    addEventListener: (type, fn) => events.set(type, fn), skipWaiting: () => {}, clients: { claim: async () => {} } },
    URL, Response, fetch: fetchImpl, caches: { open: async () => cache, keys: async () => [] } });
  return { rows, writes, deleted, events, async request(path, headers) {
    let result;
    events.get('fetch')({ request: new Request(`https://dashboard.example${path}`, { headers }), respondWith: p => { result = p; } });
    return result ? await result : undefined;
  }, async install() { let result; events.get('install')({ waitUntil: p => { result = p; } }); await result; } };
}
const html = () => new Response('<html>SPA fallback</html>', { headers: { 'content-type': 'text/html' } });
for (const extension of ['js', 'css', 'woff2', 'png', 'svg']) {
  test(`SPA rewrite cannot be cached or returned as ${extension}`, async () => {
    const w = worker(async () => html());
    const result = await w.request(`/assets/missing.${extension}`);
    assert.equal(result.status, 404);
    assert.equal(result.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.deepEqual(w.writes, []);
  });
}
test('offline poisoned JS is evicted instead of replayed', async () => {
  const w = worker(async () => { throw new Error('offline'); }, [['/assets/old.js', html()]]);
  const result = await w.request('/assets/old.js');
  assert.equal(result.status, 404); assert.equal(w.rows.has('/assets/old.js'), false);
  assert.deepEqual(w.deleted, ['/assets/old.js']);
});
test('valid JS and CSS retain offline fallback with MIME parameters', async () => {
  const w = worker(async () => { throw new Error('offline'); }, [
    ['/assets/old.js', new Response('export const old = true;', { headers: { 'content-type': 'application/javascript; charset=utf-8' } })],
    ['/assets/app.css', new Response('body {}', { headers: { 'content-type': 'text/css' } })],
  ]);
  assert.equal((await w.request('/assets/old.js')).status, 200);
  assert.equal((await w.request('/assets/app.css')).status, 200);
});
test('authorized static-looking requests remain outside all cache handling', async () => {
  const w = worker(async () => html());
  assert.equal(await w.request('/assets/private.js', { authorization: 'Bearer synthetic' }), undefined);
  assert.deepEqual(w.writes, []);
});
test('MIME mismatch evicts an existing poisoned entry while online', async () => {
  const w = worker(async () => html(), [['/assets/old.js', html()]]);
  assert.equal((await w.request('/assets/old.js')).status, 404);
  assert.equal(w.rows.has('/assets/old.js'), false);
});
test('install refuses to precache HTML masquerading as an entry module', async () => {
  const w = worker(async path => path === '/' ? new Response('<script src="/assets/app.js"></script>', { headers: { 'content-type': 'text/html' } })
    : path === '/manifest.webmanifest' ? new Response('{}', { headers: { 'content-type': 'application/manifest+json' } }) : html());
  await assert.rejects(w.install(), /static asset|MIME/i);
  assert.equal(w.rows.has('/assets/app.js'), false);
});
test('valid typed network responses are cached', async () => {
  const w = worker(async () => new Response('export const ok = true;', { headers: { 'content-type': 'text/javascript' } }));
  assert.equal((await w.request('/assets/app.js')).status, 200);
  assert.deepEqual(w.writes, ['/assets/app.js']);
});
