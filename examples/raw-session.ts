import { Browser } from '../src/index.ts';
import { createCommandGuard, evaluateIsolated, parseDOMSnapshot } from '../src/raw/index.ts';

// Unmanaged raw CDP mode: attach: 'none' creates zero implicit Tab wrappers and enables zero domains.
await using browser = await Browser.launch({
  headless: true,
  attach: 'none',
  beforeSend: createCommandGuard(),
});

const { targetId } = await browser.cdp.send('Target.createTarget', { url: 'about:blank' });
const session = await browser.attachSession(targetId);
try {
  const { frameTree } = await session.send('Page.getFrameTree');
  const title = await evaluateIsolated<string>(session, '() => document.title', undefined, {
    frameId: frameTree.frame.id,
  });
  const rawSnap = await session.send('DOMSnapshot.captureSnapshot', {
    computedStyles: ['display'],
  });
  const view = parseDOMSnapshot(rawSnap);
  console.log({ targetId, title, documents: view.documents.length });
} finally {
  await session.detach();
}
