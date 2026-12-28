# Raw CDP Sessions & Low-Level Primitives (`stealthcdp/raw`)

[简体中文](./zh-CN/raw-sessions.md)

Use `stealthcdp/raw` when you want full control over which CDP domains are enabled on a target (`attach: 'none'`), while keeping StealthCDP's isolated-world pools, closed Shadow DOM discovery, DOMSnapshot parser, hit-testing, command guards, and scoped input.

## When to Use `stealthcdp/raw` vs `stealthcdp`

| Need                                                 | Entry Point      | Why                                                                           |
| ---------------------------------------------------- | ---------------- | ----------------------------------------------------------------------------- |
| Normal automation (navigate, click, forms, network)  | `stealthcdp`     | Manages `Tab`, `Frame`, OOPIFs, and retries automatically                     |
| Zero auto-enabled domains (`attach: 'none'`)         | `stealthcdp/raw` | Sends zero `Page`/`DOM`/`Network`/`Fetch`/`Runtime` enables unless you do     |
| Strict CDP allowlist/blocklist (`beforeSend` guard)  | `stealthcdp/raw` | `createCommandGuard` blocks commands before any wire frame is written         |
| Custom DevTools/inspector tooling or raw CDP drivers | `stealthcdp/raw` | Direct `TargetSession`, `IsolatedWorldPool`, `parseDOMSnapshot`, `InputScope` |

## 1. Zero-Domain Attach, Command Guards & Window Control

Launch or connect with `attach: 'none'`, attach a `TargetSession` via `browser.attachSession(targetId)`, and guard outbound CDP commands with `createCommandGuard` + `composeBeforeSend`:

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

> Tip: For a strict default-deny allowlist, pass `createCommandGuard({ blocked: ['*'], allow: ['Browser.getVersion', 'Target.getTargets'] })`. `createCommandGuard` supports `{ allow, blocked, extraBlocked, onBlocked }`.

## 2. Isolated Worlds & Closed Shadow DOM

`IsolatedWorldPool`, `IsolatedWorld`, `ObjectGroupScope`, `evaluateIsolated`, and `invalidateIsolatedWorlds` manage reusable isolated worlds verified via `'guard'` (default, non-enumerable per-world guard token) or `'none'` — without `Runtime.enable`:

```ts
import { IsolatedWorldPool } from 'stealthcdp/raw';

const pool = new IsolatedWorldPool(session);
try {
  const title = await pool.evaluate(frameId, () => document.title);

  // Discover and query closed Shadow DOM via CDP backendNodeId (zero Element.prototype patching)
  const world = pool.world(frameId);
  const discovery = await world.discoverClosedShadowRoots();
  const text = await world.withClosedShadowRoots(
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
  console.log(title, discovery.entries.length, text);
} finally {
  pool.dispose();
}
```

## 3. DOMSnapshot Views, Hit-Testing & Event Listeners

Inspect layout geometry, scroll containers, and attached listeners without mutating page state:

- **`parseDOMSnapshot(snapshot, options)`**: wraps `DOMSnapshot.captureSnapshot` columnar arrays in zero-copy `DOMSnapshotView`, `DOMSnapshotDocumentView`, and `DOMSnapshotNodeView` helpers with CSS/device-pixel scaling.
- **`hitTestPoint(session, x, y, options)`** & **`inspectScrollContext(session, target, options)`**: pierce open and closed Shadow DOM (`HitTestResult`, `ScrollContextInfo`).
- **`getNodeEventListeners(session, target, options)`**: wraps `DOMDebugger.getEventListeners` (`NodeEventListener`), resolving a read-only main-world handle by default so page listeners are returned (pass `{ world }` or `{ executionContextId }` to inspect an isolated world instead).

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

## 4. Scoped Raw Input, IME & `PresentationLease`

Drive `Mouse`, `Keyboard`, and `Composition` directly on a raw `Session` or `TargetSession` with `createInputScope` (`InputScope`) and `PresentationLease` (an unconfirmed `Composition` cancellation escalates to connection-wide `InputBlockedError`):

```ts
import { createInputScope, PresentationLease } from 'stealthcdp/raw';

const input = createInputScope(session, {
  policy: { mode: 'human', seed: 99, activateTab: 'never' },
});
const lease = new PresentationLease(session, {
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

## 5. Transports & Clean Draining

| Export                                               | Role                                                                            |
| ---------------------------------------------------- | ------------------------------------------------------------------------------- |
| `Connection`, `Session`, `TargetSession`             | Multiplexed CDP protocol connection, domain session, and explicit target handle |
| `PipeTransport`, `PipeDecoder`, `WebSocketTransport` | Low-level pipe and WebSocket wire transports                                    |
| `connection.drain(options)` (`DrainOptions`)         | Waits for in-flight CDP requests on a connection or session to settle cleanly   |
