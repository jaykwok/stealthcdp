import { ensureDaemon } from '../src/client/index.ts';

// Reuses an existing matching local daemon or launches one lazily, then runs multiplexed RPC calls.
const { client, daemon } = await ensureDaemon({
  flags: ['--headless', '--max-concurrent-tabs', '4'],
  restartOnMismatch: true,
});

try {
  console.log('daemon:', daemon.action, 'pid:', daemon.pid);
  const { tabId } = await client.open('https://example.com', {
    background: true,
    ephemeral: 'connection',
  });
  const snap = await client.snapshot(tabId, { mode: 'interactive', includeFrameList: false });
  console.log('snapshot:', snap.snapshotId, 'title:', snap.title);
} finally {
  await client.close();
}
