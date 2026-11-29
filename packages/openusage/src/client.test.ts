import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { fetchOpenUsageLimits } from './client';

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function serve(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind');
  return `http://127.0.0.1:${address.port}`;
}

async function localServer(body: string): Promise<string> {
  return serve((_req, res) => { res.setHeader('content-type', 'application/json'); res.end(body); });
}

describe('fetchOpenUsageLimits', () => {
  it('reads the limits endpoint from loopback', async () => {
    const baseUrl = await localServer('{"schema":"openusage.limits.v1","providers":{},"errors":[]}');
    await expect(fetchOpenUsageLimits({ baseUrl })).resolves.toMatchObject({ schema: 'openusage.limits.v1' });
  });

  it('rejects non-loopback URLs', async () => {
    await expect(fetchOpenUsageLimits({ baseUrl: 'https://example.com' })).rejects.toThrow(/loopback/i);
  });

  it('surfaces connection failures', async () => {
    await expect(fetchOpenUsageLimits({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 100 })).rejects.toThrow();
  });

  for (const status of [301, 302, 303, 307, 308]) {
    it(`rejects HTTP ${status} before a foreign-origin quota request`, async () => {
      let foreignHits = 0;
      const foreign = await serve((_req, res) => {
        foreignHits++;
        res.setHeader('content-type', 'application/json');
        res.end('{"syntheticForeignQuota":true}');
      });
      const baseUrl = await serve((_req, res) => {
        res.writeHead(status, { location: `${foreign}/foreign-quota?private-marker=synthetic` });
        res.end();
      });
      await expect(fetchOpenUsageLimits({ baseUrl })).rejects.toMatchObject({ message: `OpenUsage request failed with HTTP ${status}` });
      expect(foreignHits).toBe(0);
    });
  }

  it('refuses same-origin redirects rather than accepting another endpoint as limits', async () => {
    let targetHits = 0;
    const baseUrl = await serve((req, res) => {
      if (req.url === '/v1/limits') {
        res.writeHead(302, { location: '/other-endpoint' });
        res.end();
      } else {
        targetHits++;
        res.setHeader('content-type', 'application/json');
        res.end('{"syntheticForeignQuota":true}');
      }
    });
    await expect(fetchOpenUsageLimits({ baseUrl })).rejects.toMatchObject({ message: 'OpenUsage request failed with HTTP 302' });
    expect(targetHits).toBe(0);
  });

});
