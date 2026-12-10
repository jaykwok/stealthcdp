# 可信输入、节奏控制与展示租约（`stealthcdp`）

[English](../input.md)

`stealthcdp` 通过 CDP 原生输入指令（`Input.dispatchMouseEvent`、`Input.dispatchKeyEvent`、`Input.dispatchDragEvent`、`Input.insertText`、`Input.imeSetComposition`）派发浏览器可信事件（`event.isTrusted === true`），内置 Frame 生命周期守卫、合成器卡顿恢复以及可配置的 `instant` / `human` 节奏模型。

## 输入策略（`instant` 与 `human`）

可在启动时（`Browser.launch({ inputPolicy })`）、上下文级（`context.setDefaultInputPolicy(policy)`）或标签页级（`tab.setInputPolicy(policy)`）配置 `InputPolicy`。

```ts
import { Browser } from 'stealthcdp';

await using browser = await Browser.launch({
  inputPolicy: {
    mode: 'human', // 'instant' | 'human'
    seed: 1337, // 确定性 32 位 Mulberry32 伪随机数种子
    typing: 'auto', // 'auto' | 'keys' | 'insertText'
    scroll: 'auto', // 'auto' | 'wheel' | 'dom'
    wheelProfile: 'trackpad', // 'trackpad' | 'wheel'
    activateTab: 'auto', // 'auto' | 'never'
    fillCadence: 'auto', // 'instant' | 'chunked' | 'auto'
    fillDelay: [12, 36], // 分块 fill 块间停顿区间（ms，0..10000）
    targetInset: 0.2,
  },
});
```

在 `'human'` 模式下：

- **指针轨迹**：结合 Fitts 定律运动时长、最小加加速度（minimum-jerk）速度曲线、生理横向弧度、`7–14ms` 抖动步进采样间隔，以及远距离过冲修正时的微颤（micro-tremor）。
- **落点采样**：在目标元素的可见客户区矩形（`targetInset`）内采样落点，并在按下前执行命中校验（hit-test）。
- **可复现随机性**：传入 `seed` 时由 32 位 Mulberry32 PRNG 驱动，保证测试与回放生成完全一致的轨迹和按键间隔。

## 鼠标、滚轮与拖拽

`tab.mouse`（`Mouse`）按标签页维护光标坐标与按键状态：

- `move(x, y, options)`：`'human'` 模式下生成平滑轨迹，`'instant'` 模式下单步直达。
- `click(x, y, options)` / `down()` / `up()`：支持 `button`（`'left' | 'right' | 'middle'`）与 `clickCount`（传 `clickCount: 2` 执行双击）。
- `wheel(deltaX, deltaY, options)`：支持 `'trackpad'` 惯性曲线与离散 `'wheel'` 刻度（`onNotch` 回调）。
- `drag(from, to, steps?, options)`：省略 `steps` 时在 `'human'` 模式下自动按运动规划步数插值。`element.dragTo(target, { mode })` 在检测到 `draggable="true"` 时自动切换 CDP HTML5 拖拽拦截（`Input.setInterceptDrags` + `Input.dispatchDragEvent`），否则执行指针拖拽。

```ts
const tab = await browser.newTab('https://example.com');
await tab.mouse.move(240, 180);
await tab.mouse.wheel(0, 480);
await tab.mouse.drag({ x: 100, y: 100 }, { x: 320, y: 260 });
```

## 键盘、字素输入、组合键与输入法合成

`tab.keyboard`（`Keyboard`）使用 `Intl.Segmenter` 切分字素簇，准确处理 ASCII 按键、Shift 符号、换行与制表符、中日韩文字及多码点 Emoji：

- `type(text, options)`：在 `'auto'` / `'keys'` 模式下，US-ASCII 字符派发完整 `keyDown`/`keyUp`（其中 `'\n'` 自动映射为 `'Enter'`，`'\t'` 映射为 `'Tab'`），非 ASCII 字素簇使用 `Input.insertText`。支持 `keyDelay`（`[minMs, maxMs]` 或自定义 `KeyDelayFn`）、`'human'` 双键交叠（rollover）及 `onSegment` 检查点。
- `press(chord, options)`：支持 `'Control+Shift+K'`、`'Meta+A'` 等组合键（底层辅助函数 `parseChord`、`keyDefinition`、`characterKey`、`requiresShift` 可由 `stealthcdp/raw` 导入）。
- `compose(task, options)` 与 `Composition`：在不启用 `Runtime.enable` 的前提下，通过隔离世界校验焦点并驱动完整 IME 预编辑生命周期（`compositionstart` -> `compositionupdate` -> `compositionend` / 取消）。

```ts
await tab.keyboard.press('Control+A');
await tab.keyboard.type('Hello world\nNext line\tTabbed', { keyDelay: [20, 65] });
await tab.keyboard.compose(async (composition) => {
  await composition.update('ni', { selectionStart: 0, selectionEnd: 2 });
  await composition.commit('你好');
});
```

## 填充节奏与写入后状态回读

`element.fill(value, options)` 自动聚焦并清空可编辑 `<input>`、`<textarea>` 与 `contenteditable` 控件（`clearStrategy: 'auto' | 'dom' | 'shortcut'`），单次调用按 `cadence: 'instant' | 'chunked'` 输入文本（`InputPolicy.fillCadence` 支持 `'auto'`，并可通过 `InputPolicy.fillDelay: [minMs, maxMs]` 调整相邻文本块之间的停顿区间，范围 `0..10000`，默认 `[12, 36]`）；`fillDelay` 仅在块与块之间等待（单块文本无停顿，长文本会自动放大块长，因此不保证固定字符速率），且停顿受操作 `timeout` 约束，在 MCP 中还受宿主 `operationTimeout` 封顶（默认 `30000` ms，CLI 对应 `--operation-timeout`）。`element.readControlValue()` 通过单次隔离世界调用回读控件当前值（`string | boolean | string[] | null`）。分块输入会避开换行符前后、行首缩进、开括号/引号（`` { ( [ " ' ` ``）后切分，并避免产生单字符尾块；针对虚拟化编辑器的隐藏/坍缩/裁剪代理 `<textarea>`，`readControlValue()` 返回 `null`，MCP `browser_act` 的 `fill`/`type` 回执也会省略易误导的局部 `value` 并标注 `valueOmitted: 'proxy-textarea'`。

## 中断安全、卡顿恢复与展示租约

多步输入序列全程受动作守卫与合成器恢复器保护：

- **导航与 Frame 守卫**：目标 Frame 在动作中途发生导航或销毁时（顶层标签页操作会忽略无关子 `<iframe>` 的导航噪声），立即中止后续步骤并自动释放已按下的修饰键与鼠标键（抛出附带 `InputReport` / `InputCleanupReport` 的 `InputActionError`）。
- **合成器卡顿恢复**：后台或无头标签页命中测试停滞时，按目标会话合并并发的 `Page.captureScreenshot` 唤醒请求，避免重复截图风暴。
- **后台防抢焦点与 `PresentationLease`**：设置 `activateTab: 'never'` 可禁止 `Page.bringToFront` 抢占系统窗口焦点。确需在不激活前台标签页的前提下临时采集受限的后台 `Page.startScreencast` 帧流时，使用 `browser.presentationLease(tab.session, options)`（`PresentationLease`），并在 `finally` 中调用 `lease.close()` 关闭。

```ts
const lease = browser.presentationLease(tab.session, {
  screencast: { format: 'jpeg', quality: 70 },
  deliver: (frame) => console.log(frame.metadata.timestamp),
});
await lease.start();
try {
  await (await tab.waitForSelector('button')).click();
} finally {
  const report = await lease.close();
  console.log(report.state, report.frames);
}
```
