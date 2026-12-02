# Trusted Input, Pacing, and Presentation (`stealthcdp`)

[简体中文](./zh-CN/input.md)

`stealthcdp` dispatches trusted browser input over CDP (`Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`, `Input.dispatchDragEvent`, `Input.insertText`, `Input.imeSetComposition`) with frame-lifecycle safety,compositor stall recovery, and configurable `instant` or `human` pacing.

## Input Policy (`instant` vs `human`)

Configure input behavior at launch (`Browser.launch({ inputPolicy })`), per context (`context.setDefaultInputPolicy(policy)`), or per tab (`tab.setInputPolicy(policy)`).

```ts
import { Browser } from 'stealthcdp';

await using browser = await Browser.launch({
  inputPolicy: {
    mode: 'human', // 'instant' | 'human'
    seed: 1337, // deterministic 32-bit Mulberry32 PRNG seed
    typing: 'auto', // 'auto' | 'keys' | 'insertText'
    scroll: 'auto', // 'auto' | 'wheel' | 'dom'
    wheelProfile: 'trackpad', // 'trackpad' | 'wheel'
    activateTab: 'auto', // 'auto' | 'never'
    fillCadence: 'auto', // 'instant' | 'chunked' | 'auto'
    targetInset: 0.2,
  },
});
```

In `'human'` mode:

- **Pointer trajectories**: Uses Fitts's-law movement duration, minimum-jerk velocity profiles, physiological lateral curvature, jittered `7–14ms` step intervals, and micro-tremor on long-distance overshoot corrections.
- **Target sampling**: Samples hit points inside the target's visible client rects (`targetInset`) and verifies pointer hit-testing before pressing.
- **Seeded determinism**: Passing `seed` drives a 32-bit Mulberry32 PRNG so tests and replays produce identical trajectories and keystroke timings.

## Mouse, Wheel, and Drag Operations

`tab.mouse` (`Mouse`) tracks cursor position and pressed buttons per tab:

- `move(x, y, options)`: Smooth trajectory in `'human'` mode; single step in `'instant'` mode.
- `click(x, y, options)` / `dblclick(x, y)` / `down()` / `up()`: Supports `button` (`'left' | 'right' | 'middle'`), `clickCount`, and `modifiers`.
- `wheel(deltaX, deltaY, options)`: Supports `'trackpad'` momentum curves and discrete `'wheel'` notches (`onNotch` hook).
- `drag(from, to, steps?, options)`: Uses adaptive motion-plan steps in `'human'` mode when `steps` is omitted. `element.dragTo(target, { mode })` automatically uses CDP HTML5 drag interception (`Input.setInterceptDrags` + `Input.dispatchDragEvent`) when `draggable="true"` is detected, or pointer drag otherwise.

```ts
const tab = await browser.newTab('https://example.com');
await tab.mouse.move(240, 180);
await tab.mouse.wheel(0, 480);
await tab.mouse.drag({ x: 100, y: 100 }, { x: 320, y: 260 });
```

## Keyboard, Grapheme Typing, Chords, and IME Composition

`tab.keyboard` (`Keyboard`) segments text with `Intl.Segmenter` so ASCII keys, shifted symbols, newlines/tabs, CJK characters, and multi-codepoint emoji clusters are dispatched accurately:

- `type(text, options)`: In `'auto'` / `'keys'` mode, US-ASCII characters dispatch `keyDown`/`keyUp` (`'\n'` maps to `'Enter'` and `'\t'` maps to `'Tab'`), while non-ASCII grapheme clusters use `Input.insertText`. Supports `delay` (`[minMs, maxMs]` or custom `KeyDelayFn`), `rollover` in `'human'` mode, and `onSegment` checkpoints.
- `press(chord, options)`: Supports chords such as `'Control+Shift+K'` or `'Meta+A'` (`parseChord`, `keyDefinition`, `characterKey`, `requiresShift`).
- `compose(steps, options)` & `Composition`: Drives full IME preedit lifecycle (`compositionstart` -> `compositionupdate` -> `compositionend` / cancel) while keeping `document.activeElement` verified in an isolated world without `Runtime.enable`.

```ts
await tab.keyboard.press('Control+A');
await tab.keyboard.type('Hello world\nNext line\tTabbed', { delay: [20, 65] });
await tab.keyboard.compose([
  { text: 'ni', selection: { start: 0, end: 2 } },
  { text: 'nihao', commit: '你好' },
]);
```

## Fill Cadence and Post-Write Verification

`element.fill(value, options)` prepares editable `<input>`, `<textarea>`, and `contenteditable` controls (`clearStrategy: 'auto' | 'dom' | 'shortcut'`), types or inserts text (`cadence: 'instant' | 'chunked' | 'auto'`), and `element.readControlValue()` reads back `{ value, checked, selectedValues, indeterminate }` in a single isolated-world call.

## Interruption Safety, Stall Recovery, and Presentation Leases

Every multi-step input action runs under an internal action guard and compositor recovery monitor:

- **Navigation & frame guard**: If the target frame navigates or detaches mid-sequence (while ignoring unrelated child `<iframe>` navigations when acting on the top-level tab), pending steps abort immediately and pressed keys/buttons are released cleanly (`InputActionError` with `InputReport` / `InputCleanupReport`).
- **Compositor stall recovery**: Deduplicates in-flight `Page.captureScreenshot` wakeups per session when backgrounded headless tabs stall hit-testing or scrolling.
- **Background safety & `PresentationLease`**: Set `activateTab: 'never'` to prevent `Page.bringToFront` from stealing OS window focus. Use `tab.presentationLease(options)` (`PresentationLease`) when a task temporarily requires foreground visibility, window bounds, or `Page.startScreencast` frames, restoring prior state on `release()`.

```ts
await using lease = await tab.presentationLease({
  bringToFront: true,
  screencast: {
    format: 'jpeg',
    quality: 70,
    onFrame: (frame) => console.log(frame.metadata.timestamp),
  },
});
await (await tab.waitForSelector('button')).click();
console.log(lease.report());
```
