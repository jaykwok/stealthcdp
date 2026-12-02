# Changelog

All notable changes to **StealthCDP** (`stealthcdp`) are recorded here. The project follows [Semantic Versioning](https://semver.org/); before `1.0.0`, minor versions may contain breaking changes.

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
