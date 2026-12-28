# MCP Server & Zero-Token CLI (`stealthcdp`)

[简体中文](./zh-CN/mcp.md)

`stealthcdp` ships an intent-split Model Context Protocol (MCP) server (`stealthcdp-mcp`) and a zero-token thin-client CLI (`stealthcdp`) backed by the exact same typed browser execution kernel.

## Quick Start

### Connect an MCP Client (`stdio`)

Add `stealthcdp-mcp` to Claude Code, Codex, Cursor, or any MCP client. Both MCP `2026-07-28` and `2025-11-25` / `2025-06-18` (`MCP_SUPPORTED_VERSIONS`) negotiate automatically on one endpoint:

```json
{
  "mcpServers": {
    "browser": {
      "command": "npx",
      "args": ["-y", "--package=stealthcdp", "stealthcdp-mcp"]
    }
  }
}
```

### Launch Profiles (CLI Flags)

```bash
# Default stdio MCP server (agent toolset; browser launches lazily on first open)
npx -y --package=stealthcdp stealthcdp-mcp

# Minimal 10-tool core without extensions
npx -y --package=stealthcdp stealthcdp-mcp --extensions none

# Read-only inspect mode attached to an existing Chrome instance
npx -y --package=stealthcdp stealthcdp-mcp --read-only --endpoint http://127.0.0.1:9222 --expose-existing-tabs

# Curated script library without arbitrary inline JS evaluation
npx -y --package=stealthcdp stealthcdp-mcp --script-dir ./scripts --extensions downloads,run_script,network

# Authenticated Streamable HTTP service with human input pacing and remote handoff
STEALTHCDP_MCP_TOKEN="$(openssl rand -hex 32)" \
  npx -y --package=stealthcdp stealthcdp-mcp --http --port 3100 --headful --input-mode human --remote-handoff
```

### Zero-Token Local CLI

```bash
# Start a local daemon (writes a 0600 state file) and run commands without loading MCP schemas
mkdir -p ./scripts ./uploads
printf 'return { title: document.title };\n' > ./scripts/extract.js
stealthcdp daemon start --input-mode human --script-dir ./scripts --upload-dir ./uploads \
  --extensions downloads,evaluate,run_script,network,console,admin

stealthcdp open https://example.com --wait-until domcontentloaded --snapshot true
stealthcdp snap --mode diff
stealthcdp shot preview.jpg
stealthcdp run extract.js --save-as export.json --min-bytes 2
stealthcdp tools
stealthcdp daemon stop
```

## MCP Toolsets & Quick Reference

`createBrowserMcpServer` supports two toolsets (`BROWSER_MCP_TOOLSETS`) over 20 total tools (`BROWSER_MCP_TOOLS`):

- **`toolset: 'agent'` (default)**: Registers **10 core tools** (`AGENT_MCP_TOOLS`) plus host-gated extensions (`AGENT_EXTENSION_TOOLS`). By default only `downloads` (when `downloadDir` is set), `evaluate`, and `handoff` (when available) are active; `fetch`, `run_script`, `network`, `console`, and `admin` are opt-in via `--extensions` / `extensions` (use `--extensions none` or `extensions: []` for the 10 core tools only). Unknown or legacy `disabledTools` values throw `TypeError`, and `disabledTools` never cascades implicitly (use `--read-only` / `toolset: 'inspect'` for strict read-only isolation).
- **`toolset: 'inspect'` (default with `--read-only` / `readOnly: true`)**: Registers strictly the **6 read-only observation tools** (`INSPECT_MCP_TOOLS`, omitting `saveAs`, `returnImage`, `browser_capture`, and `browser_response_body`), plus read-only `browser_network` / `browser_console` only when explicitly listed in `extensions`. Combining `readOnly: true` with `toolset: 'agent'` throws `TypeError`.

| Tool                    | Group       | Summary                                                                                                                                                                                                                                                                                                       |
| ----------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `browser_tabs`          | Observation | Lists tabs (`sessionId`, `tag`, `protected`, `owned`), frames (with `name`), dialogs, `activeTabId`, and `inputBlocked` without launching Chrome (`filter`, `tag`, `onlyOwned`, `onlyCurrentConnection`, `verbose`).                                                                                          |
| `browser_snapshot`      | Observation | Returns `[eN]` refs and `[sN]` snapshot IDs (`interactive` default, `diff`, `viewport`, `full`, `since`, `root` ref or `{ role, name?, exact? }` / `rootCss`, `roles`/`excludeRoles`, `excludeOffscreen`, `maxValueLength`, `includeFrameList`, `frameId`/`frame`, `valueTruncated`/`valueLength`).           |
| `browser_find`          | Observation | Queries open/closed Shadow DOM and frames by `{ role, css, text, xpath }` with optional `visible`/`enabled` filters.                                                                                                                                                                                          |
| `browser_read`          | Observation | Batch-reads live `value` (password-masked; emits `valueTruncated`/`valueLength` over 1,000 chars), `checked`, `selected*`, `disabled`, `readonly`, `visible`, `href`, `text`.                                                                                                                                 |
| `browser_wait`          | Observation | Waits for a document-pinned `condition` (`target`/`ref` default `state: 'visible'`, `url`, `textGone`, `loadState`) or `ms`.                                                                                                                                                                                  |
| `browser_screenshot`    | Observation | Captures viewport, `fullPage`, element (`ref`/`target`+`frame`), or Set-of-Marks (`marks`); defaults to `preset: 'preview'`, supports `original` & `returnImage: false`.                                                                                                                                      |
| `browser_navigate`      | Core write  | `open` (`background`, `tag`, `protected`, `ephemeral: "connection"`, strict CAS `uniqueTag`, `cloneSessionStorageFromTabId`, exited-browser auto-recovery), `goto` (`reloadIfSameDocument`), `back`, `forward`, `reload`, and `tab_meta` (`tag`/`protected`/`uniqueTag`).                                     |
| `browser_act`           | Core write  | Sequential, fail-fast 1–20 `steps` (`click`, `click_at`, `hover`, `fill`, `type`, `press_key`, `select`, `check`, `drag`, `scroll`, `upload`, `wait`; `optional: true` on dynamic `target` steps; inline `fill` `verified`/`valueLength`/`valueTruncated`) + `expect` (compact `modal` summary) + `snapshot`. |
| `browser_dialog`        | Core write  | Accepts or dismisses native JS dialogs on the interrupt lane, with optional post-dialog `snapshot`.                                                                                                                                                                                                           |
| `browser_close_tab`     | Core write  | Closes an explicit `tabId` (rejects `"active"`; refuses `protected` tabs unless `force: true`; supports lock-checked `expectedTag`, `expectedSessionId`, and `onlyOwned` guards).                                                                                                                             |
| `browser_downloads`     | Extension   | `list` / `wait` / `get` downloads with `filter`, `path`, `sizeBytes`, `sha256`, and `wait_start`/`in_progress` diagnostics.                                                                                                                                                                                   |
| `browser_evaluate`      | Extension   | Runs inline JS or sandboxed `--script-dir` `scriptFile` (`frameId`/`frame`, `arg`, `saveAs`, optional follow-up `snapshot`).                                                                                                                                                                                  |
| `browser_fetch`         | Extension   | Executes authenticated isolated-world `fetch()` on the shared per-tab read lane (concurrent on the same tab), supporting inline `text`/`json`/`base64` or streaming binary `saveAs` (`requireOk` defaults to `true` with `saveAs`, `rejectContentTypes`, `contentDispositionFilename`).                       |
| `browser_run_script`    | Extension   | Runs whitelisted `--script-dir` `.js`/`.mjs` scripts without exposing arbitrary inline JS evaluation (`run_script`, supports `concurrency: "parallel"` on the shared read lane without `ref`/`snapshot`, optional `saveAs` and `snapshot`).                                                                   |
| `browser_network`       | Extension   | Reads captured HTTP requests/responses (`durationMs` to response headers or failure, `resourceTypes`, `onlyErrors`).                                                                                                                                                                                          |
| `browser_console`       | Extension   | Reads captured console/page error entries (`levels`, `limit`).                                                                                                                                                                                                                                                |
| `browser_capture`       | Extension   | Starts, stops, or clears `network` / `console` capture channels (writable sessions only).                                                                                                                                                                                                                     |
| `browser_response_body` | Extension   | Reads captured response body bytes by `requestId` (opt-in `--allow-network-body`, writable sessions only).                                                                                                                                                                                                    |
| `browser_handoff`       | Extension   | Pauses agent control for human intervention via MCP elicitation or authenticated HTTP remote viewer.                                                                                                                                                                                                          |
| `browser_admin`         | Extension   | Discriminated-union admin actions: `close_browser`, `input_policy_*`, `environment_*`, and `storage_*` (opt-in `admin`).                                                                                                                                                                                      |

## Common MCP Recipes

### 1. Open, Snapshot Diff, and Batch Actions

Prefer `browser_snapshot` (`mode: 'interactive'` or `'diff'`) over screenshots for DOM navigation. Use `browser_act` to batch related inputs, wait for stabilization, and verify outcomes declaratively in one round-trip:

```json
{
  "steps": [
    {
      "action": "click",
      "target": { "role": "button", "name": "Got it" },
      "optional": true
    },
    { "action": "fill", "target": { "css": "#title" }, "textFile": "title.txt" },
    { "action": "wait", "matchStepIndex": 1, "stableMs": 300 },
    {
      "action": "click",
      "target": { "role": "button", "name": "Submit" },
      "frame": { "name": "checkout" }
    }
  ],
  "expect": { "anyOf": [{ "modal": true }, { "newTab": true }] },
  "snapshot": { "mode": "diff", "excludeOffscreen": true, "includeFrameList": false }
}
```

### 2. Screenshots & Set-of-Marks (`browser_screenshot`)

`browser_screenshot` separates **visual observation**, **lossless archival**, and **disk-only saving** via two orthogonal parameters: `preset` (`"preview"` | `"original"`) and `returnImage` (`true` | `false`).

- **Visual preview by default (`preset: "preview"`)**: MCP, `DaemonClient.screenshot()`, and CLI `shot` all default to `format: "jpeg"`, `quality: 80`, and `maxWidth: 1280` across viewport, `fullPage`, and elements — eliminating HiDPI bloat in one capture. Explicit `format` (e.g. `preset: "preview", format: "png"` for crisp dense text), `quality`, `scale`, or `maxWidth` always take precedence.
- **Lossless original archival (`preset: "original"`)**: Captures full-resolution PNG with no default `maxWidth` cap and **never** silently downgrades PNG to JPEG or re-captures a second frame.
- **Disk-only saving (`saveAs` + `returnImage: false`)**: Writes atomically inside `downloadDir` and returns only compact metadata (`tabId`, `savedAs`, `mimeType`, `bytes`, `width`, `height`) with zero base64 image block or re-encoding overhead (subject to a 32 MB (`32,000,000`-byte) archive ceiling rather than the 4.5 MB (`4,500,000`-byte) inline cap). Known file extensions (`.png`, `.jpg`/`.jpeg`, `.webp`) are validated against the resolved format (and inferred when `format` is omitted).
- **Uniform inline safety cap**: Every inline (`returnImage: true`) screenshot — including `marks`, elements, explicit `scale`, `jpeg`, and `webp` — enforces a uniform **4.5 MB** (`4,500,000`-byte) raw cap (staying safely under Socket's 8 MiB frame limit) with actionable guidance to switch to `preset: "preview"` or `saveAs` + `returnImage: false`.
- **Element captures & Set-of-Marks**: Pass `ref` or dynamic `target` (+ optional `frameId` / `frame`); elements capture with `captureBeyondViewport: true` so tall elements are not clipped. `marks: "interactive" | "all"` draws high-contrast 5×7 bordered badges with automatic collision avoidance (PNG-only; `maxWidth: 1280` under `preview`, uncapped under `original`; supports `includeFrames: true`).

| Mode / Option                   | Compatible With                                                   | Notes                                                                                                    |
| ------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `preset: "preview"` (default)   | Any mode; explicit `format`/`quality`/`scale`/`maxWidth` override | Unified default across MCP, Client, and CLI: `jpeg` q80, `maxWidth: 1280` (`marks` stays `png` at 1280). |
| `preset: "original"`            | Any mode; explicit overrides allowed                              | Lossless full-resolution `png` (pass `--preset original` in CLI); never silently downgrades format.      |
| `fullPage: true`                | `preset`, `format`, `quality`, `scale` or `maxWidth`              | Cannot combine with `ref`, `target`, or `marks`.                                                         |
| `ref` or `target`               | `preset`, `format`, `quality`, `scale` or `maxWidth` (+ `frame`)  | Captures beyond viewport; mutually exclusive with `fullPage`/`marks`.                                    |
| `marks: "interactive"\|"all"`   | `preset`, `includeFrames`, `scale` or `maxWidth`, `format: "png"` | PNG-only; does not advance `browser_snapshot` `diff` baseline.                                           |
| `saveAs` + `returnImage: false` | Any capture mode (writable `downloadDir`)                         | Saves atomically to `downloadDir`; omits base64 block (up to 32 MB).                                     |

```json
{
  "preset": "original",
  "target": { "css": "#invoice-summary" },
  "frame": { "name": "billing" },
  "saveAs": "invoice.png",
  "returnImage": false
}
```

```bash
# Compact visual preview (default) vs full-res local archive vs server-side disk-only archive
stealthcdp shot preview.jpg
stealthcdp shot report.png --preset original
stealthcdp shot full.jpg --full-page
stealthcdp shot card.png --css "#invoice-summary" --frame-name billing
stealthcdp shot marks.png --marks interactive --include-frames
stealthcdp shot --save-as archive.png --preset original  # automatically sets returnImage=false
stealthcdp shot --save-as preview.jpg                    # compressed preview saved server-side only
```

### 3. Whitelisted Scripts & Artifact Saving

Enable `--script-dir ./scripts --extensions run_script` to expose curated scripts without arbitrary inline `eval`. Structured payloads and large binary `Blob` / `ArrayBuffer` returns can be saved directly to `downloadDir` with byte-count bounds:

```json
{
  "scriptFile": "extract.js",
  "arg": { "pid": "123" },
  "saveAs": { "name": "export.json", "overwrite": true, "minBytes": 2 }
}
```

## Execution, Waiting & Recovery Semantics

### Native Multi-Tab Concurrency (`maxConcurrentTabs`)

MCP and CLI servers execute operations on **distinct tabs in parallel by default** using a strict 5-level lock hierarchy (`Session LifecycleBarrier` → `Browser LifecycleBarrier` → per-`targetId` FIFO `OperationQueue` → Browser `ConcurrencyGate` → connection-wide `InputCoordinator`), while the Node.js SDK (`Browser`, `Tab`) and `stealthcdp/raw` retain their free-async semantics:

- **Per-tab exclusive FIFO + writer-preferring shared read lane**: Concurrent calls targeting different `tabId`s (`t1`, `t2`, `t3`) run navigation, waits, snapshots, screenshots, and scripts simultaneously up to `maxConcurrentTabs` (default `4`; pass `--max-concurrent-tabs <n>` or `maxConcurrentTabs` in `BrowserMcpOptions` / `BrowserSessionManagerOptions`). On the same tab, DOM mutations, navigations, and serial scripts remain strictly FIFO, while `browser_fetch` and `browser_run_script({ concurrency: "parallel" })` (without `ref`/`snapshot`) execute concurrently with one another on a writer-preferring shared read lane that mutually excludes navigations/writes without starving them and still obeys `maxConcurrentTabs`. Queued operations on a busy tab wait in that tab's queue without consuming permits needed by other tabs, and aggregate waiting across session and browser scheduler queues is bounded by `queueLimit` (default `32`). Setting `maxConcurrentTabs: 1` restores single-tab serial page execution while preserving interrupt, `active`-binding, and `newTabs` attribution rules.
- **Connection-scoped ephemeral tabs (`ephemeral: "connection"`)**: `browser_navigate({ action: "open", ephemeral: "connection" })` (available over persistent local socket/stdio connections, mutually exclusive with `protected: true` on both `open` and `tab_meta`) binds the opened tab to the active client connection's `ClientScope`. When that connection closes gracefully or crashes (`SIGKILL`), the daemon automatically initiates cleanup of its ephemeral tabs without timers or TTL guesswork (if underlying CDP fails to close a tab, it retains its ephemeral binding and records an `ephemeral-reap-failed` diagnostic event).
- **Shared input & foreground `open` coordination**: Managed mouse/keyboard input and tab activation continue to serialize across the browser connection via `InputCoordinator` (so two tabs never interleave keystrokes or steal focus mid-input, and a monotonic `frontTab` activation epoch prevents stale `Page.bringToFront` replies from corrupting cached focus). `browser_navigate({ action: "open" })` counts against `maxConcurrentTabs` even across consecutive create timeouts (`holdPermit`), keeps early `about:blank` targets unrunnable until `Target.createTarget` replies and synchronously claims their FIFO slot, closes late replies (adopting surviving explicitly created targets if close is refused so `browser_tabs` can recover them), and coordinates foreground `Target.createTarget` with `browser.input` while releasing `browser.input` on caller timeout (`background: true` skips the input lock).
- **Scoped lifecycle barriers & interrupt bypass**: Writer-preferring lifecycle barriers prevent starvation of teardown calls (`session.release()`, `close_browser`, `handoff`, `storage_*`, `recoverExitedBrowser`, and pooled browser teardown) and isolate single-lease release from sibling leases sharing a browser. Interrupt-lane operations (`browser_dialog`, `browser_downloads`, `browser_tabs`, and `browser_handoff` completion) bypass waiting destructive writers while active readers exist so dialog-stuck tabs can always be unblocked, queue behind waiting destructive writers once no readers remain to prevent teardown starvation, and honor tool deadlines when waiting behind active teardown. Post-return cleanup holds (`session.holdCurrent`) keep only the originating tab and its lifecycle read lock held without blocking sibling tabs; `close_tab` timeouts retain only that target's Level-3 FIFO queue (`holdTab`) without holding lifecycle read locks themselves (other requests already admitted past Level 1 still delay graceful `session.release()` until their deadline, whereas `session.dispose()` cancels immediately).
- **Target binding, tab retirement & `newTabs` attribution**: Pass explicit `tabId` (`t1`, `t2`) when driving multiple tabs concurrently. Omitting `tabId` or passing `"active"` resolves and binds a single CDP `targetId` once before queuing (failing with `DisconnectedError` if that tab closes while queued rather than drifting to another tab; sequential calls that depend on an earlier `open` must await it first). Closing a tab immediately retires its queue and rejects unstarted queued calls. Across `session.act`, `browser_act`, and `expect.newTab`, newly opened tabs with an explicit CDP `openerId` attribute strictly to their opener; no-opener tabs (such as `rel="noopener"`) fall back to set-difference only when no competing tab mutation or `open` overlapped at any point during the observation window.

### Controlled Browser Recovery on `open`

When a user manually closes a StealthCDP-launched Chrome window or Chrome crashes, the CDP connection closes and existing commands (`click`, `snap`, `goto`, `act`, `eval`, etc.) continue to fail fast with `DisconnectedError` so stale page state is never masked.

Only writable **`browser_navigate({ action: "open" })`** (including `stealthcdp open`) performs controlled auto-recovery:

- **When recovery runs**: the current session holds an owned Chrome process (`browser.owned`), its CDP connection is closed, and the OS process has exited (or finishes exiting within a brief bounded wait sharing the tool deadline).
- **What recovery does**: runs `beforeAction` approval first (denied approvals cause zero cleanup or launch), releases stale refs/tabs/download cursors/allocations, serializes browser pool teardown across leases so persistent `userDataDir` locks clear before relaunch, acquires a fresh browser, and opens the requested tab.
- **Recovery receipt**: includes `browserRecovered: true` in the result (and in error receipts if post-recovery navigation or `expect` fails, so callers know prior tabs/refs were reset). Normal `open` calls omit `browserRecovered`.
- **When recovery is refused**: Chrome is still running after a transient CDP drop, the browser is an external `--endpoint` connection or handed-off process (`!browser.owned`), `input.blocked` is set on a live connection, `cloneSessionStorageFromTabId` is specified (preventing cross-browser storage derivation), or the session is read-only / `inspect`.
- **Same-origin `sessionStorage` derivation (`cloneSessionStorageFromTabId`)**: `browser_navigate({ action: "open", url, cloneSessionStorageFromTabId })` (CLI `open --clone-session-storage-from-tab-id <tabId>`) runs a two-phase lock-safe flow (never nesting `tab_shared` and `open` permits, so `maxConcurrentTabs: 1` never deadlocks): Phase 1 runs `beforeAction` first, verifies that the source tab is live, non-crashed, dialog-free, in the same session and `BrowserContext`, and strictly same-origin with `url`, and reads `sessionStorage` in an isolated world (2 MiB UTF-8 byte cap; never echoed in logs, receipts, or error messages); Phase 2 re-verifies the exact `(sessionId, browser, context)` identity along with the source tab's liveness and same-origin document identity (disabling browser auto-recovery), creates the tab, seeds non-empty `sessionStorage` in memory via temporary `visitOrigins` before `tab.goto(url)` (never installing `Page.addScriptToEvaluateOnNewDocument`), and automatically closes the new tab on seed or navigation failure (marking `retryable: false` if cleanup close itself fails). Note that StealthCDP never writes derived tokens to SDK state files, though Chrome itself manages its own in-process storage.

### Navigation, Dispatch & Batch Safety

- **Unified deadlines & `DispatchLedger`**: Every tool call enforces one shared deadline spanning queue wait, tab resolution, `beforeAction`, execution, `expect`, and follow-up `snapshot`. Once a mutating or navigation command is sent to the CDP transport, failures/timeouts report `dispatch: "sent"` and `retryable: false` (never falsely claiming `actionCompleted: true`); pre-dispatch rejections, pure `wait` batches, and zero-input no-ops omit `dispatch` and keep natural retryability.
- **Single-pass batch pre-validation**: `browser_act` validates all `steps`, `expect`, and `snapshot` options before step 0, returning `completedSteps: 0`, `failedStepIndex`, `failedStepAction`, and `retryable: false` with zero input dispatched on static errors.
- **Document pinning & compound safety**: Document-scoped waits (`browser_wait`, `browser_navigate.expect`, `browser_act` `wait` steps, and `browser_act.expect`), relative navigations (`reload`/`back`/`forward`), and dynamic `target` actions pin `(frame, session, generation, documentCommit)` across `beforeAction`, tab activation, and multi-stage input so navigation or frame URL drift never dispatches onto the wrong document or stitches cross-document results.
- **Step verification, `optional` steps, compact modal summaries & inline `fill` receipts**:
  - `browser_act` supports `optional: true` on dynamic `target` `click`, `fill`, `select`, and `check` steps (statically rejecting `ref` and rejecting `matchStepIndex` targeting an optional step). Only pre-dispatch `ActionabilityError` misses (`reason: "target-not-found"` / `"target-hidden"`) are skipped with `{ skipped: true, reason: "target_not_found" | "target_hidden" }`; `skippedSteps` is reported separately from `completedSteps`. Ambiguous targets, disabled/obscured controls, missing frames, `beforeAction`/handoff denials, disconnects, timeouts, cancellations, and post-dispatch errors are **never** skipped.
  - Inline `fill` receipts return `valueLength`, `valueTruncated` (over 500-char preview), and in-page full-text `verified` (computed inside the page without shipping long rich text back to Node; omitted for virtualized `proxy-textarea` editors, non-replace `type`, and sensitive controls, while preserving password and `textFile` redaction).
  - `expect: { modal: true }` extracts a bounded compact summary (`role`, `name`, `text` ≤ 500 chars omitting input values and button labels, and up to 12 `buttons` with minted `[eN]` `ref`, `name`, `focused`, and optional `disabled`, walking at most 500 AX nodes) directly from the same `Accessibility.getFullAXTree` capture with zero extra CDP calls; native JavaScript dialogs keep their native `{ dialog }` shape with no fabricated buttons.
  - Also supports dispatch-boundary `newDocument: true` gating, step-level `value` / `matchStepIndex` + `stableMs` verification (rejecting virtualized `proxy-textarea` buffers), `expect.anyOf` (2–5 non-nested branches), `modalGone`, `download`, `newTab`, passive `windowOpens`, and `observedChange` (`"dom"` / `"dialog"`).
- **Snapshots & `inputBlocked`**: `browser_snapshot` filters `roles` / `excludeRoles` and `excludeOffscreen: true` before pagination (traversing children of filtered containers while preserving `activeDialog`; `excludeOffscreen` stays independent of `viewportOnly`, preserves nodes without layout boxes, and enters diff scope & cache keys), supports `maxValueLength` (`0`–`10000`, default `500`; `0` omits non-secret value previews while keeping `valueTruncated`, `valueLength`, and full-value diff detection via an internal non-serialized digest; password values stay masked as `'••••'`), supports `includeFrameList: false` (omits `frames` and `Other frames:` while preserving `frameId` and `Iframe` `childFrameId`, excluded from diff cache keys), supports strict unique subtree scoping via `root` (ref or ARIA `{ role, name?, exact? }` resolved in-memory from `Accessibility.getFullAXTree` with zero extra DOM/Runtime calls; CLI `--root-role` / `--root-name` / `--root-exact`) or `rootCss` (mutually exclusive, never widening to full page or polluting full-page diff baselines; also supported in post-action snapshots), inherits omitted filter options on `diff` / `since: 'sN'` (`browser_read` emits `valueTruncated`/`valueLength` over 1,000 chars), folds repeated `about:blank` frames, suppresses scroll `offscreen` ↔ `in-viewport` churn by default (`includeViewportChurn: true` opts back in), and keeps `browser://tabs/{tabId}/snapshot` reads and `marks` screenshots from advancing the `diff` baseline. When `browser_tabs` or `browser://state` reports `inputBlocked: true`, open a new browser session instead of refreshing refs.
- **Tab metadata, filtering, ownership & strict CAS `uniqueTag`**: `tag`, `protected`, `owned`, and internal read-only `creatorConnectionId` (preserved across `tab_meta` updates and independent of `ephemeral: "connection"` disconnect cleanup) are in-memory metadata scoped to the current `sessionId` (cleared on daemon/session restart). In `browser_tabs`, `onlyOwned: true` excludes external (`owned: false`) tabs and `onlyCurrentConnection: true` (persistent local socket/stdio connections only; rejected on stateless HTTP) returns tabs opened by the current connection; both are **query filters**, not hard cross-client access control within a shared lease, and set `activeTabId: null` when the active tab is filtered out while preserving the unfiltered session count in `totalTabs`. Setting `uniqueTag: true` on `browser_navigate({ action: "tab_meta" | "open" })` enforces strict compare-and-swap (CAS) in a single synchronous critical section: it succeeds directly when no other tab holds `tag`, rejects conflicts by default (`reason: "tag-conflict"`, `conflictTabIds`) or when the sole holder is protected (`reason: "tab-protected"`), migrates atomically only when `expectedPreviousTabId` matches the sole unprotected holder (and `expectedSessionId`, if given, matches), returns `clearedTagFrom` while leaving the old tab's `protected`/`owned`/`creatorConnectionId` intact, and closes any newly opened tab on commit conflict during `open`. While `tabs --tag` uses substring/`*` glob filtering, `stealthcdp close --tag <tag>` uses **exact** tag matching, skips external (`owned: false`) and protected tabs (`--force` only bypasses `protected`), and passes `expectedTag`, `expectedSessionId`, and `onlyOwned: true` so the server re-verifies each tab under its per-tab lock before closing (reporting concurrent changes in `skippedChanged`).

### Script Phases & Artifact Limits

- **`failedPhase` classification**: `browser_evaluate` and `browser_run_script` classify errors as `"preflight"` (`scriptCompleted: false`; parameter/policy errors, file-read or queue timeouts, `beforeAction`/`beforeSend` denials, or pre-dispatch pin drift), `"exec"` (`retryable: false`, omits `scriptCompleted`; runtime timeout or uncaught page error after dispatch), or `"save"` (`scriptCompleted: true`, `retryable: false`; artifact write or `minBytes`/`expectedBytes` failure).
- **Post-script snapshot status**: When `snapshot` is enabled on `browser_evaluate` / `browser_run_script` and a native dialog or closed tab prevents capture, the script payload is preserved alongside `snapshotSkipped: "dialog"` (plus `dialog`) or `snapshotSkipped: "tabClosed"` (plus `tabClosed: true`) instead of silently omitting `snapshot`.
- **Artifact streaming bounds, `rejectContentTypes` & `contentDispositionFilename`**: `saveAs` caps JSON/text/inline artifacts at **12 MiB** decoded bytes (16 MiB wire string), and streams `Blob` / `ArrayBuffer` returns (including `browser_fetch` with `saveAs`) in 3 MiB slices up to **100 MiB** from a single execution with incremental SHA-256 verification and atomic commit. On `browser_fetch` / `client.fetchToFile`, `rejectContentTypes` (exact lowercase MIME or `type/*`, e.g. `["text/html", "application/json"]`, CLI `--reject-content-types`) is evaluated inside the browser right after `requireOk` and **before** reading the response body stream—cancelling the stream, creating or overwriting zero files on disk, and returning `failedPhase: "content_type"`, `retryable: false`, `status`, `url`, `mediaType`, and `headers`. Successful `browser_fetch` / `fetchToFile` results also return sanitized `contentDispositionFilename` when the response exposes `Content-Disposition` (preferring RFC 5987 `filename*` over RFC 6266 `filename`; cross-origin responses require `Access-Control-Expose-Headers: Content-Disposition`). During transfer, the response body is buffered inside browser memory as a `Blob` before slicing (so browser-side memory scales with payload size and concurrent transfers, bounded by `maxConcurrentTabs` and the 100 MiB cap), and the remote handle is released immediately on completion, error, or cancellation. Screenshots and regular browser downloads use their own independent limits.

## Persistent Daemon Client (`stealthcdp/client`)

For multi-step workflows, parallel multi-tab orchestration, or concurrent authenticated downloads, import the official persistent local IPC client from `stealthcdp/client`. It speaks directly to the daemon over a single multiplexed local socket (zero child-process cold start, zero Windows `cmd.exe` escaping, zero MCP handshake or MCP server module overhead) and automatically initiates server-side cleanup of `ephemeral: "connection"` tabs on disposal or crash. Per-call `args.timeout` controls the server-side tool execution deadline, while `options.timeout` controls only the client-side RPC wait deadline (omitting `options.timeout` preserves the default 60 s minimum / `args.timeout + 15 s` grace):

```ts
import {
  connectDaemon,
  ensureDaemon,
  daemonStatus,
  DaemonClient,
  ToolCallError,
  type ClientDialogOptions,
  type ClientDownloadsOptions,
  type ClientFindOptions,
  type ClientLocator,
  type ClientNavigateHistoryOptions,
  type ClientScreenshotOptions,
  type ClientScreenshotResult,
  type ClientSnapshotOptions,
  type ClientSnapshotRoleRoot,
  type ClientWaitOptions,
  type DaemonConcurrencyStats,
  type TabMetaOptions,
} from 'stealthcdp/client';

const status = await daemonStatus();
const slots: DaemonConcurrencyStats | undefined = status.concurrency;
console.log(status.running, status.config?.maxConcurrentTabs, slots?.availableSlots);

const { client } = await ensureDaemon({
  flags: ['--max-concurrent-tabs', '8', '--queue-limit', '64'],
  restartOnMismatch: true,
  leaseId: 'batch-worker',
});
try {
  const { tabId } = await client.open('https://example.com', {
    background: true,
    ephemeral: 'connection',
  });
  const roleRoot: ClientSnapshotRoleRoot = { role: 'form', name: 'Order', exact: true };
  const snapOpts: ClientSnapshotOptions = {
    mode: 'interactive',
    root: roleRoot,
    excludeOffscreen: true,
    includeFrameList: false,
    maxValueLength: 100,
  };
  await client.snapshot(tabId, snapOpts);
  const locator: ClientLocator = { role: 'button', name: 'Submit' };
  const findOpts: ClientFindOptions = { tabId, limit: 5 };
  await client.find(locator, findOpts);
  await client.read(['e1'], { tabId });
  const waitOpts: ClientWaitOptions = { tabId, ms: 50 };
  await client.wait(waitOpts);
  const shotOpts: ClientScreenshotOptions = { tabId, preset: 'preview' };
  const shot: ClientScreenshotResult = await client.screenshot(shotOpts);
  const navOpts: ClientNavigateHistoryOptions = { waitUntil: 'load' };
  await client.reload(tabId, navOpts);
  await client.back(tabId);
  await client.forward(tabId);
  const dlOpts: ClientDownloadsOptions = { action: 'list', tabId };
  await client.downloads(dlOpts);
  const dlgOpts: ClientDialogOptions = { tabId };
  void dlgOpts;
  const metaOpts: TabMetaOptions = { tag: 'worker:inbox', uniqueTag: true };
  await client.tabMeta(tabId, metaOpts);
  await client.tabs({ onlyCurrentConnection: true });
  // `client.runScript()` also supports child frames via `frame: { name | url }`.
  // Concurrent authenticated downloads on the SAME tab over ONE socket:
  const files = await Promise.all([
    client.fetchToFile(
      '/api/file/1',
      { name: 'doc-1.pdf', overwrite: true },
      { tabId, rejectContentTypes: ['text/html', 'application/json'] },
    ),
    client.fetchToFile(
      '/api/file/2',
      { name: 'doc-2.pdf', overwrite: true },
      { tabId, rejectContentTypes: ['text/html', 'application/json'] },
    ),
  ]);
  console.log(
    files.length,
    files[0]?.contentDispositionFilename,
    shot.mimeType,
    client instanceof DaemonClient,
    typeof connectDaemon,
    typeof ToolCallError,
  );
} finally {
  await client.close();
}
```

## Zero-Token CLI (`stealthcdp <cmd>`)

The local CLI runs directly over the authenticated local daemon RPC socket with **1:1 canonical parameter alignment** against `DaemonClient` and the MCP schemas (every CLI flag is the exact kebab-case equivalent of its Client/MCP field name, and every negatable boolean flag uniformly accepts `--<name>`, `--no-<name>`, or `--<name>=true|false`):

1. **Shortcuts** for daily browser automation (`open`, `goto`, `back`, `forward`, `reload`, `tabs`, `tab-meta`, `close`, `snap`, `find`, `read`, `wait`, `shot`, `click`, `fill`, `press`, `dialog`, `eval`, `run`, `fetch`, `downloads`, `net`, `console`). Use `act` for full 12-action batches and `stealthcdp/client` for multi-step or parallel orchestration.
2. **Full `act` requests** accepting a complete `browser_act` JSON object via inline argument, `--stdin`, or `--file <path>`, plus `--tab-id`, `--timeout`, and `--snapshot` (rejecting any overlap with top-level JSON keys before connecting).
3. **Direct operation & resource access** (`tools`, `describe <tool>`, `call <tool>`, `resource list|read <uri>`) exposing every daemon operation and future field without waiting for dedicated CLI flags. `call` accepts only `--stdin`, `--file`, `--lease-id`, `--socket-path`, `--token-env`, and `--json` and forwards the JSON object verbatim. (`browser_handoff` fails fast in the local CLI because it requires an interactive MCP elicitation or HTTP client.)

| Category           | Commands                                                                                         | Key Options                                                                                                                                                                                                                                                                                                                                            |
| ------------------ | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Daemon             | `daemon start\|ensure\|status\|stop`                                                             | Server flags on `start`/`ensure`, `--restart-on-mismatch` on `ensure`, `--json`                                                                                                                                                                                                                                                                        |
| Navigation         | `open`, `goto`, `back`, `forward`, `reload`, `tabs`, `tab-meta`, `close <tabId\|--tag\|browser>` | `--tab-id`, `--wait-until`, `--wait-text`/`--wait-css`/`--wait-frame-name`, `--background`, `--tag`, `--unique-tag`/`--expected-previous-tab-id`/`--expected-session-id`, `--clone-session-storage-from-tab-id`, `--only-owned`, `--protected`/`--no-protected`, `--ephemeral`, `--expected-tag`, `--force`, `--reload-if-same-document`, `--snapshot` |
| Observation        | `snap`, `find`, `read`, `wait`, `shot`                                                           | `--mode`, `--root`/`--root-css`/`--root-role`+`--root-name`+`--root-exact`, `--roles`/`--exclude-roles`, `--include-boxes`/`--include-frame-list`, `--exclude-disabled`, `--exclude-readonly`, `--exclude-offscreen`, `--max-value-length`, `--frame-id`/`--frame-name`/`--frame-url`, `--since`, `--marks`, `--preset`                                |
| Interaction        | `click`, `fill`, `press`, `dialog`, `act`                                                        | Dynamic `--css`/`--role`/`--name`/`--text`/`--xpath`, `--optional`, `--button`, `--click-count`, `--text-file`, `--wait-for`, `--expect`, `--snapshot`, `--stdin`, `--file`                                                                                                                                                                            |
| Scripts & DevTools | `eval`, `run`, `fetch`, `downloads`, `net`, `console`                                            | `--world`, `--concurrency`, `--method`, `--header`, `--body`, `--require-ok`/`--no-require-ok`, `--reject-content-types`, `--arg`/`--arg-kv`/`--arg-text`, `--save-as`, `--snapshot`, `--only-errors`, `--include-runtime`, `--resource-types`, `--levels`                                                                                             |
| Direct RPC         | `tools`, `describe <tool>`, `call <tool>`, `resource list\|read <uri>`                           | `--stdin`, `--file`, `--json`, `--lease-id`, `--socket-path`, `--token-env`                                                                                                                                                                                                                                                                            |

Key CLI behaviors:

- **Idempotent daemon management & live concurrency slots (`daemon ensure` & `daemon status`)**: `daemon status [--json]` (and `daemonStatus()` / `client.status()`) returns `running`, `pid`, `path`, `statePath`, `version`, the redacted canonical effective `config`, and live scheduler `concurrency` stats (`maxConcurrentTabs`, `activeBrowsers`, `maxBrowsers`, `capacitySlots`, `maxCapacitySlots`, `activeSlots`, `availableSlots`, `waitingOperations`, `queueLimit` — distinguishing cold-start running capacity `capacitySlots: 0` when `activeBrowsers: 0` from configured ceiling `maxCapacitySlots`, and never echoing `token`, `stateKey`, or proxy passwords). `daemon ensure [serverFlags...] [--restart-on-mismatch]` starts a daemon if none is running, reuses a matching running daemon with zero interruption (`action: "reused"`), reports an exact field-level `diff` with exit code `1` on mismatch, or cleanly restarts when `--restart-on-mismatch` is passed.
- **Timeout limits**: Tool budgets are bounded by the daemon's `--operation-timeout` (default 30,000 ms). The RPC client allows an extra 15 seconds for the reply (60-second minimum, capped at the Node.js timer limit) without widening the tool budget itself.
- **Read-only filtering** with `browser_snapshot` (`excludeReadonly: true`) or `snap --exclude-readonly` preserves refs and `readonly` state for enabled comboboxes, controls with popup or expand/collapse states (including collapsed controls), and inputs with their own pointer cursor. For an inherited pointer cursor, the filter checks up to 16 ancestors for a clickable wrapper with a pointer cursor and a single visible field. It stops at boundaries such as labels, forms, and table rows. `isClickable` alone cannot distinguish a picker from an ordinary input. For legacy pickers without these signals, disable the filter or use `browser_find`.
- **Default daemon extensions**: Starting a daemon without explicit `--toolset`, `--extensions`, or `--read-only` enables `downloads,evaluate,fetch,network,console,admin`. Passing `--script-dir` alone does **not** auto-enable `run_script`; opt in explicitly with `--script-dir ./scripts --extensions run_script`.
- **Strict startup & health checks**: `stealthcdp daemon start` with explicit flags pre-validates all server options and refuses to silently reuse an already-running daemon (use `daemon ensure` for idempotent startup, or stop it first / isolate via `STEALTHCDP_CLI_STATE`). Health probes use a zero-lease authenticated `ping` handshake and never fall back to a lease-allocating handshake even under connection saturation.
- **Parsing, help & limits**: `--help` / `<cmd> --help` writes to `stdout` (exit `0`, never starts a daemon); errors go to `stderr`. Subcommands support `--`, `--key=value`, and uniform boolean negation (`--<flag>`, `--no-<flag>`, `--<flag>=true|false`; space-separated `--flag false` is rejected to prevent positional ambiguity), forward `SIGINT`, and save local `shot <file>` atomically. Raw JSON inputs cap at **1 MiB** (single-BOM stripping + strict RFC 8259 whitespace), `eval`/`run` pre-check serialized `arg` at **32,768 UTF-16 code units**, and outbound socket frames check the **256 KiB** default UTF-8 limit pre-send without dropping the connection.

### Agent Isolation & PowerShell Safe Arguments

On Windows PowerShell 5.1, inline `--arg '{"pid":"123"}'` strips double quotes before reaching Node.js. For reliable agent harnesses and multi-project isolation, combine `STEALTHCDP_DAEMON_MODE=existing` (`auto` default when unset/empty; invalid values throw `TypeError`) with a per-project `STEALTHCDP_CLI_STATE`, start the daemon explicitly, and pass script arguments via `--arg-kv`, `--arg-text`, UTF-8 `--arg-file`, or `--arg-stdin`. `STEALTHCDP_DAEMON_MODE=existing` blocks implicit daemon auto-start on business commands (failing fast without creating lock/state files) while keeping explicit `daemon start|ensure|stop|status`, `--socket-path`, `--help`, and `--version` unaffected:

```powershell
# Isolated agent daemon + fail-fast mode + safe JSON arg passing on PowerShell
# (assumes .\scripts\extract.js exists, e.g. `return { title: document.title, arg };`)
$env:STEALTHCDP_DAEMON_MODE = 'existing'
$env:STEALTHCDP_CLI_STATE = Join-Path $env:LOCALAPPDATA 'stealthcdp\my-agent\daemon.json'

stealthcdp daemon start `
  --user-data-dir (Join-Path $env:LOCALAPPDATA 'stealthcdp\my-agent\profile') `
  --script-dir '.\scripts' `
  --extensions run_script

# Open a tagged tab and wait for SPA text without inline JSON quoting
stealthcdp open https://example.com --tag batch1 --wait-text "Dashboard" --timeout 15000

# Pass flat string parameters (--arg-kv, no type coercion) and local UTF-8 files (--arg-text)
stealthcdp run extract.js --arg-kv id=000123 --arg-text expected=.\draft.txt --snapshot true

# Or compose with UTF-8 --arg-file / --arg-stdin when nested JSON is needed
[System.IO.File]::WriteAllText("$PWD\args.json", '{"pid":"123"}', [System.Text.UTF8Encoding]::new($false))
stealthcdp run extract.js --arg-file .\args.json

# Safely clean up only unprotected tabs in a batch tag
stealthcdp close --tag batch1 --json
```

## Programmatic & Multi-Tenant Transports (`stdio`, `http`, `socket`)

Embed or host the MCP server programmatically via `stealthcdp/mcp`, `stealthcdp/mcp/http`, or `stealthcdp/mcp/socket`:

```ts
import { startBrowserMcpHttpServer } from 'stealthcdp/mcp/http';
import {
  startBrowserMcpSocketServer,
  BrowserMcpSocketClientTransport,
} from 'stealthcdp/mcp/socket';
import {
  BrowserSessionManager,
  createBrowserMcpServer,
  serveBrowserMcpStdio,
} from 'stealthcdp/mcp';

const manager = new BrowserSessionManager({
  maxBrowsers: 2,
  contextsPerBrowser: 4,
  maxConcurrentTabs: 4,
});
const httpService = await startBrowserMcpHttpServer({
  manager,
  tokens: { [process.env.STEALTHCDP_MCP_TOKEN!]: 'agent-worker' },
  port: 0,
});
const socketService = await startBrowserMcpSocketServer({
  manager,
  tokens: { [process.env.STEALTHCDP_MCP_TOKEN!]: 'local-cli' },
});
console.log(
  httpService.url,
  socketService.path,
  typeof createBrowserMcpServer,
  typeof serveBrowserMcpStdio,
  typeof BrowserMcpSocketClientTransport,
);
await socketService.close();
await httpService.close();
```

Additional subpath exports for custom hosts and tooling:

- **`stealthcdp/mcp`**: `BrowserMcpSession` (per-lease browser/ref runtime), `LeaseError` (lease capacity/lookup errors), `BROWSER_RESOURCE_URIS`, `MCP_PROTOCOL_VERSION`, `MCP_COMPATIBLE_VERSIONS`, and `toolError()` (structured MCP error serializer).
- **`stealthcdp/mcp/http`**: `createBrowserMcpHttpService()` to mount the `/mcp`, `/health`, and `/admin/shutdown` handler on an existing Node.js `http.Server` without binding a new port.
- **`stealthcdp/mcp/socket`**: `DEFAULT_SOCKET_MAX_MESSAGE_BYTES` (256 KiB default NDJSON frame cap) and `socketJsonRpcFrameBytes()` (UTF-8 wire byte counter).

## Security Boundaries & Policy Guards

- **Read-only isolation (`--read-only` / `readOnly: true`)**: Auto-selects `toolset: 'inspect'`, skips `Browser.setDownloadBehavior`, and lazily connects to an external `--endpoint` / `connect` browser on the first observation call without opening or navigating tabs (pass `--expose-existing-tabs` / `exposeExistingTabs: true` to observe pre-existing tabs).
- **Sandboxed file directories**:
  - `uploadDir`: gates file uploads and `browser_act` `textFile` (`fill`/`type`, `type` requires `ref`; strict UTF-8 capped at 400,000 bytes / 100,000 UTF-16 code units; strips at most one leading UTF-8 BOM while preserving trailing newlines and whitespace verbatim). Written target nodes are marked sensitive in a bounded 32-document per-tab LRU so file contents are redacted in action receipts, follow-up value checks, and errors (explicit observation tools like `browser_snapshot` and `browser_read` still read rendered page DOM, and tracking does not follow page scripts copying values into new nodes).
  - `downloadDir`: required for `browser_downloads`, screenshot `saveAs` / `returnImage: false`, and script `saveAs`. CLI-launched writable browsers default to `~/Downloads/stealthcdp` (override with `--download-dir` or disable with `--no-download-dir`).
  - `scriptDir`: whitelisted `.js`/`.mjs` directory validated via `realpath` containment, regular-file checks, and non-overlap with `downloadDir`/`stateDir`.
  - `stateDir` & 32-byte `stateKey`: required for encrypted `save`/`restore` storage state. In writable sessions, `storage_clear_site_data` works without `stateDir` and requires explicit `domains`/`origins` or `allKnown: true`.
- **Manual & native Chrome downloads**: Chrome scopes download directories per `BrowserContext` (including shared contexts on `--endpoint`). Unattached/popup downloads restore sanitized filenames when a single distinct download directory exists across live contexts, but do not appear in MCP download receipts. Calling `Browser.setDownloadBehavior` replaces Chrome's native download bubble; to keep native bubbles in a headful profile, pass `--no-download-dir` and configure profile `Preferences` via `updateProfileSettings()`.
- **HTTP lifecycle & 2025-era session limits**: Loopback HTTP servers with `onShutdown` (auto-wired by CLI `--http`) expose Bearer-authenticated `POST /admin/shutdown` (`202`) — omit `onShutdown` on shared multi-tenant hosts unless all tokens are trusted to stop the server. Stateful `/mcp` sessions default to `16` per lease (`--max-sessions-per-lease`) with `--session-idle-ms` aligned to `limits.leaseIdleMs` (`1_800_000` ms / 30 min default, logged at startup) and lazy expiration on access. On HTTP `404`, re-initialize with the same `Browser-Lease-Id` if only the session expired, or start a fresh lease if the lease itself expired.
- **`beforeAction` audit hook**: Host applications can inspect every `BrowserActionContext` (`open`, `goto`, `reload`, `click`, `fill`, `evaluate` with `scriptSha256`, `storage_state`, etc.) and throw `ActionBlockedError` to reject disallowed origins or mutations before any browser action or recovery runs.
