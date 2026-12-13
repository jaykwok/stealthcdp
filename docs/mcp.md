# Agent-Native 6-Tool MCP Server & Zero-Token CLI (`stealthcdp`)

[简体中文](./zh-CN/mcp.md)

`stealthcdp` includes a modular, low-context-overhead Model Context Protocol (MCP) server and a zero-token thin-client CLI (`stealthcdp`).

## 6-Tool MCP Surface (`BROWSER_MCP_TOOLS`)

Instead of bloating the LLM context window with ~30 granular tools, `createBrowserMcpServer` registers **6 orthogonal tools** (3 in `readOnly` mode; `browser_handoff` is registered only when a local or remote handoff channel is enabled):

| Tool               | Actions / Capabilities                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `browser_navigate` | `action: 'open' \| 'goto' \| 'back' \| 'forward' \| 'reload' \| 'tabs' \| 'close_tab' \| 'close_browser'`. Supports `snapshot: true` (`snapshotMode: 'interactive' \| 'diff' \| 'viewport' \| 'full'`) to navigate and observe in one round-trip.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `browser_observe`  | `action: 'snapshot' \| 'find' \| 'wait' \| 'screenshot'`. Reads compact AX+DOM snapshots with short refs (`[e12]`), inline `[frame=f2]` tags, `invalid`/`placeholder`/`offscreen` flags, and `activeDialog` scoping refs (when an unscoped first page overflows `limit`, trailing `dialog`/`alertdialog` and `contentinfo` footer nodes are pinned with an explicit gap marker while keeping `nextOffset` unbroken for raw row access). Prefer `mode: 'interactive'` for the initial page and `mode: 'diff'` (matching the interactive baseline while preserving scroll summary, `activeDialog`, pagination fields `totalNodes`/`truncated`/`nextOffset`, and `reordered: true` when surviving nodes shift order) for subsequent turns; also supports `>>>` shadow-piercing CSS & ARIA `role` queries, closed-Shadow-DOM text waits, and Set-of-Marks (`marks: 'interactive' \| 'all'`) screenshots.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `browser_act`      | Sequential fail-fast `steps: [...]` execution (`click`, `click_at`, `hover`, `drag`, `fill`, `type`, `press_key`, `select`, `check`, `scroll`, `upload`, `dialog`, `wait`; halts on error, navigation, dialog, or tab close without rolling back earlier steps, returning `completedSteps` (excluding dialog-blocked in-flight steps reported via `pendingSteps`), unstarted `remainingSteps` when stopped early, deduplicated `newTabs`/`downloads` aggregated across executed steps, and `failedStepIndex` / `failedStepAction` / `retryable: false` when post-dispatch replay is unsafe). Uses flat selector fields (`css`, `xpath`, `text`, `role`, `name`, `exact`), emits honest `observedChange` on `click` (`navigation \| dialog \| tab \| download \| state \| dom \| resource \| focus-only \| none`, distinguishing input delivery / focus blur from page mutations) and `noMoveReason` on unmoved `scroll` (`not-scrollable \| at-boundary \| obscured-or-wrong-target \| blocked-or-intercepted`), returns post-write sampled control values (`value`, `checked`, `values`—omitting `value` when read fails or on proxy `<textarea>` buffers), surfaces `activeDialog` when attaching a snapshot/diff (prefer `snapshot: true, snapshotMode: 'diff'` after an initial `interactive` capture), `submit: true` Enter chaining (marking post-write `Enter` failures `retryable: false` with `textWritten: true, submitted: false`), `obscuredBy` diagnostics, and `staleCandidates` recovery hints. |
| `browser_evaluate` | Runs async JavaScript function bodies in **`world: 'isolated'` by default** (zero `window` global pollution; pass `world: 'main'` explicitly when inspecting page globals). Supports `arg` JSON input and optional `ref` bound as `el` (when `world: 'main'` and `ref` are combined, binds `el` directly via `Runtime.callFunctionOn` with zero `globalThis` writes).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `browser_devtools` | `action: 'network' \| 'console' \| 'input_policy' \| 'environment' \| 'downloads' \| 'storage_state'`. Captures network/console logs on demand, tunes `InputPolicy` or `Environment`, waits for downloads, and saves/restores encrypted storage state.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `browser_handoff`  | `action: 'request' \| 'wait' \| 'cancel'` (`mode: 'elicit' \| 'remote'`). Hands off manual authentication or verification to a person via a visible window or a one-time token-authenticated remote browser viewer without exposing credentials to the model.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

A click can report `observedChange: "dom"` when a countdown updates in the main frame or the clicked frame. The probe also observes the clicked element’s own shadow root. Before retrying a submit, check for the expected confirmation or status in the frame where it should appear.

In writable sessions, the `clear_site_data` subAction of `storage_state` works without a `stateDir`. Only `save` and `restore` require that directory.

When `browser_evaluate` combines `world: "main"` with an element `ref`, it binds the element via CDP `Runtime.callFunctionOn` to avoid temporary writes to `globalThis`. Because CDP `callFunctionOn` has no synchronous execution timeout parameter, reaching the host deadline only stops waiting—a synchronous script already running in the page may continue executing, so verify page state before retrying side effects.

`browser_act` statically pre-validates all `steps` before dispatching step 0 (covering `hover`, `type` `replace`/`keyDelay`, `press_key` chords and duplicate physical keys, `scroll` option combinations, and `wait` conditions), returning `completedSteps: 0`, `failedStepIndex`, `failedStepAction`, and `retryable: false` with zero input events sent on static parameter errors. Reading `browser://tabs/{tabId}/snapshot` resources or taking Set-of-Marks (`marks`) screenshots does not advance the `diff` snapshot baseline. `browser://state` and `browser_navigate({ action: "tabs" })` expose connection-level `inputBlocked` (`true` only on a permanent unconfirmed-cleanup block, never during transient cleanup); when `inputBlocked` is `true`, open a new browser session/connection instead of refreshing refs.

## Automatic Dual-Era Protocol Negotiation

Every transport (`stdio`, Streamable HTTP `/mcp`, and local `socket`) negotiates **both** MCP `2026-07-28` and `2025-11-25` / `2025-06-18` (`MCP_SUPPORTED_VERSIONS`) automatically on a single endpoint.

```bash
# Default stdio MCP server (lazy browser launch on first open)
npx -y --package=stealthcdp stealthcdp-mcp

# Low-context-overhead 3-tool MCP configuration (navigate + observe + act only; ~34% smaller tool schema)
npx -y --package=stealthcdp stealthcdp-mcp --disable-tool browser_evaluate,browser_devtools,browser_handoff

# Headed browser with human input pacing and remote handoff enabled over HTTP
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

Agents with Bash/terminal access can skip MCP tool schemas entirely and drive a persistent local daemon via concise shell subcommands:

```bash
# Start background daemon once (writes restricted 0600 state file)
stealthcdp daemon start --input-mode human

# Navigate, inspect interactive snapshot (with pagination/diff), wait, batch-fill & submit, and read console/network
stealthcdp open https://example.com --snap
stealthcdp snap --limit 200 --offset 200
stealthcdp snap --diff
stealthcdp wait --text "Saved" --frame f2
stealthcdp fill e3 "agent@example.com" --submit --diff
stealthcdp batch --stdin --diff <<'EOF'
[{"action":"fill","ref":"e3","text":"user"},{"action":"click","ref":"e5"}]
EOF
stealthcdp shot --marks interactive
stealthcdp eval "return document.title"
stealthcdp net read --errors
stealthcdp console read --errors

# Stop daemon and clean up browser session
stealthcdp daemon stop
```

Supported CLI subcommands: `daemon` (`start|stop|status`), `open`, `goto`, `back`, `forward`, `reload`, `tabs`, `close`, `snap`, `find`, `wait`, `shot`, `click`, `fill`, `type`, `press`, `select`, `check`, `hover`, `drag`, `scroll`, `dialog`, `batch`, `eval`, `net`, and `console` (add `--json` for structured JSON output; pass `--snap` or `--diff` on navigation and interaction commands including `hover` and `dialog`; `batch` also accepts `--stdin` with a JSON step array or strict `{ "steps": [...] }` object up to 1 MiB, and `dialog` accepts only `accept` or `dismiss`).

## Security Boundaries and `beforeAction` Guard

- **Read-only mode (`--read-only` / `readOnly: true`)**: Exposes only `browser_navigate`, `browser_observe`, and read-only `browser_devtools` actions (`ActionBlockedError` + CDP command guard).
- **Sandboxed file paths** — Uploads (`uploadDir`), downloads and screenshots (`downloadDir`), and encrypted session state (`stateDir` and a 32-byte `stateKey`) enforce directory boundaries. Programmatic clients and `--endpoint` connections opt in to downloads. CLI-launched browsers outside `--read-only` default to `~/Downloads/stealthcdp`, including with `--user-data-dir`. Use `--download-dir` to change it or `--no-download-dir` to opt out.
- **Manual downloads** — Chrome applies the download directory to the whole browser context, including other tabs sharing the default context with `--endpoint`. For new downloads from unattached tabs or short-lived popups, StealthCDP restores the sanitized filename and extension suggested by Chrome without overwriting existing files. If the target has disappeared, this requires a single distinct configured download directory across live contexts. Otherwise the GUID remains. Downloads without an associated tab do not appear in MCP download receipts or advance the wait cursor.
- **Native download controls** — `Browser.setDownloadBehavior` installs Chromium's DevTools download delegate, which does not forward native open actions. To preserve Chrome's native download bubble in a headful dedicated profile, pass `--no-download-dir` and set `download.default_directory` and `download.prompt_for_download` in profile `Preferences`, for example via `updateProfileSettings()`.
- **HTTP 2025-era session limits**: Stateful legacy sessions on `/mcp` default to `16` concurrent sessions per lease (`--max-sessions-per-lease`, `maxSessionsPerLease`) with a `300_000` ms idle timeout (`--session-idle-ms`, `sessionIdleMs`), sweeping expired idle sessions before returning `429`.
- **`beforeAction` policy hook**: Host applications can inspect every `BrowserActionContext` (`open`, `goto`, `click`, `fill`, `evaluate`, `storage_state`, etc.) and throw `ActionBlockedError` to deny disallowed origins or mutations.
