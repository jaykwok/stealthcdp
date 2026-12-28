# 可信输入、节奏控制与呈现租约（`stealthcdp`）

[English](../input.md)

`stealthcdp` 通过 CDP 派发可信输入（`Input.dispatchMouseEvent`、`Input.dispatchKeyEvent`、`Input.dispatchDragEvent`、`Input.insertText`、`Input.imeSetComposition`），内置帧生命周期守卫、键鼠自动释放清理以及可复现的 `'human'` 拟人节奏。

## 选择输入策略（`instant` 与 `human`）

可在启动时（`Browser.launch({ inputPolicy })`）、上下文级（`context.setDefaultInputPolicy(policy)`）或标签页级（`tab.setInputPolicy(policy)`）配置 `InputPolicy`。

| 选项           | 可选值                                 | 默认值       | 典型调整场景                                                                                      |
| -------------- | -------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------- |
| `mode`         | `'instant'` \| `'human'`               | `'instant'`  | 需要 Fitts/最小加加速度鼠标轨迹、微颤与拟人节奏时切为 `'human'`                                   |
| `seed`         | 32 位整数                              | 随机         | 固定 Mulberry32 种子，使测试与回放轨迹完全可复现                                                  |
| `typing`       | `'auto'` \| `'keys'` \| `'insertText'` | `'auto'`     | `'human'` 模式下对 US-ASCII 发真实按键、非 ASCII 走 `insertText`；`'instant'` 统一走 `insertText` |
| `scroll`       | `'auto'` \| `'wheel'` \| `'dom'`       | `'auto'`     | 手势敏感页面强制 `'wheel'`；快速定位可强制 `'dom'`                                                |
| `wheelProfile` | `'trackpad'` \| `'wheel'`              | `'trackpad'` | `'trackpad'` 模拟触控板动量曲线；`'wheel'` 发送离散滚轮刻度                                       |
| `activateTab`  | `'auto'` \| `'never'`                  | `'auto'`     | 后台任务设为 `'never'`，避免 `Page.bringToFront` 抢占桌面焦点                                     |
| `fillCadence`  | `'instant'` \| `'chunked'` \| `'auto'` | `'instant'`  | `'chunked'` 将长文本按自然边界分段写入并配合 `fillDelay`；`'auto'` 仅在 `'human'` 下分段          |
| `fillDelay`    | `[minMs, maxMs]`（`0..10000`）         | `[12, 36]`   | 分段间停顿范围（受操作 `timeout` 约束）                                                           |
| `targetInset`  | `0..0.45`                              | `0.2`        | 可见矩形内部采样点击坐标的内缩比例                                                                |

```ts
import { Browser } from 'stealthcdp';

await using browser = await Browser.launch({
  inputPolicy: {
    mode: 'human',
    seed: 1337, // 固定 Mulberry32 种子，保证轨迹与按键节奏可复现
    typing: 'auto',
    scroll: 'auto',
    wheelProfile: 'trackpad',
    activateTab: 'auto',
    fillCadence: 'auto',
    fillDelay: [12, 36],
    targetInset: 0.2,
  },
});
```

## 鼠标、滚轮与拖拽用法

`tab.mouse`（`Mouse`）按标签页维护光标坐标与按下状态：

- `move(x, y, options)` / `click(x, y, options)` / `down()` / `up()`：支持 `button`（`'left' | 'right' | 'middle'`）与 `clickCount`（双击传 `2`）。
- `wheel(deltaX, deltaY, options)`：支持 `'trackpad'` 动量滚动与 `'wheel'` 离散刻度（含 `onNotch` 回调）。
- `drag(from, to, steps?, options)` 与 `element.dragTo(target, { mode })`：`'auto'` 模式下 `dragTo` 启用 CDP HTML5 拖拽拦截（`Input.setInterceptDrags`），在 Chromium 触发 `Input.dragIntercepted` 时切换至 `Input.dispatchDragEvent`，否则回退为指针拖拽。

```ts
const tab = await browser.newTab('https://example.com');
await tab.mouse.move(240, 180);
await tab.mouse.click(240, 180, { button: 'left', clickCount: 1 });
await tab.mouse.wheel(0, 480);
await tab.mouse.drag({ x: 100, y: 100 }, { x: 320, y: 260 });
```

## 键盘、字素输入、组合键与 IME

`tab.keyboard`（`Keyboard`）使用 `Intl.Segmenter` 按字素切分文本，准确派发 ASCII 按键、上档符号、换行（`'\n'` → `'Enter'`）、制表符（`'\t'` → `'Tab'`）、中日韩文字与多码点 Emoji：

- `type(text, options)`：支持 `keyDelay`（`[minMs, maxMs]` 或自定义 `KeyDelayFn`）、`'human'` 滚键重叠与 `onSegment` 检查点。
- `press(chord, options)`：支持 `'Control+Shift+K'`、`'Meta+A'` 等组合键（辅助函数：`parseChord`、`keyDefinition`、`characterKey`、`requiresShift`）。
- `compose(task, options)`（`Composition`）：驱动完整 IME 预编辑周期（`compositionstart` → `compositionupdate` → `compositionend` / cancel），在隔离世界中核验 `document.activeElement` 而不触发 `Runtime.enable`。

```ts
await tab.keyboard.press('Control+a');
await tab.keyboard.type('Hello world\nNext line\tTabbed', { keyDelay: [20, 65] });
await tab.keyboard.compose(async (composition) => {
  await composition.update('ni', { selectionStart: 0, selectionEnd: 2 });
  await composition.commit('你好');
});
```

## 表单填写与写后值核验

- **清空与分段策略**：`element.fill(value, options)` 支持 `clearStrategy: 'auto' | 'dom' | 'shortcut'` 与单次 `cadence: 'instant' | 'chunked'`。分块写入避免紧贴换行符、行首缩进内、开括号/引号后（`` { ( [ " ' ` ``）切分，也避免产生 1 字符尾块。
- **耗时上限**：`fillDelay` 仅在相邻分块之间生效（单块无停顿，长文本自动放大分块长度），并受 `timeout`（MCP 下同时受宿主 `operationTimeout` / `--operation-timeout`，默认 `30000` ms）约束。
- **回读与虚拟编辑器保护**：`element.readControlValue()` 在隔离世界中单次返回 `string | boolean | string[] | null`。对于隐藏/折叠的虚拟编辑器代理 `<textarea>`，`readControlValue()` 返回 `null`（MCP `browser_act` 上报 `valueOmitted: 'proxy-textarea'`），避免返回不完整的局部光标缓冲区。

## 中断安全、后台标签页与 `PresentationLease`

- **导航守卫与键鼠回收**：目标帧在动作中途导航或卸载时（顶层操作自动忽略无关子 iframe 导航），挂起步骤立即中止并安全释放已按下的键鼠。失败抛出携带 `InputReport` 与 `InputCleanupReport` 的 `InputActionError`；若清理未获确认，则升级为连接级 `InputBlockedError`。
- **卡顿恢复**：后台无头标签页出现命中测试或滚动停滞时，按会话去重触发 `Page.captureScreenshot` 唤醒合成器。
- **后台保活（`PresentationLease`）**：将 `activateTab: 'never'` 与 `browser.presentationLease(tab.session, options)` 配合使用，可在不抢占桌面焦点的前提下按需拉取有界 `Page.startScreencast` 帧。

```ts
import { InputActionError } from 'stealthcdp';

const lease = browser.presentationLease(tab.session, {
  screencast: { format: 'jpeg', quality: 70 },
  deliver: (frame) => console.log(frame.metadata.timestamp),
});
await lease.start();
try {
  await (await tab.waitForSelector('button')).click();
} catch (error) {
  if (error instanceof InputActionError) {
    console.error('失败前已派发事件数:', error.report.dispatched);
  }
  throw error;
} finally {
  const report = await lease.close();
  console.log(report.state, report.frames);
}
```
