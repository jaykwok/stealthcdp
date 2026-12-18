# Benchmarks, Differential Audits, and Soak Testing

[简体中文](./zh-CN/benchmarks.md)

`stealthcdp` ships reproducible benchmark, differential-invariant, and long-running soak harnesses in the repository's `benchmarks/` directory.

## Design Principles

- **Explicit execution**: Benchmarks and soak tests launch real Chrome processes and are never run implicitly during offline unit tests (`npm test`).
- **Protocol invariant enforcement**: Protocol-hygiene suites (`bench:mcp`, `bench:audit`, `bench:worker-environment`, and `test:soak`) instrument the underlying wire (`PipeTransport` / `WebSocketTransport`) and check for forbidden default commands (`Runtime.enable`, `Runtime.addBinding`, `Console.enable`, `Debugger.enable`, `Page.addScriptToEvaluateOnNewDocument`) on default paths (failing either inline or in the end-of-run summary gate depending on the suite); `bench:ax-subtree` instead focuses on scoped vs full AX query equivalence, latency, and password redaction.
- **Honest measurements**: Reports record observed samples and suite-specific metrics (latency percentiles such as `p50`/`p95`/`p99` where measured, environment metadata, or resource-ceiling snapshots) without synthetic extrapolations.

## Available Suites

| npm Script                         | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run bench:mcp`                | Measures cold launch (`pipe` vs `websocket`), `Browser.getVersion` RTT, bounded AX+DOM snapshot wire & dispatch latency (`100` / `1,000` / `10,000` nodes), and multi-lease `BrowserSessionManager` pool throughput (`reads` & `mixed` workloads across `browser_navigate`, `browser_snapshot`, and `browser_act`), with end-of-run hygiene checks.                                                                                           |
| `npm run bench:audit`              | Controlled localhost differential audit comparing three raw Chrome baselines (`A-native` without debug flags, `B-endpoint` with debugging endpoint only, and `C-raw` WebSocket connected with zero protocol commands) against `default-native`, `default-masked` (`maskHeadless: true`), `explicit-environment`, and `preset: 'agent'` across document, Dedicated Worker, Shared Worker, Service Worker, and HTTP Client Hints (`Sec-CH-UA`). |
| `npm run bench:worker-environment` | Verifies startup-paused Worker override capabilities (`Target.setAutoAttach` + `waitingForDebugger`) across Dedicated, Shared, and Service Workers without double-pause deadlocks.                                                                                                                                                                                                                                                            |
| `npm run bench:ax-subtree`         | Compares full-frame `Accessibility.getFullAXTree` against scoped `Accessibility.queryAXTree` subtree snapshots across nested frames and Shadow DOM, recording equivalence, latency, and errors alongside control-case password-redaction assertions.                                                                                                                                                                                          |
| `npm run test:soak`                | Continuous multi-hour endurance harness across both `http` (`pipe`) and `socket` (`websocket`) MCP services, exercising `browser_navigate` (including single-session tab open/close churn via `browser_close_tab`), `browser_snapshot`, `browser_act`, multi-lease cookie isolation, and enforcing bounded ceilings on retained refs, CDP sessions, and listeners.                                                                            |

## Running Suites

Run these commands on Linux, macOS, or CI runners with Chrome installed:

```bash
# MCP latency, snapshot scaling, and multi-lease pool benchmark
BENCH_SAMPLES=7 BENCH_ROUNDS=5 npm run bench:mcp

# Differential environment & Worker consistency audit (add AUDIT_XVFB=1 on Linux for headful Xvfb)
AUDIT_REPEATS=2 AUDIT_TRANSPORTS=pipe,websocket npm run bench:audit

# Bounded 20-cycle soak verification
node benchmarks/soak.ts --cycles 20 --interval-ms 500 --output test-results/soak-check
```

## Interpreting Soak and Audit Output

- **Differential audit (`bench:audit`)**: Exits non-zero if `checkAudit` detects any unexpected `globalThis` property descriptor change, DOM mutation outside the test button, HTTP `User-Agent` / `Sec-CH-UA` mismatch against `navigator`, or uncleaned Service/Shared/Dedicated Workers.
- **Soak harness (`test:soak`)**: Writes atomic `status.json` heartbeats and `samples.jsonl` memory/FD telemetry. Create an empty `STOP` file inside the `--output` directory (or send `SIGINT`) for a graceful shutdown that verifies temporary profile cleanup and zero leaked leases.
