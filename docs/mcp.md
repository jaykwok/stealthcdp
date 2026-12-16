# Agent-Native MCP Toolsets & Zero-Token CLI (`stealthcdp`)

[简体中文](./zh-CN/mcp.md)

`stealthcdp` includes a modular, intent-split Model Context Protocol (MCP) server and a zero-token thin-client CLI (`stealthcdp`).

## Intent-Split MCP Toolsets (`agent`, `inspect`)

`createBrowserMcpServer` supports two toolsets (`BROWSER_MCP_TOOLSETS`) over the shared typed execution core (`BROWSER_MCP_TOOLS` lists all 19 core and extension tool names):

- **`toolset: 'agent'` (default)**: Registers **10 focused core tools** (`AGENT_MCP_TOOLS`) plus host-gated extensions (`AGENT_EXTENSION_TOOLS`). By default only `downloads` (when `downloadDir` is set), `evaluate`, and `handoff` (when available) are active; `run_script`, `network`, `console`, and `admin` are opt-in via `--extensions` / `extensions` (pass `--extensions none` or `extensions: []` for the 10 core tools only). Removed `classic` toolset values, legacy `disabledTools` names (`browser_observe`, `browser_devtools`), and unknown `disabledTools` names are rejected with `TypeError`. Note that `disabledTools` applies per tool without implicit cascading (for example, disabling `browser_act` or `browser_navigate` does not disable `browser_dialog` or `browser_close_tab`; use `toolset: 'inspect'` / `--read-only` for full read-only isolation).
- **`toolset: 'inspect'` (default when `readOnly: true` / `--read-only`)**: Registers strictly the **6 read-only observation tools** (`INSPECT_MCP_TOOLS`, omitting `saveAs`, `browser_capture`, and `browser_response_body`), with optional read-only `browser_network` / `browser_console` only when explicitly listed in `extensions`. Combining `readOnly: true` with `toolset: 'agent'` is rejected with `TypeError`.

| Tool (`agent` core + extensions)                                                                            | Capabilities                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `browser_tabs`                                                                                              | Lists open tabs, frames, dialogs, `activeTabId`, and connection-level `inputBlocked` without launching Chrome. Compact by default (omits `inputPolicy`/`lastInput`); pass `verbose: true` for full per-tab input diagnostics. Supports optional URL/title substring or `*` glob `filter`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `browser_snapshot`                                                                                          | Defaults to `mode: 'interactive'` (also `diff`, `viewport`, `full`), emits `[e12]` refs and monotonic `[sN]` snapshot IDs, retains unnamed ARIA `dialog`/`alertdialog` body text, folds multiple `about:blank` sibling frames with compact short IDs (`about:blank × N [f3,f4,f6-f17]`), supports `since: 'sN'` explicit diff baselines, `excludeDisabled: true`, and suppresses pure scroll `offscreen` ↔ `in-viewport` churn in diffs by default (`includeViewportChurn: true` opts back in). Implicit `diff` inherits the latest compatible interactive scope (`excludeDisabled`, `limit`, `includeBoxes`) for the same `(tab, frame, generation)`.                                                                                                                                                      |
| `browser_find`                                                                                              | Queries elements via structured `target` (`{ role, name?, exact? }`, `{ css }`, `{ text, exact? }`, or `{ xpath }`) across open/closed Shadow DOM and frames (`>>>` shadow piercing supported).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `browser_read`                                                                                              | Batch-reads live control state (`value` with password masking, `checked`, `selectedIndex`/`selectedText`, `disabled`, `readonly`, `visible`, `href`, `text`) for 1–20 refs in the isolated world, returning `{ ref, found: false, reason: 'stale' }` per expired ref without failing the batch.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `browser_wait`                                                                                              | Waits for a structured `condition` (`target`/`ref` state, `url` glob, `textGone`, `loadState` — each accepts optional `condition.frameId` for child iframes) or fixed `ms` delay; pierces closed Shadow DOM and interrupts immediately on JS dialogs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `browser_screenshot`                                                                                        | Captures viewport, element `ref`, `fullPage`, or Set-of-Marks (`marks: 'interactive' \| 'all'`) screenshots (with optional `saveAs` in writable sessions when `downloadDir` is set).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `browser_navigate`                                                                                          | `action: 'open' \| 'goto' \| 'back' \| 'forward' \| 'reload'`. Supports `background: true` on `open` (creates a background tab without stealing foreground focus or overwriting `lastActiveTabId`), `reloadIfSameDocument: true` on SPA hash routes, optional post-navigation `expect` verification, and `snapshot: true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `browser_act`                                                                                               | Fail-fast 1–20 `steps` (`click`, `click_at`, `hover`, `drag`, `fill`, `type`, `press_key`, `select`, `check`, `scroll`, `upload`, `wait`) with whole-batch static pre-validation, automatic child-iframe reload watching, preferred-frame propagation across trailing `wait` steps, `snapshotRoot: 'activeDialog'` modal-only snapshots (never silently expanding to full-page when no modal is open), newly opened ARIA modal detection (`observedChange: 'dialog'`), and optional declarative `expect` (`modal`, `newTab`, `ref`+`value`+`stableMs`, `download`, or wait conditions). Expectation and post-wait timeouts include `dispatch: 'sent'` only when at least one non-`wait` input step has executed (`actionCompleted: true`, `retryable: false`; pure `wait` batches omit `dispatch: 'sent'`). |
| `browser_dialog` / `browser_close_tab`                                                                      | `browser_dialog` accepts/dismisses pending JS dialogs via the interrupt queue; `browser_close_tab` closes an explicit `tabId` (rejects `"active"`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Extensions (`downloads`, `evaluate`, `handoff` default; `run_script`, `network`, `console`, `admin` opt-in) | `browser_downloads` (`list`/`wait`/`get` with `filter`, `path`, `sizeBytes`, `sha256`, non-mutating explicit `after`/`filter`), `browser_evaluate` (inline `script` or sandboxed `--script-dir` `scriptFile` + `saveAs` direct JSON/text/base64/`Blob`/`ArrayBuffer` saving: up to 12 MiB inline, and single-execution 3 MiB chunked streaming up to 100 MiB for `Blob`/`ArrayBuffer`), `browser_run_script` (curated scripts without inline eval), `browser_network` (`durationMs` measures request start to response headers received, or to failure for failed requests) / `browser_console` / `browser_capture` / `browser_response_body`, `browser_handoff`, and discriminated-union `browser_admin`.                                                                                                  |

A click can report `observedChange: "dom"` when a countdown updates in the main frame or the clicked frame. The probe also observes the clicked element’s own shadow root and newly visible ARIA/native dialogs (`observedChange: "dialog"`). Before retrying a submit, check for the expected confirmation or status in the frame where it should appear.

In writable sessions, `storage_clear_site_data` works without a `stateDir`, and `browser_admin` requires explicit `domains`/`origins` or `allKnown: true`. Only `save` and `restore` require `stateDir`.

When `browser_evaluate` combines `world: "main"` with an element `ref`, it binds the element via CDP `Runtime.callFunctionOn` to avoid temporary writes to `globalThis`. Because CDP `callFunctionOn` has no synchronous execution timeout parameter, reaching the host deadline only stops waiting—a synchronous script already running in the page may continue executing, so verify page state before retrying side effects.

`browser_act` statically pre-validates all `steps` before dispatching step 0 (covering `hover`, `type` `replace`/`keyDelay`, `press_key` chords and duplicate physical keys, `scroll` option combinations, and `wait` conditions), returning `completedSteps: 0`, `failedStepIndex`, `failedStepAction`, and `retryable: false` with zero input events sent on static parameter errors. Reading `browser://tabs/{tabId}/snapshot` resources or taking Set-of-Marks (`marks`) screenshots does not advance the `diff` snapshot baseline. `browser://state` and `browser_tabs` expose connection-level `inputBlocked` (`true` only on a permanent unconfirmed-cleanup block, never during transient cleanup); when `inputBlocked` is `true`, open a new browser session/connection instead of refreshing refs.

## Automatic Dual-Era Protocol Negotiation

Every transport (`stdio`, Streamable HTTP `/mcp`, and local `socket`) negotiates **both** MCP `2026-07-28` and `2025-11-25` / `2025-06-18` (`MCP_SUPPORTED_VERSIONS`) automatically on a single endpoint.

```bash
# Default stdio MCP server (agent toolset; lazy browser launch on first open)
npx -y --package=stealthcdp stealthcdp-mcp

# Minimal 10-tool core without extensions
npx -y --package=stealthcdp stealthcdp-mcp --extensions none

# Read-only inspect mode attached to an existing browser's open tabs
npx -y --package=stealthcdp stealthcdp-mcp --read-only --endpoint http://127.0.0.1:9222 --expose-existing-tabs

# Curated script library without arbitrary inline JS evaluation
npx -y --package=stealthcdp stealthcdp-mcp --script-dir ./scripts --extensions downloads,run_script,network

# Headed browser with human input pacing, remote handoff, and Bearer-authenticated POST /admin/shutdown over HTTP
STEALTHCDP_MCP_TOKEN="$(openssl rand -hex 32)" \
  npx -y --package=stealthcdp stealthcdp-mcp --http --port 3100 --headful --input-mode human --remote-handoff
```

## Multi-Tenant Transports (`stdio`, `http`, `socket`)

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

const manager = new BrowserSessionManager({ maxBrowsers: 2, contextsPerBrowser: 4 });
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

## Zero-Token CLI Subcommands (`stealthcdp <cmd>`)

Agents with Bash/terminal access can skip MCP tool schemas entirely and drive a persistent local daemon via concise shell subcommands (speaking the default `agent` toolset natively):

```bash
# Prepare an allowlisted script (function body) and start the local daemon once (0600 state file)
mkdir -p ./scripts && printf 'return { title: document.title };\n' > ./scripts/extract.js
stealthcdp daemon start --input-mode human --script-dir ./scripts

# Runnable path on a single page: open, enable per-tab capture, snapshot, diff, screenshot, eval + saveAs, read telemetry
stealthcdp open https://example.com --snap
stealthcdp net start
stealthcdp console start
stealthcdp snap --exclude-disabled --limit 200 --offset 0
stealthcdp snap --since s1
stealthcdp shot --marks interactive
stealthcdp eval --script-file extract.js --save-as export.json
stealthcdp downloads list --filter "*.csv"
stealthcdp net read --errors --limit 20
stealthcdp console read --errors --limit 20

# Illustrative form/frame commands (replace e3/e5/f2 with refs and frameIds from your page snapshot)
stealthcdp read e3 e5
stealthcdp wait --text "Saved" --frame f2
stealthcdp fill e3 "agent@example.com" --submit --diff
stealthcdp batch --stdin --diff <<'EOF'
[{"action":"fill","ref":"e3","text":"user"},{"action":"click","ref":"e5"}]
EOF

# Close an explicit tab or the browser session, then stop the daemon
stealthcdp close t1
stealthcdp close browser
stealthcdp daemon stop
```

Supported CLI subcommands: `daemon` (`start|stop|status`, supporting `--input-mode` and `--input-activate-tab auto|never` in any order), `open` (`--background`), `goto` (`--reload`), `back`, `forward`, `reload`, `tabs` (`--filter`, `--verbose`), `close` (`<tabId>` / `--tab <id>` / `browser` / `--all`), `snap` (`--full|--viewport|--diff`, `--since`, `--exclude-disabled`, `--limit`, `--offset`), `find`, `read`, `wait`, `shot`, `click`, `fill`, `type`, `press`, `select`, `check`, `hover`, `drag`, `scroll`, `dialog`, `batch`, `eval` (`--script-file`, `--save-as`, `--overwrite`, `--encoding`), `downloads` (`list|wait|get`), `net` (`start|stop|read|clear|body`, `--limit`), and `console` (`start|stop|read|clear`, `--limit`). Unsupported flags for a subcommand and bare `close` are rejected before connecting to the daemon. Add `--json` for structured JSON output; pass `--snap` or `--diff` on navigation and interaction commands including `hover` and `dialog`; `batch` also accepts `--stdin` with a JSON step array or strict `{ "steps": [...] }` object up to 1 MiB, and `dialog` accepts only `accept` or `dismiss`. Note that when `--input-activate-tab never` or `background: true` is used, Chromium may throttle background-tab timers and animation frames (StealthCDP's presentation recovery still handles stalled input acknowledgments).

## Security Boundaries and `beforeAction` Guard

- **Read-only mode (`--read-only` / `readOnly: true`)**: Automatically selects `toolset: 'inspect'` (strictly the 6 read-only observation tools with `saveAs`, `browser_capture`, and `browser_response_body` omitted; optional read-only `network`/`console` readers only when listed in `extensions`), enforces operation-layer read-only checks, skips `Browser.setDownloadBehavior`, and lazily connects to an explicitly configured `--endpoint` / `connect` browser on the first observation call without creating or navigating tabs (pass `--expose-existing-tabs` / `exposeExistingTabs: true` to observe pre-existing tabs on that external browser). Combining `readOnly: true` with `toolset: 'agent'` throws `TypeError`.
- **Sandboxed file paths** — Uploads (`uploadDir`), downloads, screenshots, and `eval` `saveAs` artifacts all enforce `downloadDir` containment (`eval` `saveAs` caps JSON/text/inline artifacts at 12 MiB decoded bytes / 16 MiB base64 or JSON character wire limit, and streams `Blob`/`ArrayBuffer` results >12 MiB in 3 MiB slices up to 100 MiB from a single script execution via exclusive staging and SHA-256 verification—committing via atomic `rename`/`link`, with exclusive `COPYFILE_EXCL` fallback only on filesystems without hard-link support; inline screenshots use their own `MAX_SCREENSHOT_BYTES` cap, while browser downloads have no `saveAs` cap). Whitelisted `.js`/`.mjs` scripts (`scriptDir`, validated via `realpath` containment, regular-file checks, post-`realpath` extension checks, and strict non-overlap with `downloadDir`/`stateDir`) and encrypted session state (`stateDir` and a 32-byte `stateKey`) enforce directory boundaries. Programmatic clients and `--endpoint` connections opt in to downloads. CLI-launched browsers outside `--read-only` / `--toolset inspect` default to `~/Downloads/stealthcdp`, including with `--user-data-dir`. Use `--download-dir` to change it or `--no-download-dir` to opt out.
- **Manual downloads** — Chrome applies the download directory to the whole browser context, including other tabs sharing the default context with `--endpoint`. For new downloads from unattached tabs or short-lived popups, StealthCDP restores the sanitized filename and extension suggested by Chrome without overwriting existing files. If the target has disappeared, this requires a single distinct configured download directory across live contexts. Otherwise the GUID remains. Downloads without an associated tab do not appear in MCP download receipts or advance the wait cursor.
- **Native download controls** — `Browser.setDownloadBehavior` installs Chromium's DevTools download delegate, which does not forward native open actions. To preserve Chrome's native download bubble in a headful dedicated profile, pass `--no-download-dir` and set `download.default_directory` and `download.prompt_for_download` in profile `Preferences`, for example via `updateProfileSettings()`.
- **HTTP lifecycle & 2025-era session limits**: When `onShutdown` is configured (wired automatically by CLI `--http`), loopback HTTP servers expose an idempotent Bearer-authenticated `POST /admin/shutdown` (returning `202`); any authenticated token configured on the server may invoke it, so omit `onShutdown` on shared multi-tenant hosts unless all principals are trusted to stop the process. Stateful legacy sessions on `/mcp` default to `16` concurrent sessions per lease (`--max-sessions-per-lease`, `maxSessionsPerLease`) with a `300_000` ms idle timeout (`--session-idle-ms`, `sessionIdleMs`), sweeping expired idle sessions before returning `429`.
- **`beforeAction` policy hook**: Host applications can inspect every `BrowserActionContext` (`open`, `goto`, `reload`, `click`, `fill`, `evaluate` including `scriptSha256`, `storage_state`, etc.) and throw `ActionBlockedError` to deny disallowed origins or mutations.
