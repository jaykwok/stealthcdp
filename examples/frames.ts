import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Browser } from '../src/index.ts';

const server = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  if (req.url === '/child') {
    res.end(
      '<!doctype html><button onclick="this.textContent=\'Clicked child\'">Child frame</button>',
    );
    return;
  }
  res.end(`<!doctype html><h1>Parent</h1><iframe src="http://localhost:${port}/child"></iframe>`);
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address() as AddressInfo;

try {
  await using browser = await Browser.launch({ args: ['--site-per-process'] });
  const tab = await browser.newTab(`http://127.0.0.1:${port}/`);
  for (const frame of tab.frames) {
    console.log(frame.url, frame.session.id);
    const button = await frame.query('button');
    if (button) {
      await button.click();
      console.log(await button.text());
    }
  }
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
