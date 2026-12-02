# Raw CDP Sessions and Low-Level Primitives (`stealthcdp/raw`)

[简体中文](./zh-CN/raw-sessions.md)

`stealthcdp/raw` exposes low-level CDP session management, isolated-world pools, closed Shadow DOM discovery, DOMSnapshot columnar parsing, hit-testing, and scoped input for advanced callers who control exactly which CDP domains are enabled.

## Attaching Raw Sessions (`attach: 'none'` and `TargetSession`)

When connecting with `Browser.connect({ endpoint, attach: 'none' })` or launching with `Browser.launch({ attach: 'none' })`, `stealthcdp` does **not** automatically enable `Page`, `DOM`, `Network`, `Fetch`, or `Runtime` on targets. You attach a `TargetSession` explicitly via `browser.attachSession(targetId)` and decide which commands to send.

```ts
import { Browser } from 'stealthcdp';
import {
  createCommandGuard,
  composeBeforeSend,
  READ_ONLY_BLOCKED_COMMANDS,
  waitForFrame,
  setWindowState,
} from 'stealthcdp/raw';

const guard = createCommandGuard({ blocked: READ_ONLY_BLOCKED_COMMANDS });
await using browser = await Browser.launch({
  attach: 'none',
  beforeSend: composeBeforeSend(guard),
});

const { targetInfos } = await browser.cdp.send('Target.getTargets');
const pageTarget = targetInfos.find((t) => t.type === 'page')!;
const session = await browser.attachSession(pageTarget.targetId);
try {
  const commit = await waitForFrame(session, { frames: 1 });
  console.log(commit.mode, commit.elapsedMs);
  await setWindowState(browser.cdp, pageTarget.targetId, {
    windowState: 'normal',
    width: 1280,
    height: 800,
  });
} finally {
  await session.detach();
}
```

## Transports, Connection Draining, and Command Guards

`stealthcdp/raw` exports `Connection`, `Session`, `TargetSession`, `PipeTransport`, `PipeDecoder`, and `WebSocketTransport`:

- `connection.drain(options)`: Waits for in-flight CDP requests on a connection or session to settle cleanly (`DrainOptions`).
- `createCommandGuard({ allow, blocked, extraBlocked, onBlocked })` & `composeBeforeSend(...)`: Blocks matching CDP commands before any frame leaves the transport (`blocked` defaults to `READ_ONLY_BLOCKED_COMMANDS`; `allow` exempts commands from `blocked`/`extraBlocked`—for a default-deny allowlist, pass `{ blocked: ['*'], allow: ['Browser.getVersion'] }`).

## Isolated Worlds and Closed Shadow DOM

`IsolatedWorld`, `IsolatedWorldPool`, `ObjectGroupScope`, `createIsolatedWorld`, `createIsolatedWorldPool`, `createObjectGroup`, `evaluateIsolated`, `evaluateAcrossFrames`, and `invalidateIsolatedWorlds` manage reusable isolated execution worlds verified by retained object handles—without `Runtime.enable`:

```ts
import {
  createIsolatedWorldPool,
  discoverClosedShadowRoots,
  withClosedShadowRoots,
  withClosedShadowRootsAcrossFrames,
} from 'stealthcdp/raw';

const pool = createIsolatedWorldPool(session);
try {
  const title = await pool.evaluate(frameId, () => document.title);

  // Pierce closed Shadow DOM roots via CDP backendNodeId inspection (zero Element.prototype patching)
  const world = pool.world(frameId);
  const discovery = await discoverClosedShadowRoots(world);
  const text = await withClosedShadowRoots(
    world,
    (shadow, selector) => {
      for (const root of shadow.roots) {
        const match = root.querySelector(selector);
        if (match) return match.textContent;
      }
      return null;
    },
    '.secret-label',
    { discovered: discovery },
  );
  console.log(title, discovery.entries.length, text, typeof withClosedShadowRootsAcrossFrames);
} finally {
  pool.dispose();
}
```

## DOMSnapshot Views, Hit-Testing, and Event Listeners

For layout-aware inspection on raw sessions without mutating page state:

- **`parseDOMSnapshot(snapshot, options)`**: Wraps `DOMSnapshot.captureSnapshot` columnar arrays in zero-copy `DOMSnapshotView`, `DOMSnapshotDocumentView`, and `DOMSnapshotNodeView` helpers with CSS/device-pixel scaling.
- **`hitTestPoint(session, x, y, options)` & `inspectScrollContext(session, target, options)`**: Performs pointer hit-testing and scroll-container inspection (`HitTestResult`, `ScrollContextInfo`) across open and closed Shadow DOM.
- **`getNodeEventListeners(session, target, options)`**: Wraps `DOMDebugger.getEventListeners` with isolated-world node resolution (`NodeEventListener`).

```ts
import {
  parseDOMSnapshot,
  hitTestPoint,
  inspectScrollContext,
  getNodeEventListeners,
} from 'stealthcdp/raw';

const rawSnap = await session.send('DOMSnapshot.captureSnapshot', { computedStyles: ['display'] });
const view = parseDOMSnapshot(rawSnap);
console.log(view.documents.length);

const hit = await hitTestPoint(session, 200, 160);
if (hit) {
  const scrollInfo = await inspectScrollContext(session, {
    backendNodeId: hit.backendNodeId,
    frameId: hit.frameId,
  });
  const listeners = await getNodeEventListeners(session, { backendNodeId: hit.backendNodeId });
  console.log(scrollInfo.scrollContainer.tag, scrollInfo.inViewport, listeners.length);
}
```

## Scoped Raw Input and IME Composition

Use `createInputScope` (`InputScope`), `Composition`, and `createPresentationLease` (`PresentationLease`) to drive `Mouse`, `Keyboard`, and IME composition directly against a raw `Session` or `TargetSession` without constructing a `Tab`:

```ts
import { createInputScope, createPresentationLease } from 'stealthcdp/raw';

const input = createInputScope(session, {
  policy: { mode: 'human', seed: 99, activateTab: 'never' },
});
const lease = createPresentationLease(session, {
  screencast: { format: 'jpeg', quality: 70 },
});
await lease.start();
try {
  await input.run(async ({ mouse, keyboard, composition }) => {
    await mouse.click(120, 80);
    await keyboard.type('raw session input\n');
    await composition.update('zhong', { selectionStart: 0, selectionEnd: 5 });
    await composition.commit('中');
  });
} finally {
  const report = await lease.close();
  console.log(report.reason);
}
```
