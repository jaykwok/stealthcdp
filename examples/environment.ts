import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Browser } from '../src/index.ts';

const server = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><meta charset="utf-8"><title>Environment</title><p>Ready</p>');
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address() as AddressInfo;

try {
  await using browser = await Browser.launch({ transport: 'pipe' });
  const tab = await browser.newTab(`http://127.0.0.1:${port}/`);
  // Worker/WebGL diagnostics are explicit; normal browser operations do not sample them.
  console.log(JSON.stringify(await tab.inspectEnvironment({ worker: true, webgl: true }), null, 2));
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
