# 原始 CDP 会话与底层原语（`stealthcdp/raw`）

[English](../raw-sessions.md)

`stealthcdp/raw` 面向自行掌控 CDP 域启用边界的进阶调用方，导出原始会话管理、隔离世界池、闭合 Shadow DOM 发现、`DOMSnapshot` 列式视图解析、命中测试与作用域化输入原语。

## 挂载原始会话（`attach: 'none'` 与 `TargetSession`）

通过 `Browser.connect({ endpoint, attach: 'none' })` 或 `Browser.launch({ attach: 'none' })` 建立连接时，`stealthcdp` **不会**在目标上自动启用 `Page`、`DOM`、`Network`、`Fetch` 或 `Runtime`。调用方通过 `browser.attachSession(targetId)` 显式获取 `TargetSession`，完全自主决定发送哪些 CDP 命令。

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

## 传输层、连接排空与协议命令守卫

`stealthcdp/raw` 导出 `Connection`、`Session`、`TargetSession`、`PipeTransport`、`PipeDecoder` 与 `WebSocketTransport`：

- `connection.drain(options)`：等待连接或会话上所有在途 CDP 请求安全排空（`DrainOptions`）。
- `createCommandGuard({ allow, blocked, extraBlocked, onBlocked })` 与 `composeBeforeSend(...)`：在消息进入传输层前拦截命中的 CDP 命令（`blocked` 默认为 `READ_ONLY_BLOCKED_COMMANDS`；`allow` 仅作为已命中阻止规则时的例外——如需默认拒绝的白名单模式，请显式传入 `{ blocked: ['*'], allow: ['Browser.getVersion'] }`）。

## 隔离世界池与闭合 Shadow DOM 穿透

`IsolatedWorld`、`IsolatedWorldPool`、`ObjectGroupScope`、`createIsolatedWorld`、`createIsolatedWorldPool`、`createObjectGroup`、`evaluateIsolated`、`evaluateAcrossFrames` 与 `invalidateIsolatedWorlds` 依靠对象句柄验证并复用隔离执行世界，全程无需 `Runtime.enable`：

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

  // 通过 CDP backendNodeId 检查穿透 closed Shadow DOM（绝不篡改页面 Element.prototype）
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

## `DOMSnapshot` 视图、命中测试与事件监听器查询

在原始会话上进行无副作用的布局与交互检查：

- **`parseDOMSnapshot(snapshot, options)`**：将 `DOMSnapshot.captureSnapshot` 的列式数组封装为零拷贝 `DOMSnapshotView`、`DOMSnapshotDocumentView` 与 `DOMSnapshotNodeView`，支持 CSS 像素与物理像素换算。
- **`hitTestPoint(session, x, y, options)` 与 `inspectScrollContext(session, target, options)`**：跨 open 与 closed Shadow DOM 执行坐标命中测试与滚动容器层级分析（`HitTestResult`、`ScrollContextInfo`）。
- **`getNodeEventListeners(session, target, options)`**：结合隔离世界节点解析封装 `DOMDebugger.getEventListeners`（`NodeEventListener`）。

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

## 作用域化原始输入与输入法合成

使用 `createInputScope`（`InputScope`）、`Composition` 与 `createPresentationLease`（`PresentationLease`）无需实例化 `Tab`，即可在原始 `Session` 或 `TargetSession` 上安全驱动 `Mouse`、`Keyboard` 与输入法预编辑：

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
