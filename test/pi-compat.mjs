// Optional acceptance probe against the external Pi client, never a project dependency.
// npm install --prefix tmp/pi-1.3.0 --ignore-scripts @earendil-works/pi-coding-agent@1.3.0
// npm run build && node test/pi-compat.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { startBrowserMcpHttpServer } from '../dist/mcp/http.js';
import { findExecutable } from '../dist/index.js';

const packageDir = resolve(
  process.env.PI_MCP_PACKAGE ?? 'tmp/pi-1.3.0/node_modules/@earendil-works/pi-mcp',
);
const pkg = JSON.parse(await readFile(resolve(packageDir, 'package.json'), 'utf8'));
assert.equal(pkg.name, '@earendil-works/pi-mcp');
assert.equal(pkg.version, '1.3.0');
const { McpClient, StdioTransport, StreamableHttpTransport, SUPPORTED_PROTOCOL_VERSIONS } =
  await import(pathToFileURL(resolve(packageDir, 'dist/index.js')).href);
const { McpServerConnection, createDefaultTransport } = await import(
  pathToFileURL(resolve(packageDir, '../pi-coding-agent/dist/extensions/mcp/runtime.js')).href
);
const token = 'pi-compat-local-test-token-32-characters';
const executable = await findExecutable();
const cliArgs = [
  fileURLToPath(new URL('../dist/mcp/cli.js', import.meta.url)),
  '--executable',
  executable,
  '--headless',
  '--allow-handoff',
];
const server = await startBrowserMcpHttpServer({
  tokens: { [token]: 'pi-probe' },
  port: 0,
  browser: { launch: { headless: true, transport: 'pipe' }, humanInteraction: true },
});
const report = {
  date: new Date().toISOString(),
  client: `${pkg.name}@${pkg.version}`,
  runtime: process.version,
  supportedVersions: SUPPORTED_PROTOCOL_VERSIONS,
  compatible: [],
};
try {
  for (const kind of ['stdio', 'http']) {
    const config =
      kind === 'stdio'
        ? { command: process.execPath, args: cliArgs }
        : { url: `${server.url}/mcp`, headers: { Authorization: `Bearer ${token}` } };
    for (const layer of ['client', 'native-extension']) {
      const connection =
        layer === 'native-extension'
          ? new McpServerConnection({
              entry: { name: 'stealthcdp', config, source: 'isolated-probe' },
              cwd: process.cwd(),
              createTransport: createDefaultTransport,
              credentials: {
                forServer() {
                  throw new Error('Probe must not access OAuth credentials');
                },
              },
              onTools() {},
            })
          : undefined;
      const client = connection
        ? await connection.getClient()
        : new McpClient({ name: 'pi', version: '1.3.0', requestTimeoutMs: 10000 });
      const requests = [];
      try {
        if (!connection) {
          const transport =
            kind === 'stdio' ? new StdioTransport(config) : new StreamableHttpTransport(config);
          const send = transport.send.bind(transport);
          transport.send = (message, ...rest) => {
            if (message.method) requests.push(message.method);
            return send(message, ...rest);
          };
          await client.connect(transport);
        }
        assert.equal(client.protocolVersion, '2025-11-25');
        const tools = await client.listTools();
        assert.ok(tools.some((tool) => tool.name === 'browser_observe'));
        const invoke = (name, args = {}, options) =>
          connection
            ? connection.callTool(name, args, options)
            : client.callTool(name, args, options);
        const call = async (name, args = {}) => {
          const reply = await invoke(name, args);
          assert.ok(!reply.isError, JSON.stringify(reply));
          return reply.structuredContent;
        };
        const { tabId } = await call('browser_navigate', { action: 'open', url: 'about:blank' });
        await call('browser_evaluate', {
          tabId,
          world: 'main',
          script: `document.body.innerHTML='<button id="go">Go</button><input id="text">'; globalThis.clicks=0; document.querySelector('#go').onclick=()=>globalThis.clicks++;`,
        });
        const find = async (css) =>
          (await call('browser_observe', { action: 'find', tabId, css })).elements[0].ref;
        const stale = await find('#go');
        await call('browser_act', {
          tabId,
          steps: [{ action: 'fill', ref: await find('#text'), text: 'Pi 中文😀' }],
        });
        assert.match(
          JSON.stringify(await call('browser_observe', { action: 'snapshot', tabId })),
          /Pi 中文😀/,
        );
        const abort = new AbortController();
        const waiting = invoke(
          'browser_observe',
          { action: 'wait', tabId, css: '#never', timeout: 10000 },
          { signal: abort.signal },
        );
        const rejected = assert.rejects(waiting);
        await new Promise((resolve) => setTimeout(resolve, 80));
        abort.abort();
        await rejected;
        assert.ok(
          !(
            await invoke(
              'browser_act',
              { tabId, steps: [{ action: 'click', ref: stale }] },
              { timeoutMs: 4000 },
            )
          ).isError,
        );
        assert.equal(
          (await call('browser_evaluate', { tabId, world: 'main', script: 'return clicks;' }))
            .value,
          1,
        );
        assert.equal((await invoke('browser_handoff', { tabId })).isError, true);
        const image = (
          await invoke('browser_observe', { action: 'screenshot', tabId })
        ).content.find((c) => c.type === 'image');
        assert.equal(image.type, 'image');
        await call('browser_navigate', { action: 'goto', tabId, url: 'about:blank' });
        assert.equal(
          (await invoke('browser_act', { tabId, steps: [{ action: 'click', ref: stale }] }))
            .isError,
          true,
        );
        await call('browser_navigate', { action: 'close_browser' });
        if (!connection) assert.ok(requests.includes('notifications/cancelled'));
        report.compatible.push({
          transport: kind,
          layer,
          protocol: client.protocolVersion,
          tools: tools.length,
          browserFlow: 'passed',
          cancellation: 'passed',
          handoff: 'unsupported-capability',
          requests,
        });
      } finally {
        if (connection) await connection.close();
        else await client.close();
      }
    }
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  await server.close();
}
