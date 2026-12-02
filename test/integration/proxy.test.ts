import { describe, test } from 'node:test';
import { expect } from '../fixtures/expect.ts';
import { Server } from 'proxy-chain';
import { createServer } from 'node:net';
import { request } from 'node:http';
import { Browser, ProxyForwarder } from '../../src/index.ts';
import { poll } from '../../src/utils.ts';
import { fixtureServer } from '../fixtures/server.ts';
import { socksFixture, socks4aFixture } from '../fixtures/socks.ts';
describe('proxy routing', () => {
  test('authenticated HTTP upstream, context-specific egress, and CONNECT tunnel', async (t) => {
    const fixture = await fixtureServer();
    t.after(() => fixture.server.stop());
    let authenticated = 0;
    const urls: string[] = [];
    const upstream = new Server({
      host: '127.0.0.1',
      port: 0,
      prepareRequestFunction: ({ username, password, request }) => {
        urls.push(request.url ?? '');
        if (username !== 'user' || password !== 'pass') return { requestAuthentication: true };
        authenticated++;
        return { requestAuthentication: false };
      },
    });
    await upstream.listen();
    t.after(() => upstream.close(true));
    const b = await Browser.launch({
      headless: process.env.STEALTHCDP_HEADFUL !== '1',
      timeout: 15_000,
    });
    t.after(() => b.close());
    const context = await b.newContext({
      proxy: `http://user:pass@127.0.0.1:${upstream.port}`,
      proxyBypassList: '<-loopback>',
    });
    const tab = await context.newTab(fixture.base + '/page');
    expect(await tab.evaluate('secret')).toBe('main-secret');
    expect(authenticated).toBeGreaterThan(0);
    const direct = await b.newContext();
    await direct.newTab(fixture.base + '/empty?direct=1');
    expect(urls.some((url) => url.includes('/empty?direct=1'))).toBe(false);
    await direct.close();
    await context.close();
    const echo = createServer((socket) => socket.pipe(socket));
    await new Promise<void>((r) => echo.listen(0, '127.0.0.1', r));
    t.after(() => new Promise<void>((r) => echo.close(() => r())));
    const forward = await ProxyForwarder.create(`http://user:pass@127.0.0.1:${upstream.port}`);
    t.after(() => forward.close());
    const proxy = new URL(forward.url);
    const port = (echo.address() as { port: number }).port;
    const expected = Buffer.from('tunnel 中文', 'utf8');
    const text = await new Promise<string>((resolve, reject) => {
      const req = request({
        host: proxy.hostname,
        port: Number(proxy.port),
        method: 'CONNECT',
        path: `127.0.0.1:${port}`,
      });
      req.on('error', reject);
      req.on('connect', (response, socket) => {
        if (response.statusCode !== 200) {
          socket.destroy();
          reject(Error(String(response.statusCode)));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        socket.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          total += chunk.length;
          if (total >= expected.length) {
            resolve(Buffer.concat(chunks).toString('utf8'));
            socket.destroy();
          }
        });
        socket.on('error', reject);
        socket.write(expected);
      });
      req.end();
    });
    expect(text).toBe('tunnel 中文');
  });
  test('a proxy context ends with the connection that holds its forwarder', async (t) => {
    await using owner = await Browser.launch({ headless: true, transport: 'websocket' });
    const client = await Browser.connect({ endpoint: owner.endpoint!, attach: 'created' });
    t.after(() => client.close().catch(() => {}));
    const proxied = await client.newContext({ proxy: 'http://127.0.0.1:9' });
    const plain = await client.newContext();
    const tab = await proxied.newTab();
    await client.close();
    await poll(
      async () =>
        !(await owner.cdp.send('Target.getBrowserContexts')).browserContextIds.includes(
          proxied.id!,
        ) || undefined,
      { timeout: 5_000 },
    );
    const { targetInfos } = await owner.cdp.send('Target.getTargets');
    expect(targetInfos.some((target) => target.targetId === tab.id)).toBe(false);
    // A context without a forwarder does not depend on this client.
    const { browserContextIds } = await owner.cdp.send('Target.getBrowserContexts');
    expect(browserContextIds.includes(plain.id!)).toBe(true);
  });
  test('SOCKS4a leaves hostnames for the proxy to resolve', async (t) => {
    const fixture = await fixtureServer();
    t.after(() => fixture.server.stop());
    const socks = await socks4aFixture(fixture.server.port);
    t.after(() => socks.close());
    const b = await Browser.launch({
      headless: process.env.STEALTHCDP_HEADFUL !== '1',
      timeout: 15_000,
    });
    t.after(() => b.close());
    const context = await b.newContext({ proxy: `socks4a://127.0.0.1:${socks.port}` });
    const tab = await context.newTab('http://socks4a.invalid/page');
    expect(await tab.evaluate('secret')).toBe('main-secret');
    expect(socks.requests).toContain('socks4a.invalid:80');
    await context.close();
  });
  test('SOCKS5 username/password and fragmented handshake', async (t) => {
    const fixture = await fixtureServer();
    t.after(() => fixture.server.stop());
    const socks = await socksFixture();
    t.after(() => socks.close());
    const b = await Browser.launch({
      headless: process.env.STEALTHCDP_HEADFUL !== '1',
      timeout: 15_000,
    });
    t.after(() => b.close());
    const context = await b.newContext({
      proxy: `socks5://user:pass@127.0.0.1:${socks.port}`,
      proxyBypassList: '<-loopback>',
    });
    const tab = await context.newTab(fixture.base + '/page');
    expect(await tab.evaluate('secret')).toBe('main-secret');
    expect(socks.authenticated).toBeGreaterThan(0);
    expect(socks.requests.some((r) => r === `127.0.0.1:${fixture.server.port}`)).toBe(true);
    await context.close();
  });
});
