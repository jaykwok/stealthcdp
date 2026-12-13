# Changelog

All notable changes to **StealthCDP** (`stealthcdp`) are recorded here. The project follows [Semantic Versioning](https://semver.org/); before `1.0.0`, minor versions may contain breaking changes.

## 0.2.5 — 2026-12-13

### Fixed

- **Filename materialization for unattached and transient-popup downloads**: Updated `Browser.downloadWillBegin` (`src/browser/browser.ts`) with `unattachedDownloadContext()` so new downloads triggered from unattached tabs (e.g., manual downloads in shared contexts under `--endpoint` / `attach: 'created'`) or short-lived `window.open` / `target="_blank"` popups that have not finished attaching or already closed still materialize their sanitized Chrome-suggested filename and extension on completion (with collision deduplication ` (1)`, ` (2)`, ...) instead of remaining raw GUIDs on disk. Context lookup prioritizes exact `targetInfo.get(frameId)` resolution and falls back to the configured directory only when all live contexts share a single distinct `downloadDirectory`; unattributed downloads validate `guid` (`/^[\w-]+$/`) and never emit `tab.downloads` or disturb MCP download receipts and wait cursors. Updated bilingual download documentation (`docs/api.md`, `docs/zh-CN/api.md`, `docs/mcp.md`, `docs/zh-CN/mcp.md`) and added offline regression tests (`test/unit/browser-lifecycle.test.ts`, `test/unit/mcp-session.test.ts`).

## 0.2.4 — 2026-12-13

### Added

- **Ownership-aware `Network.disable()` & MCP capture teardown**: Added `tab.network.disable()` and internal `acquireCapture()` (`src/page/network.ts`) distinguishing explicit `enable()` calls, internal capture leases, listeners (`responses`/`failures`, `waitForResponse`), in-flight config updates (`setExtraHeaders`, `setCacheEnabled(false)`, `setOffline(true)`), and active overrides, sending `Network.disable` only when no holders remain. `DevtoolsCaptureManager` (`src/mcp/devtools-capture.ts`) now tears down `Network` cleanly on `stop`, tab close, and session `dispose()`, rolls back partial `Network.enable` failures without disturbing other holders, and retains idempotent release retries when teardown is deferred or transiently refused.
- **Factual `DocumentEnvironment` display fields**: Added read-only `window` (`screenX`, `screenY`, `outerWidth`, `outerHeight`), `visibilityState`, and `hasFocus` fields to `DocumentEnvironment` (`src/page/environment.ts`) sampled in the same single isolated-world evaluation.
- **Headful Xvfb & persistent-profile stealth verification**: Added `AUDIT_XVFB=1` (`benchmarks/audit.ts`, `.github/workflows/test.yml`), `intlLocale` / document `Accept-Language` checks and variant-grouped `exceptionSummary` (`benchmarks/audit/page.js`, `benchmarks/audit-checks.ts`, `benchmarks/audit-report.ts`), full-workflow MCP wire-hygiene offline tests (`test/unit/stealth-v024-hygiene.test.ts`), and persistent-profile / Service Worker restart-update / `Browser.connect({ attach: 'created' })` integration tests (`test/integration/persistent-profile-stealth.test.ts`).

### Fixed

- **Bidirectional Worker `BrowserContext` isolation**: Fixed `Browser.resolveWorkerEnvironment()` (`src/browser/browser.ts`) to resolve Chrome's non-empty `defaultBrowserContextId` through `contextMap` instead of comparing against `defaultContext.id` (`undefined`), stopped `resolveContext()` from aliasing unrecognized foreign context IDs to `defaultContext`, excluded unconfirmed foreign tabs and closing (`BrowserContext.isClosing`, `src/browser/context.ts`) or disposed contexts from Worker override resolution, and aligned `README.md`, `README.zh-CN.md`, `docs/environment.md`, `docs/zh-CN/environment.md`, `docs/api.md`, `docs/zh-CN/api.md`, `docs/benchmarks.md`, and `docs/zh-CN/benchmarks.md` with observed Chromium Worker / `Emulation.setLocaleOverride` boundaries.
- **Ephemeral incognito `maskHeadless` Client Hints probe**: `Browser.maskHeadless()` (`src/browser/browser.ts`) now samples native UA-CH on `chrome://version` inside a disposable ephemeral `BrowserContext` (`browser.newContext()`) rather than `defaultContext` so persistent `userDataDir` profiles never record `chrome://version` in browsing history, reporting any probe context disposal failure to `browser.errors`.

## 0.2.3 — 2026-12-13

### Fixed

- **Whole-batch static pre-validation & unified `wait` validation**: Added shared `validateWaitCondition()` and `validateInteractionStep()` (`src/mcp/step-executor.ts`) invoked by `browser_act` (`src/mcp/server.ts`) across every step before dispatching step 0. Invalid `hover` targets, `type` `replace: true` without `ref` or inverted `keyDelay` ranges, unsupported or duplicate-code `press_key` chords, conflicting `scroll` arguments (`ref` + coords, `direction` + deltas, `pages` without `direction`, `to: "intoView"` without `ref`), and empty or conflicting `wait` conditions now fail before any input event is sent, returning `completedSteps: 0`, `stepResults: []`, `failedStepIndex`, `failedStepAction`, and `retryable: false`. `executeWaitCondition()` also now throws `TimeoutError` when `ms` exceeds the remaining wait timeout instead of truncating the delay and falsely reporting `matched: true`.
- **Diff baseline isolation for internal snapshots**: Added internal `updateDiffBaseline = true` on `BrowserMcpSession.snapshot()` (`src/mcp/session.ts`) and passed `false` from MCP `browser://tabs/{tabId}/snapshot` resource reads (`src/mcp/server.ts`) and both main-frame and child-iframe Set-of-Marks (`marks`) screenshots (`src/mcp/marks.ts`) so background resource reads and marked screenshots never overwrite the agent's `diff` baseline.
- **Connection-level `inputBlocked` in session status**: Exposed `inputBlocked: boolean` on `SessionStatus` (`src/mcp/session.ts`, surfaced via `browser://state` and `browser_navigate({ action: "tabs" })`), reporting `true` only on permanent connection-level managed-input blocks (`browser.input.blocked`) without conflating transient cleanup or exposing internal error details.
- **CLI thin-client flag parity**: Added `--offset` on `stealthcdp snap`, `--frame` and `--limit` on `stealthcdp find`, and `--ms`, `--frame`, `--css`, `--xpath`, `--role`, `--name`, `--exact` (alongside `--ref`, `--text`, `--text-gone`, `--url`, `--load-state`, `--state`) on `stealthcdp wait` (`src/mcp/cli-client.ts`, `src/mcp/cli.ts`).
- **Dynamic MCP initialization instructions & low-context docs**: Generated `instructions` in `createBrowserMcpServer` (`src/mcp/server.ts`) dynamically from the actually registered tools (honoring `disabledTools`, `readOnly`, and handoff availability) with a fresh-session workflow starting from `browser_navigate(action="open", snapshot=true)` when available; documented the 3-tool `--disable-tool browser_evaluate,browser_devtools,browser_handoff` low-context setup and new reliability guarantees in `README.md`, `README.zh-CN.md`, `docs/mcp.md`, and `docs/zh-CN/mcp.md`.

## 0.2.2 — 2026-12-10

### Fixed

- **Presentation-recovery screenshots no longer block input cleanup or drop follow-up wake-ups**: `InputAction.recoverPresentation()` (`src/input/action.ts`) now dispatches `Page.captureScreenshot` outside `requestLedger` via `requestLedger.exit(...)` (omitting `[REQUEST_LEDGER]` so `hasLedger` is not written into `detachedLedger`), keeping wire-level tracking in `Connection.drain()` while preventing a stalled or detached wake-up screenshot from failing `InputAction.cleanup` and permanently blocking managed input on the connection. Cross-action coalescing uses a per-target-session `WeakMap<Session, Promise<void>>` cleared on reply or local `cleanupBudget` timeout, and `PresentationRecovery` (`src/input/recovery.ts`) re-checks coalesced requests once the shared attempt settles so subsequent stalled inputs still receive a wake-up frame if they remain unanswered.
- **Best-effort read-only remote object release stays outside the action ledger and cancel wait**: `InputAction.releaseObjects(..., true)` (`releaseReadObjects()`) bypasses `sendCleanup()` and sends `Runtime.releaseObject` / `Runtime.releaseObjectGroup` via `requestLedger.exit(...)` with its own `cleanupBudget` timeout; it only awaits completion while `!this.cleaning` (bounded by the action abort signal) so timeouts, session detaches, or cancellations during or after read-only element probes cannot stall `InputAction.finish()` and block managed input. The best-effort helpers `releaseRemoteObjects()` and `releaseObjectGroup()` (`src/page/runtime.ts`) now also run inside `requestLedger.exit(...)`.
- **Action cleanup timeout & `InputBlockedError` diagnostics**: Added internal `Connection.outstandingSummary()` (`src/protocol/connection.ts`) so `InputAction.drain()` timeouts append only that action's still-answerable CDP method names and counts (e.g., `(pending: Input.dispatchMouseEvent x1)`) without parameters. Added internal `inputBlockedCause()` (`src/mcp/session.ts`) so MCP `toolError()` (`src/mcp/server.ts`) exposes truncated root causes via `causeMessage` (and `causeError` for bare `InputBlockedError`, retaining `causeError: "InputBlockedError"` when wrapped by `InputActionError`) and background `action-failed` events append the bounded cause while keeping `tabInfo().lastInput` free of `cleanupErrors`.

## 0.2.1 — 2026-12-10

### Added

- **Chunked fill inter-chunk delay (`InputPolicy.fillDelay`)**: Added optional `fillDelay?: [number, number]` (`0..10000` ms, default `[12, 36]`) on `InputPolicy` and mirrored it on MCP `browser_devtools` (`action: "input_policy"`, `policy.fillDelay`) without expanding `browser_act`. `fillDelay` waits only between adjacent chunks during effective `'chunked'` fills (single-chunk inputs do not pause and long inputs still auto-scale chunk length, so it does not guarantee a fixed character rate); pauses remain bounded by the operation `timeout`, which in MCP is also capped by `operationTimeout` (default `30000` ms, CLI `--operation-timeout`).
- **`SnapshotDiff.capped`**: Added optional `capped?: boolean` so incremental diff continuation lines preserve the `+` suffix when a snapshot reaches the node limit.

### Fixed

- **Windows headful direct launch visibility**: Changed direct `spawn()` in `BrowserProcess` (`src/browser/launcher.ts`) from hardcoded `windowsHide: true` to `windowsHide: options.headless === true` so non-headless unsupervised launches on Windows remain visible (also added `windowsHide: true` to the `test/fixtures/guardian-host.ts` descendant spawn and `headless: true` to fake-executable startup-diagnostic unit tests).
- **Click effect probe & fallback evidence**: `startClickEffectProbe()` now also observes the clicked element's containing shadow root (`nodeType === 11`, without recursively scanning the document). In `browser_act`, click finalization runs whenever `registerFinalize` is present—even when arming the DOM probe fails—so summary/quiet evidence such as `observedChange: "tab"` is retained while omitting `observedChange` when no evidence exists.
- **Post-action wait failures preserve receipts and partial-step semantics**: `BrowserMcpSession.act()` still rejects with the original `TimeoutError` on post-action wait timeouts/aborts while attaching `{ result, summary }` internally via `actWaitOutcomes` so `browser_act` preserves `newTabs`, `downloads`, and `failedPhase: "wait"` with `retryable: false`. Completed actions report `actionCompleted: true` and are appended to `stepResults`; partially interrupted steps carrying `interruptedBy` match the normal path with `actionCompleted: false`, `stoppedEarly: true`, `stopReason`, stripped partial receipt fields, and exclusion from `completedSteps`.
- **Honest `submit: true` `Enter` receipts & `InputBlockedError` hints**: Reused shared `inputWasSent()` when post-write `Enter` fails so `submitted` is `false` only when `InputActionError` confirms zero input events were dispatched and `'unknown'` otherwise (keeping `retryable: false` and `textWritten: true`). `toolError()` classifies `InputBlockedError` (direct or as `InputActionError.cause`) as `retryable: false` and separates transient `"still in progress"` cleanup delays from permanent connection blocks instead of advising callers to refresh refs.
- **Reject `type --replace` / `replace: true` without `ref`**: Both `stealthcdp type` in the CLI and MCP `browser_act` `type` steps now throw `TypeError` when replace mode is requested without a target `ref` instead of silently appending text.
- **Strict UTF-8 decoding for `batch --stdin`**: Switched stdin decoding to `new TextDecoder('utf-8', { fatal: true })` so malformed byte sequences fail explicitly instead of silently converting to `U+FFFD`.
- **Snapshot pagination footers, structural diffs, and `activeDialog` selection**:
  - Unified full-snapshot and diff continuation footers through `continuationLine()` to separate contiguous offset progress from page-zero pinned rows (e.g., `[1 of 42 nodes (+2 pinned); continue with offset=1]`), and added a `retry with offset=0` hint when `offset >= totalNodes > 0` without emitting a hint on truly empty snapshots.
  - Updated `diffSnapshots()` to report `depth:<old>-><new>` changes and `frame` changes when `childFrameId` is replaced.
  - Updated `activeDialog` selection to prefer in-viewport dialogs over offscreen ones and skip unfocused `0×0` dialog shells unless their subtree holds a visible non-hidden descendant box (traversing across non-hidden `ignored` AX wrappers and deriving `offscreen` from the visible descendant bounds when the shell itself is `0×0`).
- **RTL negative `scrollLeft` edge detection**: Updated `scrollReceipt()` so negative horizontal scroll offsets (`scrollLeft < 0`) compute `atLeft`, `atRight`, and `noMoveReason` against `[-(scrollWidth - clientWidth), 0]` instead of misreporting boundary hits mid-scroll.
- **Strict-directive prologue helper (`hasUseStrictDirective()`)**: Aligned its doc comment with `splitHashbang()`, expanded continuation tokens (`` ` ``, `%`, `<`, `>`, `&`, `|`, `^`, `!=`, `in`, `instanceof`, avoiding ASI statement starters such as bare `!`, `.5`, `++`, and `--`), handled `\\\r\n` escaped CRLF continuations, and recognized U+2028/U+2029 whitespace/line breaks.
- **`Browser.waitEvent()` / `waitForTab()` error preservation & synchronous abort guard**: Keeps a predicate callback's own `TimeoutError` intact instead of replacing it with a wait timeout, and adds a `done` guard with a synchronous `AbortSignal` listener so an abort fired earlier in the same dispatch cycle prevents subsequent predicate execution.
- **Documentation, tool descriptions & minor cleanup**: Clarified in `browser_act` and bilingual `docs/mcp.md` that `observedChange: "dom"` can reflect unrelated updates in the clicked or main frame (advising outcome checks before retrying submits) and documented the host-only timeout boundary when `browser_evaluate` combines `world: "main"` with a `ref`. Clarified in `browser_devtools` and bilingual `docs/mcp.md` that `clear_site_data` works without `stateDir` in writable sessions while `save`/`restore` require it. Noted same-profile serialization in `updateProfileSettings()` JSDoc and removed the unused internal `ActEndpoint` type.

## 0.2.0 — 2026-12-09

### Breaking Changes

- **MCP `browser_act` requires `steps: [...]` and returns a unified step envelope**: Removed the 29 flat single-step mirror fields and `dragSteps` from `browser_act`. Wrap single actions in a 1-element `steps` array; every call now returns `{ completedSteps, totalSteps, stepResults, ...summary }` (plus `stoppedEarly: true`, `stopReason`, and `remainingSteps` when halting early).
  ```json
  // Before (0.1.x)
  { "action": "click", "ref": "e5" }
  // After (0.2.0)
  { "steps": [{ "action": "click", "ref": "e5" }] }
  ```
- **Flat MCP selectors only**: Removed the nested `selector` object from `browser_observe` and `browser_act` `wait` steps. Pass flat fields directly (`css`, `xpath`, `text`, `role`, `name`, `exact`).
- **Canonical MCP response keys (duplicate aliases removed)** and **leaner diff `structuredContent`**:
  - Dropped duplicate aliases in favor of their canonical keys: `marks` (dropped `legend`), `failedStepIndex` (dropped `failedStep`), `diagnostic` (dropped `diagnostics`), `alignment` (dropped `aligned`), `element` on `wait` output (dropped top-level spread), `clicked` (dropped `ref`), `pressed` (dropped `key`), `scrolledTo` (dropped `ref`), and `uploaded` + `ref` (dropped `count`).
  - Incremental `diff` responses omit the duplicate full `snapshot` from `structuredContent` (`attachSnapshot` emits `{ snapshotDiff }`; `browser_observe` emits `{ diff }`).
- **`stealthcdp/raw` surface trim**:
  - Removed the 8 single-line forwarding wrapper exports (`createObjectGroup`, `createIsolatedWorld`, `discoverClosedShadowRoots`, `withClosedShadowRoots`, `createIsolatedWorldPool`, `evaluateAcrossFrames`, `withClosedShadowRootsAcrossFrames`, and `createPresentationLease`) along with `EvaluateAcrossFramesOptions` and `WithClosedShadowRootsAcrossFramesOptions`. Construct `new ObjectGroupScope(session)`, `new IsolatedWorld(session, opts)`, `new IsolatedWorldPool(session, opts)`, and `new PresentationLease(session)` directly and invoke their instance methods (`world.discoverClosedShadowRoots()`, `world.withClosedShadowRoots()`, `pool.evaluateAll()`, `pool.withClosedShadowRootsAll()`).
  - Removed `IsolatedWorld.callOnNodes()` (`IsolatedCallOnNodesOptions`, `SyncNodeCallResult`, `NodeCallResult`).
  - Narrowed `IsolatedWorldVerification` from `'strict' | 'guard' | 'none'` to `'guard' | 'none'` (default `'guard'`; passing `'strict'` throws `TypeError`).
  - Removed `ConnectionObserver.onPerformance` (`PerformanceObservation`).
  - Removed the non-numeric `RemoteObjectId` main-world fallback in `Frame.execute()` (now fails closed with `UnsupportedError`).
  - Replaced the full ECMA-262 strict-directive lexer in `src/page/isolated-world.ts` with a compact directive-prologue helper.
- **Per-page composition recovery removed**: Kept `Composition` and `Keyboard.compose()`, while removing `InputScope.recoverComposition()` and per-page block tracking; unconfirmed composition cancellation now escalates to connection-wide `coordinator.block()`.
- **Narrowed `FillCadence`**: Narrowed `FillCadence` to `'instant' | 'chunked'` and `FillPolicyCadence` to `'instant' | 'chunked' | 'auto'`, removing `FillChunkOptions` custom numeric pacing overrides while preserving grapheme/delimiter-aware default chunked insertion (`splitFillChunks()`) and full `InputPolicy.mode: 'human'` pacing.
- **Removed proxy auto-alignment helpers**: Removed `LaunchOptions.autoAlignEnv`, `resolveProxyEnvironment()`, and `ProxyEnvironmentOptions` (Linux `nativeEnvironment` support remains unchanged).

### Added

- **Agent-native focus, honest receipts, and recovery context**:
  - **Focus**: `Snapshot` and `SnapshotDiff` now surface `activeDialog` (`{ ref, role, name, offscreen? }`, prioritized by visible box, focus containment, `modal: true`, and document order; also hoisted onto top-level `attachSnapshot` payloads and rendered with a `root="<ref>"` scoping hint). When an unscoped first snapshot (`offset === 0`) exceeds `limit`, `sliceWithFocus()` reserves up to 30% (max 48 nodes) to pin trailing `dialog`/`alertdialog` (then `contentinfo` footer) nodes in document order with an explicit total-omitted-count gap marker while keeping `nextOffset` unbroken for contiguous pagination. `SnapshotDiff` retains scroll position summaries, `activeDialog`, pagination metadata (`totalNodes`, `truncated`, `nextOffset`), and `reordered: true` when surviving nodes change relative order so compact diffs stay oriented.
  - **Honest receipts**: `browser_act` `click` steps observe DOM mutations, control-state transitions, URL/navigation changes, dialogs, tab changes, downloads, settle resource loads, and deep focus shifts in an isolated world (flushing pending `MutationObserver` records via `takeRecords()`) and emit `observedChange` (`'navigation' | 'dialog' | 'tab' | 'download' | 'state' | 'dom' | 'resource' | 'focus-only' | 'none'`), separating input delivery and focus blur from stronger page changes. Unmoved `scroll` receipts (`moved: false`) now emit `noMoveReason` (`'not-scrollable' | 'at-boundary' | 'obscured-or-wrong-target' | 'blocked-or-intercepted'`).
  - **Recovery & guidance**: `browser_act` excludes dialog-blocked in-flight steps from `completedSteps` (reporting `pendingSteps` separately), preserves `completedSteps` / `stepResults` with `retryable: false` when the shared batch budget expires between steps, marks `fill`/`type` `submit: true` failures after text entry as `retryable: false` (`textWritten: true, submitted: false`), aligns `toolError()` hint text whenever `retryable` is overridden to `false`, aggregates deduplicated `newTabs` and `downloads` across every executed step in a batch, reports unstarted `remainingSteps` when stopping early, and aligns `browser_observe({ action: "snapshot", mode: "diff" })` defaults with `mode: "interactive"` so switching to `diff` hits the cached baseline. `browser_observe` / `browser_act` tool descriptions guide agents toward an initial `interactive` snapshot followed by `snapshotMode: "diff"`.
- **Zero-token CLI batch ergonomics**: Added `stealthcdp batch --stdin` (reads UTF-8 JSON arrays or strict `{ "steps": [...] }` envelopes up to 1 MiB with BOM stripping, rejecting unrecognized top-level keys with guidance to use CLI flags), enabled `--diff` as a `snapshot: true, snapshotMode: "diff"` shortcut across all navigation and interaction CLI subcommands (including `hover` and `dialog`), rejected invalid `stealthcdp dialog` verbs instead of defaulting typos to `accept`, and validated incompatible `--stdin` / `--diff` flags before launching the daemon.

### Fixed

- **MCP snapshot diff value arrows**: Fixed `diffSnapshots()` repeating `old.value` on both sides of value transitions (`old -> old` is now `old -> new`).
- **MCP `clear_site_data` reachability without `stateDir`**: Kept `storage_state` in non-read-only `browser_devtools` actions when `stateDir` is omitted so `subAction: "clear_site_data"` is callable while `save`/`restore` remain gated on `stateDir`.
- **MCP screenshot `saveAs` path containment**: Hardened both screenshot save branches through a shared helper reusing `sanitizeDownloadFilename()` strict identity checking, canonical `realpath()` containment, and exclusive-temp atomic writes (`writeFileAtomic`).
- **Standalone stdio lease retention & batch `browser_act` polish**: Retained and released the bound lease inside `serveBrowserMcpStdio()`, unified single-step and batch `browser_act` execution so opener-snapshot fallback on `tabClosed` applies consistently, included `ms` in the `browser_observe` `wait` error message, and routed `resumeCondition` validation through `toolError()`.
- **Eliminated full-tree `DOM.getDocument` in `query()`**: Replaced the session-wide `DOM.getDocument({ depth: -1, pierce: true })` scan in `src/dom/query.ts` with a shared frame-scoped `discoverFrameClosedShadowRoots()` helper (`Runtime.callFunctionOn` + `DOM.describeNode`), expiring cached scans against `CLOSED_SHADOW_SCAN_TTL` and forcing a single refresh when `domRevision` stays `0` and a cached root fails to resolve or returns zero matches.
- **Process exit, proxy close retry & Windows guardian compilation isolation**:
  - Updated `BrowserProcess.endBound` to terminate disposable temporary-profile process groups with `SIGKILL` during Node.js's synchronous `exit` hook while keeping `SIGTERM` for persistent `userDataDir` profiles.
  - Reset `ProxyForwarder.close()`'s cached promise on rejection so failed teardown can be retried.
  - Decoupled shared Windows guardian PowerShell compilation from the first caller's timeout/`AbortSignal` so cancelling one caller does not abort concurrent waiters, clearing the in-flight map entry via `.then(clear, clear)` so deleted disk cache entries are recompiled without emitting an unhandled rejection when compilation fails.
  - Switched `BrowserContext.storageState({ path })` to atomic `0o600` file writes via `writeFileAtomic()`.
- **MCP download delegate documentation**: Documented in English and Simplified Chinese MCP guides that `Browser.setDownloadBehavior` installs Chromium's DevTools download delegate (which does not forward native open actions), and noted `--no-download-dir` plus profile `Preferences` (e.g., via `updateProfileSettings()`) for headful dedicated profiles that require Chrome's native download bubble.

### Changed

- **Low-trace hygiene & hot-path trimming**:
  - Switched `browser_evaluate` when combining `world: 'main'` and `ref` to bind `el` directly via `Runtime.callFunctionOn`, avoiding transient `Object.defineProperty(globalThis, ...)` writes in the page's main world (`world: 'isolated'` retains the `Runtime.evaluate` path with renderer `executionTimeout`).
  - Consolidated remaining page-injected browser functions (`describeElement`, `checkRefState`, `diagnoseObstructionInFrame` reusing `shadow.isInComposedTree`, `observeSpaQuietWindow`, `startClickEffectProbe`, `finishClickEffectProbe`, `pageFetch`, `abortPageFetch`, and `waitForFrameInPage`) into `src/dom/browser-runtime.ts` under the isolated `vm.runInContext` gate in `scripts/check-browser-runtime.ts`.
  - Removed the redundant pre-call `function(){return this.isConnected}` round-trip in `Element.withWorldObject()` for internal callers that already verify connectivity inline (`evaluateDeclaration`, `waitForFrameBeforeNextNotch`, `readWheelBox`, and `checkWheelTargetSafe`).
- **Internal deduplication & codebase slimming (`src/` reduced from 38,828 to 36,655 lines across 80 files, −2,173 net lines vs `0.1.3`)**:
  - Consolidated `IsolatedWorld` singleflight slot creation, retry loops, guard checks, `evaluate()` dispatch tails, option normalization, `ObjectGroupScope` confirmation wait state, and `execution-context.ts` `isNodeGone` mapping; removed obsolete `syncAutoAttach`/`needsPreScriptPause` toggle remnants; unified probe/navigation/attachment helpers across `src/page/`, `src/protocol/connection.ts`, and `src/transport/`.
  - Added shared `lateGroupRelease` / `resolveBackendNode(s)` helpers in `src/page/runtime.ts`, `src/fs-utils.ts` (`isPidAlive`, `createExclusiveFile`, `writeExclusiveFile`, `writeFileAtomic`, `removeIfUnchanged`), `asDisconnected` in `src/protocol/errors.ts`, `applyWorkerEnvironmentOverrides` in `src/page/environment.ts`, and `nonNegativeInt`, `positiveTimeout`, `matchGlob`, `GRAPHEME_SEGMENTER`, and optional `poll()` interval in `src/utils.ts`.
  - Removed unused `mayContainClosedShadowHost()`, deduplicated `isProxyBufferTextarea()`, `checkComposedHit()`, quad homography / OOPIF viewport projection, `Element` editable-prep / polling helpers, scroll-geometry browser snippets (`SCROLL_GEOMETRY_HELPERS_BODY`), and `locator.ts` single-element filter branching across `src/dom/`.
  - Factored `input.ts` / `behavior.ts` / `action.ts` / `composition.ts` wrappers, `launcher.ts` channel table and lock helpers, `browser.ts` / `context.ts` / `tab-scope.ts` lifecycle helpers, and direct execution of the content-addressed cached Windows guardian executable.
  - Hoisted shared `browser_act` Zod schemas with `z.infer<>` types, deduplicated `step-executor.ts` scroll/text-edit/guard wrappers, routed MCP ARIA role queries through `BrowserMcpSession.findByRole()` backed by `queryByRole(..., axOut)`, and shared socket auth exchange, `isOwnerOnlyRealDir()`, `readJsonBody()`, `observeStream()`, and dual-era stdio wiring across `src/mcp/`.

## 0.1.3 — 2026-12-09

### Changed

- **CLI default download directory**: Non-`--read-only` CLI-launched browsers (including `--user-data-dir`) now default `downloadDir` to `~/Downloads/stealthcdp` (override with `--download-dir`, disable with `--no-download-dir`, and logged in socket/HTTP startup output). Programmatic APIs and `--endpoint` connections to external browsers remain strictly opt-in.
- **2025-era HTTP MCP session capacity**: Raised the default `maxSessionsPerLease` from `4` to `16` (matching `maxRequestsPerLease`), exposed `--max-sessions-per-lease` and `--session-idle-ms` on the CLI (requiring `--mcp-transport http`), and synchronously sweep expired idle sessions right before returning HTTP `429` without altering the active capacity contract for non-expired sessions.

### Fixed

- **Sanitized original filenames for completed downloads**: Kept CDP `allowAndName` silent downloads and atomically materialize completed files under sanitized `suggestedFilename` values (`sanitizeDownloadFilename()` / `Download.filename`) with incremental collision suffixes (`name (1).ext`, ...) before emitting completion updates. Uses `link()` + `unlink()` on hardlink-capable filesystems and falls back to `copyFile(..., COPYFILE_EXCL)` + `unlink()` otherwise, sanitizes traversal/illegal characters and Windows reserved device names (including multi-extension stems and superscript digits, checked after UTF-8 byte clamping with byte budget reserved), and updates MCP `DownloadEntry.file` to the final sanitized basename.
- **MCP download initialization & concurrent `getBrowser()` safety**: Configured `Browser.setDownloadBehavior` on already-attached tab contexts during `getBrowser()` and `resolveTab()` (with concurrent deduplication and retry on failure) without eagerly modifying `browser.defaultContext` when no tabs are attached. Unified browser launch/acquisition, abort checks, download context preparation, watcher registration, and rollback cleanup inside the shared `opening` Promise so concurrent callers and `dispose()` observe the same settled outcome.

## 0.1.2 — 2026-12-02

### Fixed

- **Proxy `<textarea>` receipts & grapheme-safe chunked fill**:
  - Separated virtualized proxy-buffer detection from shortcut-clearing heuristics in `prepareEditableElement` and `readElementControlValue`, adding axis-matched collapsed `overflow: hidden|clip` ancestor detection (capped at 6 levels).
  - Read back wrapper-resolved edits by exact DOM child path (`childTarget`) rather than guessing `activeElement`, so sibling focus shifts never misreport another control's value, while true proxy `<textarea>` buffers return `null` and annotate MCP `browser_act` `fill`/`type` receipts with `valueOmitted: 'proxy-textarea'` only on a clean same-document read.
  - Updated `splitFillChunks` to segment by Unicode grapheme clusters (`Intl.Segmenter`), avoiding cuts after opening brackets/quotes, across ZWJ emoji or `\r\n` pairs, or leaving 1-grapheme tail chunks when `chunkSize` minimum is `>= 2`.
- **CLI daemon permissions, lockfile safety & authenticated shutdown**:
  - Preserved caller-owned existing directory permissions on Unix when `STEALTHCDP_CLI_STATE` points outside the default private directory, isolated Unix socket paths per state file with `lstat().isSocket()` checks before cleanup, and kept non-socket files untouched.
  - Hardened daemon lock acquisition against newly-created empty lock races, concurrent `.reclaim` deletion, and non-file/unreadable lock paths (failing fast instead of spinning past the 10s deadline).
  - Included authenticated server `pid` in local socket auth/shutdown replies, refused unverified `process.kill` signals during `daemon stop`, and preserved state files for retry when an active endpoint times out instead of returning `ENOENT`/`ECONNREFUSED`.
- **Retryable close paths & long-lived MCP session memory bounds**:
  - Made `BrowserContext.close()`, `BrowserPool.close()`/`reap()`, and `BrowserSessionManager.close()` retain failed-close resources for retry (including owned `Browser` processes whose CDP connection disconnected before process teardown failed).
  - Pruned closed tab aliases from `McpRegistry` while preserving aliases pinned by live popup openers or bounded download records, exposed `retainedTabAliases` on `SessionStatus` and `benchmarks/soak.ts`, and prevented `tab-closed`/summary events from re-minting closed aliases.
- **State encryption diagnostics & documentation clarity**:
  - Improved `decryptState()` and MCP `readState()` error messages for unrecognized non-JSON state headers to clearly reference `SCDPSTA1` and re-exporting states created before `0.1.1`.
  - Clarified `createCommandGuard` default-deny allowlist usage (`{ blocked: ['*'], allow: [...] }`) and MCP `steps` sequential fail-fast (non-rollback) / post-write sampling semantics across English and Simplified Chinese docs and tool schemas.

## 0.1.1 — 2026-12-02

### Fixed

- **CLI production dependency & Unix bin invocation**:
  - Moved `@modelcontextprotocol/client` from `devDependencies` to `dependencies` so `stealthcdp` and `stealthcdp-mcp` run in production-only installs (`npm install --omit=dev`).
  - Normalized `process.argv[1]` with `realpathSync()` in `src/mcp/cli.ts` so symlinked Unix/macOS `node_modules/.bin/stealthcdp*` and `npx` invocations execute `main()` instead of exiting silently, and scoped `-h`/`-v` checks so CLI subcommand arguments are not intercepted.
- **CLI daemon lifecycle & subcommand parsing**:
  - Serialized `ensureDaemon()` and `daemon stop` with an exclusive lockfile, atomic state-file writes, and `realpath()` resolution for Unix socket directories.
  - Added authenticated local socket shutdown (`daemon stop`) so Windows daemons close owned browsers gracefully and stale state files never signal recycled OS PIDs.
  - Fixed `stealthcdp close --tab <id>` (previously discarded `--tab` and closed the browser), registered `--all` as a boolean flag, and rejected unknown `--flags` explicitly.
- **Strict TypeScript declarations (`skipLibCheck: false`)**:
  - Removed `@internal` `StartupTracker` and `PointerState` references from public `BrowserProcess.start` and `Mouse` constructor `.d.ts` signatures and added `scripts/check-dist-types.ts` to `npm run test:dist`.
- **Documentation & cleanup**:
  - Fixed all failing TypeScript code examples and API descriptions across English and Simplified Chinese guides and added automated TS snippet type-checking to `scripts/check-docs.ts`.
  - Updated `npx` examples in README and MCP guides to `npx -y --package=stealthcdp stealthcdp-mcp` and corrected the CLI subcommand count (25 browser subcommands plus `daemon`).
  - Removed the legacy comparison benchmark (`benchmarks/compare`), renamed internal wrapper/guard prefixes (`__nd_*` -> `__scdp_*`, `ndg:` -> `scdp:`), and switched encrypted storage state files to the new `SCDPSTA1` magic header (breaking change from 0.1.0 and earlier state files).
- **Test suite & CI determinism**:
  - Guarded `Element.select()` against running after its input-queue acquisition timeout/abort has already rejected due to timer jitter.
  - Audited and hardened unit/integration tests and Windows close diagnostics against timing races, event-delivery barriers, OOPIF readiness windows, background idle-sweep interference, and resource cleanup leaks.

## 0.1.0 — 2026-12-02

Initial release of **StealthCDP** (`stealthcdp`), the agent-native, low-trace successor to `nodriver-ts`.

### Highlights

- **Split high-level and raw CDP entry points (`stealthcdp` & `stealthcdp/raw`)**:
  - `stealthcdp` exports high-level `Browser`, `BrowserContext`, `Tab`, `TabScope`, `Frame`, `Element`, `Locator`, `JSHandle`, `Network`, `Route`, `Download`, `Mouse`, `Keyboard`, AES-256-GCM state encryption (`encryptState` / `decryptState`), and `StealthCdpError` hierarchy with `"stripInternal": true` `.d.ts` output.
  - `stealthcdp/raw` exports `Connection`, `Session`, `TargetSession`, `PipeTransport`, `WebSocketTransport`, `IsolatedWorld`, `IsolatedWorldPool`, `withClosedShadowRoots`, `InputScope`, `Composition`, `PresentationLease`, `parseDOMSnapshot`, `hitTestPoint`, `inspectScrollContext`, `getNodeEventListeners`, `waitForFrame`, `setWindowState`, and `createCommandGuard`.
  - `stealthcdp/testing` exports the deterministic offline `ScriptedChrome` harness.
- **Quiet CDP & low-trace environment alignment**:
  - Zero `Runtime.enable`, `Runtime.addBinding`, `Console.enable`, `Debugger.enable`, or `DOM.getDocument` on default paths; isolated-world helpers live in zero-capture `src/dom/browser-runtime.ts` verified by AST gate.
  - Scoped `Target.setAutoAttach` tracks cross-origin OOPIFs and Dedicated Workers cleanly while keeping browser-root Shared/Service Worker auto-attach lazy until `maskHeadless` or `setEnvironment` is configured.
  - `Tab.setEnvironment()` preserves native HiDPI `devicePixelRatio` when `deviceScaleFactor` is omitted (`0`) and—together with `maskHeadless: true`—synchronizes UA, UA-CH, locale, and timezone across pages, OOPIFs, Dedicated Workers, Shared Workers, and Service Workers before script execution.
- **Realistic, interruption-safe input (`human` & `instant` policies)**:
  - 32-bit Mulberry32 seeded PRNG, Fitts/minimum-jerk pointer trajectories, `7–14ms` jittered step timing, overshoot micro-tremor, HTML5 (`Input.setInterceptDrags` + `Input.dispatchDragEvent`) and pointer `dragTo`, grapheme-segmented keyboard typing (`\n` -> `Enter`, `\t` -> `Tab`), IME `Composition`, and deduplicated `Page.captureScreenshot` compositor stall recovery.
- **Agent-native 6-tool MCP server & zero-token CLI (`stealthcdp` & `stealthcdp-mcp`)**:
  - 6 orthogonal MCP tools (`browser_navigate`, `browser_observe`, `browser_act`, `browser_evaluate`, `browser_devtools`, `browser_handoff`) with post-write control value receipts, incremental `diff` snapshots, inline `[frame=f2]` markers, Set-of-Marks screenshots, `staleCandidates` recovery hints, and `world: 'isolated'` default evaluation.
  - Single-endpoint automatic negotiation of MCP `2026-07-28` and `2025-11-25` / `2025-06-18` across `stdio`, Streamable HTTP `/mcp`, and local `socket`.
  - Zero-token CLI thin client (`stealthcdp daemon start|stop|status` plus 24 shell subcommands: `open`, `goto`, `snap`, `find`, `wait`, `shot`, `click`, `fill`, `type`, `press`, `select`, `check`, `hover`, `drag`, `scroll`, `dialog`, `batch`, `eval`, `net`, `console`).
