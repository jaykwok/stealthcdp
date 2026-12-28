# Trusted Input, Pacing & Presentation (`stealthcdp`)

[简体中文](./zh-CN/input.md)

`stealthcdp` dispatches trusted CDP input (`Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`, `Input.dispatchDragEvent`, `Input.insertText`, `Input.imeSetComposition`) with frame-lifecycle safety, automatic key/button cleanup, and optional reproducible `'human'` pacing.

## Choosing an Input Policy (`instant` vs `human`)

Configure `InputPolicy` at launch (`Browser.launch({ inputPolicy })`), per context (`context.setDefaultInputPolicy(policy)`), or per tab (`tab.setInputPolicy(policy)`).

| Option         | Values                                 | Default      | When to Change It                                                                                                         |
| -------------- | -------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `mode`         | `'instant'` \| `'human'`               | `'instant'`  | Use `'human'` for Fitts/minimum-jerk mouse paths, tremor & typing pacing                                                  |
| `seed`         | 32-bit integer                         | random       | Fix a Mulberry32 seed for deterministic replay in tests                                                                   |
| `typing`       | `'auto'` \| `'keys'` \| `'insertText'` | `'auto'`     | In `'human'` mode sends real key events for US-ASCII and `insertText` for non-ASCII; `'instant'` always uses `insertText` |
| `scroll`       | `'auto'` \| `'wheel'` \| `'dom'`       | `'auto'`     | Force `'wheel'` for gesture-sensitive pages or `'dom'` for instant jump                                                   |
| `wheelProfile` | `'trackpad'` \| `'wheel'`              | `'trackpad'` | `'trackpad'` uses momentum curves; `'wheel'` emits discrete notches                                                       |
| `activateTab`  | `'auto'` \| `'never'`                  | `'auto'`     | Set `'never'` to avoid stealing OS window focus on background tabs                                                        |
| `fillCadence`  | `'instant'` \| `'chunked'` \| `'auto'` | `'instant'`  | `'chunked'` splits long text into natural segments with `fillDelay`; `'auto'` chunks only in `'human'` mode               |
| `fillDelay`    | `[minMs, maxMs]` (`0..10000`)          | `[12, 36]`   | Inter-chunk pause range (bounded by operation `timeout`)                                                                  |
| `targetInset`  | `0..0.45`                              | `0.2`        | Inset ratio inside visible client rects when sampling click points                                                        |

```ts
import { Browser } from 'stealthcdp';

await using browser = await Browser.launch({
  inputPolicy: {
    mode: 'human',
    seed: 1337, // reproducible Mulberry32 trajectories & keystroke timing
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

## Mouse, Wheel & Drag Recipes

`tab.mouse` (`Mouse`) tracks cursor position and held buttons per tab:

- `move(x, y, options)` / `click(x, y, options)` / `down()` / `up()`: supports `button` (`'left' | 'right' | 'middle'`) and `clickCount` (`2` for double-click).
- `wheel(deltaX, deltaY, options)`: supports `'trackpad'` momentum and `'wheel'` notches with an optional `onNotch` callback.
- `drag(from, to, steps?, options)` & `element.dragTo(target, { mode })`: in `'auto'` mode, `dragTo` enables CDP HTML5 drag interception (`Input.setInterceptDrags`) and switches to `Input.dispatchDragEvent` whenever Chromium fires `Input.dragIntercepted`, otherwise falling back to pointer dragging.

```ts
const tab = await browser.newTab('https://example.com');
await tab.mouse.move(240, 180);
await tab.mouse.click(240, 180, { button: 'left', clickCount: 1 });
await tab.mouse.wheel(0, 480);
await tab.mouse.drag({ x: 100, y: 100 }, { x: 320, y: 260 });
```

## Keyboard, Grapheme Typing, Chords & IME

`tab.keyboard` (`Keyboard`) segments text with `Intl.Segmenter` so ASCII keys, shifted symbols, newlines (`'\n'` → `'Enter'`), tabs (`'\t'` → `'Tab'`), CJK text, and multi-codepoint emoji clusters dispatch accurately:

- `type(text, options)`: supports `keyDelay` (`[minMs, maxMs]` or custom `KeyDelayFn`), `'human'` key rollover, and `onSegment` checkpoints.
- `press(chord, options)`: handles chords like `'Control+Shift+K'` or `'Meta+A'` (helpers: `parseChord`, `keyDefinition`, `characterKey`, `requiresShift`).
- `compose(task, options)` (`Composition`): drives full IME preedit (`compositionstart` → `compositionupdate` → `compositionend` / cancel) while verifying `document.activeElement` in an isolated world without `Runtime.enable`.

```ts
await tab.keyboard.press('Control+a');
await tab.keyboard.type('Hello world\nNext line\tTabbed', { keyDelay: [20, 65] });
await tab.keyboard.compose(async (composition) => {
  await composition.update('ni', { selectionStart: 0, selectionEnd: 2 });
  await composition.commit('你好');
});
```

## Form Filling & Post-Write Verification

- **Clearing & cadence**: `element.fill(value, options)` supports `clearStrategy: 'auto' | 'dom' | 'shortcut'` and per-call `cadence: 'instant' | 'chunked'`. Chunked insertion avoids splitting adjacent to newlines, inside leading indentation, right after opening brackets/quotes (`` { ( [ " ' ` ``), or leaving 1-character tail chunks.
- **Timing bounds**: `fillDelay` waits only between adjacent chunks (single-chunk inputs have no pause, and long text auto-scales chunk size) and is bounded by `timeout` (and host `operationTimeout` / `--operation-timeout`, default `30000` ms, in MCP).
- **Readback & virtualized editors**: `element.readControlValue()` returns `string | boolean | string[] | null` in one isolated-world call. For hidden/clipped virtualized-editor proxy `<textarea>` elements, `readControlValue()` returns `null` (and MCP `browser_act` reports `valueOmitted: 'proxy-textarea'`) instead of returning a partial proxy buffer.

## Interruption Safety, Background Tabs & `PresentationLease`

- **Navigation guard & cleanup**: If the target frame navigates or detaches mid-action (ignoring unrelated child iframe navigations), pending input aborts immediately and held keys/buttons release cleanly. Failures throw `InputActionError` carrying `InputReport` and `InputCleanupReport`; unconfirmed cleanup escalates to connection-wide `InputBlockedError`.
- **Stall recovery**: Deduplicates in-flight `Page.captureScreenshot` wakeups per session when backgrounded headless tabs stall hit-testing or scrolling.
- **Background rendering (`PresentationLease`)**: Combine `activateTab: 'never'` with `browser.presentationLease(tab.session, options)` when a background task needs bounded `Page.startScreencast` frames without stealing OS focus.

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
    console.error('Dispatched events before failure:', error.report.dispatched);
  }
  throw error;
} finally {
  const report = await lease.close();
  console.log(report.state, report.frames);
}
```
