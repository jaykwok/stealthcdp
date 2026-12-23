# Benchmarks, Differential Audits & Soak Testing

[简体中文](./zh-CN/benchmarks.md)

`stealthcdp` includes reproducible benchmark, differential protocol/environment audit, and long-running soak harnesses under `benchmarks/`. All suites launch real Chrome explicitly and are never run implicitly during offline `npm test`.

## Available Suites

| npm Script                         | What It Measures / Verifies                                                                                                                                                                                                                                                                |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `npm run bench:mcp`                | Cold launch (`pipe` vs `websocket`), `Browser.getVersion` RTT, AX+DOM snapshot scaling (`100`–`10,000` nodes), and multi-lease `BrowserSessionManager` throughput                                                                                                                          |
| `npm run bench:audit`              | Differential audit comparing 5 baseline stages (`A-native`, `A-matched`, `B-endpoint`, `C-raw`, `D-attached`) against 6 variants (`default-native`, `default-masked`, `explicit-environment`, `preset: 'agent'`, `occluded-flag`, `renderer-flag`) across documents, Workers & `Sec-CH-UA` |
| `npm run bench:audit:manual`       | Interactive headed differential audit wrapper writing artifacts under `test-results/`                                                                                                                                                                                                      |
| `npm run bench:handoff:manual`     | Interactive headed human-handoff verification script writing artifacts under `test-results/`                                                                                                                                                                                               |
| `npm run bench:worker-environment` | Startup-paused Worker override behavior (`Target.setAutoAttach` + `waitingForDebugger`) across Dedicated, Shared, and Service Workers                                                                                                                                                      |
| `npm run bench:ax-subtree`         | Full `Accessibility.getFullAXTree` vs scoped `Accessibility.queryAXTree` equivalence, latency, and password redaction                                                                                                                                                                      |
| `npm run test:soak`                | Multi-hour endurance run across HTTP (`pipe`) and Socket (`websocket`) MCP services checking retained refs, sessions, listeners & cookie isolation                                                                                                                                         |

## Quick Runbook

Run on Linux, macOS, or CI runners with Chrome installed:

```bash
# 1. MCP latency, snapshot scaling & multi-lease pool benchmark
BENCH_SAMPLES=7 BENCH_ROUNDS=5 npm run bench:mcp

# 2. Differential environment & Worker consistency audit (add AUDIT_XVFB=1 on Linux for headful Xvfb)
AUDIT_REPEATS=2 AUDIT_TRANSPORTS=pipe,websocket npm run bench:audit

# 3. Worker startup-pause alignment & AX subtree checks
npm run bench:worker-environment
npm run bench:ax-subtree

# 4. Bounded 20-cycle soak test
node benchmarks/soak.ts --cycles 20 --interval-ms 500 --output test-results/soak-check
```

## Common Configuration Knobs

| Variable / Flag                           | Suite                | Purpose                                                              |
| ----------------------------------------- | -------------------- | -------------------------------------------------------------------- |
| `BENCH_SAMPLES`                           | `bench:mcp`          | Sample count per latency measurement                                 |
| `BENCH_ROUNDS`                            | `bench:mcp`          | Multi-lease pool workload rounds                                     |
| `AUDIT_REPEATS`                           | `bench:audit`        | Number of repeated differential audit passes                         |
| `AUDIT_TRANSPORTS`                        | `bench:audit`        | Comma-separated transports (`pipe,websocket`)                        |
| `AUDIT_XVFB=1`                            | `bench:audit`        | Enable Linux Xvfb for headed differential comparisons                |
| `--cycles` / `--interval-ms` / `--output` | `benchmarks/soak.ts` | Cycle count, interval between cycles, and telemetry output directory |

## Pass/Fail Gates & Output Files

- **Protocol hygiene gate**: `bench:mcp`, `bench:audit`, `bench:worker-environment`, and `test:soak` instrument `PipeTransport` / `WebSocketTransport` and fail if forbidden default commands (`Runtime.enable`, `Runtime.addBinding`, `Console.enable`, `Debugger.enable`, `Page.addScriptToEvaluateOnNewDocument`) appear on default paths.
- **Differential audit (`checkAudit`)**: Exits non-zero if any unexpected `globalThis` descriptor change, extraneous DOM mutation, HTTP `User-Agent` / `Sec-CH-UA` mismatch against `navigator`, or uncleaned Worker is detected.
- **Soak telemetry & graceful stop**: `test:soak` writes atomic `status.json` heartbeats and `samples.jsonl` memory/FD metrics. Create an empty `STOP` file in the `--output` directory (or send `SIGINT`) for a clean shutdown that verifies temp profile cleanup and zero leaked leases.
