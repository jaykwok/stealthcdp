# 原始 CDP 会话与底层原语（`stealthcdp/raw`）

[English](../raw-sessions.md)

当你需要完全自行决定启用哪些 CDP 域（`attach: 'none'`），同时复用 StealthCDP 的隔离世界池、闭合 Shadow DOM 发现、DOMSnapshot 解析器、命中测试、命令守卫与作用域输入时，请使用 `stealthcdp/raw`。

## 何时选择 `stealthcdp/raw` 与 `stealthcdp`

| 需求场景                                    | 推荐入口         | 原因                                                                            |
| ------------------------------------------- | ---------------- | ------------------------------------------------------------------------------- |
| 常规业务自动化（导航、点击、表单、网络）    | `stealthcdp`     | 自动管理 `Tab`、`Frame`、OOPIF 与常规重试                                       |
| 零自动启用域（`attach: 'none'`）            | `stealthcdp/raw` | 除非调用方显式发送，绝不自动启用 `Page`/`DOM`/`Network`/`Fetch`/`Runtime`       |
| 严格 CDP 白名单/黑名单（`beforeSend` 守卫） | `stealthcdp/raw` | `createCommandGuard` 在任何帧离开传输层前即拦截                                 |
| 自研 DevTools 工具或自定义协议驱动          | `stealthcdp/raw` | 直接复用 `TargetSession`、`IsolatedWorldPool`、`parseDOMSnapshot`、`InputScope` |

## 1. 零自动启用附着、命令守卫与窗口控制

使用 `attach: 'none'` 启动或连接浏览器，通过 `browser.attachSession(targetId)` 显式附着 `TargetSession`，并用 `createCommandGuard` + `composeBeforeSend` 拦截出站命令：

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

> 提示：如需默认拒绝白名单，可传 `createCommandGuard({ blocked: ['*'], allow: ['Browser.getVersion', 'Target.getTargets'] })`。`createCommandGuard` 支持 `{ allow, blocked, extraBlocked, onBlocked }`。

## 2. 隔离世界与闭合 Shadow DOM

`IsolatedWorldPool`、`IsolatedWorld`、`ObjectGroupScope`、`evaluateIsolated` 与 `invalidateIsolatedWorlds` 在不发送 `Runtime.enable` 的前提下管理可复用隔离世界，支持 `'guard'`（默认，不可枚举世界守卫令牌）或 `'none'` 校验模式：

```ts
import { IsolatedWorldPool } from 'stealthcdp/raw';

const pool = new IsolatedWorldPool(session);
try {
  const title = await pool.evaluate(frameId, () => document.title);

  // 通过 CDP backendNodeId 探测并查询闭合 Shadow DOM（零 Element.prototype 篡改）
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

## 3. DOMSnapshot 视图、命中测试与事件监听器

在不修改页面 DOM 状态的前提下完成布局、滚动容器与事件监听器分析：

- **`parseDOMSnapshot(snapshot, options)`**：将 `DOMSnapshot.captureSnapshot` 列式数组零拷贝封装为 `DOMSnapshotView`、`DOMSnapshotDocumentView` 与 `DOMSnapshotNodeView`，支持 CSS/设备像素换算。
- **`hitTestPoint(session, x, y, options)`** 与 **`inspectScrollContext(session, target, options)`**：跨 open 与 closed Shadow DOM 执行坐标命中与滚动容器查询（`HitTestResult`、`ScrollContextInfo`）。
- **`getNodeEventListeners(session, target, options)`**：封装 `DOMDebugger.getEventListeners`（`NodeEventListener`），默认解析只读主世界句柄以读取页面监听器（如需检查隔离世界监听器可显式传 `{ world }` 或 `{ executionContextId }`）。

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

## 4. 作用域原始输入、IME 与 `PresentationLease`

通过 `createInputScope`（`InputScope`）与 `PresentationLease`，无需构造 `Tab` 即可直接在原始 `Session` / `TargetSession` 上驱动 `Mouse`、`Keyboard` 与 `Composition`（若 `Composition` 取消未获确认，将升级为连接级 `InputBlockedError`）：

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

## 5. 传输层与优雅排空

| 导出符号                                             | 用途说明                                    |
| ---------------------------------------------------- | ------------------------------------------- |
| `Connection`、`Session`、`TargetSession`             | 多路复用 CDP 协议连接、域会话与显式目标句柄 |
| `PipeTransport`、`PipeDecoder`、`WebSocketTransport` | 底层 Pipe 与 WebSocket 传输实现             |
| `connection.drain(options)`（`DrainOptions`）        | 等待连接或会话上的在途 CDP 请求全部干净落定 |
