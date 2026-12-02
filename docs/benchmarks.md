# Benchmarks, Differential Audits, and Soak Testing

[简体中文](./zh-CN/benchmarks.md)

`stealthcdp` ships reproducible benchmark, differential-invariant, and long-running soak harnesses in the repository's `benchmarks/` directory.

## Design Principles

- **Explicit execution**: Benchmarks and soak tests launch real Chrome processes and are never run implicitly during offline unit tests (`npm test`).
- **Protocol invariant enforcement**: Every benchmark instruments the underlying wire (`PipeTransport` / `WebSocketTransport`) and fails immediately if forbidden default commands (`Runtime.enable`, `Runtime.addBinding`, `Console.enable`, `Debugger.enable`, `Page.addScriptToEvaluateOnNewDocument`) are sent on default paths.
- **Honest measurements**: Reports record median (`p50`), tail (`p95`/`p99`), raw samples, OS/CPU metadata, and exact Chrome version without synthetic extrapolations.

## Available Suites

| npm Script                         | Purpose                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run bench:mcp`                | Measures cold launch (`pipe` vs `websocket`), `Browser.getVersion` RTT, bounded AX+DOM snapshot wire & dispatch latency (`100` / `1,000` / `10,000` nodes), and multi-lease `BrowserSessionManager` pool throughput (`reads` & `mixed` workloads across `browser_navigate`, `browser_observe`, and `browser_act`).                  |
| `npm run bench:compare`            | Same-machine comparison against Python `nodriver` over WebSocket on identical local HTML fixtures (cold launch, RTT, `evaluate`, CSS `query`, navigation, and 10k-node snapshot).                                                                                                                                                   |
| `npm run bench:audit`              | Controlled localhost differential audit comparing raw Chrome (`C-raw` no-CDP control) against `default-native`, `default-masked` (`maskHeadless: true`), `explicit-environment`, and `preset: 'agent'` across document, Dedicated Worker, Shared Worker, Service Worker, and HTTP Client Hints (`Sec-CH-UA`).                       |
| `npm run bench:worker-environment` | Verifies startup-paused Worker override capabilities (`Target.setAutoAttach` + `waitingForDebugger`) across Dedicated, Shared, and Service Workers without double-pause deadlocks.                                                                                                                                                  |
| `npm run bench:ax-subtree`         | Compares full-frame `Accessibility.getFullAXTree` against scoped `Accessibility.queryAXTree` subtree snapshots across nested frames and Shadow DOM, ensuring password values are never leaked.                                                                                                                                      |
| `npm run test:soak`                | Continuous multi-hour endurance harness across both `http` (`pipe`) and `socket` (`websocket`) MCP services, exercising `browser_navigate` (including single-session tab open/close churn), `browser_observe`, `browser_act`, multi-lease cookie isolation, and verifying zero growth in retained refs, CDP sessions, or listeners. |

## Running Suites

Run these commands on Linux, macOS, or CI runners with Chrome installed:

```bash
# MCP latency, snapshot scaling, and multi-lease pool benchmark
BENCH_SAMPLES=7 BENCH_ROUNDS=5 npm run bench:mcp

# Differential environment & Worker consistency audit
AUDIT_REPEATS=2 AUDIT_TRANSPORTS=pipe,websocket npm run bench:audit

# Bounded 20-cycle soak verification
node benchmarks/soak.ts --cycles 20 --interval-ms 500 --output test-results/soak-check
```

## Interpreting Soak and Audit Output

- **Differential audit (`bench:audit`)**: Exits non-zero if `checkAudit` detects any unexpected `globalThis` property descriptor change, DOM mutation outside the test button, HTTP `User-Agent` / `Sec-CH-UA` mismatch against `navigator`, or uncleaned Service/Shared/Dedicated Workers.
- **Soak harness (`test:soak`)**: Writes atomic `status.json` heartbeats and `samples.jsonl` memory/FD telemetry. Create an empty `STOP` file inside the `--output` directory (or send `SIGINT`) for a graceful shutdown that verifies temporary profile cleanup and zero leaked leases.
