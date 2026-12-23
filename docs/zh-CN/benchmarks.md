# 性能基准、差异审计与长时浸泡测试

[English](../benchmarks.md)

`stealthcdp` 在仓库 `benchmarks/` 目录下提供可复现的性能基准、协议/环境差异审计与长时浸泡套件。所有套件均需显式触发真实 Chrome，绝不在离线 `npm test` 中隐式执行。

## 可用套件一览

| npm 脚本                           | 测试与验证目标                                                                                                                                                                                                                                      |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run bench:mcp`                | 实测冷启动（`pipe` 与 `websocket`）、`Browser.getVersion` 往返、AX+DOM 快照规模（`100`–`10,000` 节点）与多租约 `BrowserSessionManager` 吞吐                                                                                                         |
| `npm run bench:audit`              | 对比 5 组基线阶段（`A-native`、`A-matched`、`B-endpoint`、`C-raw`、`D-attached`）与 6 组变体（`default-native`、`default-masked`、`explicit-environment`、`preset: 'agent'`、`occluded-flag`、`renderer-flag`）的文档、Worker 与 `Sec-CH-UA` 一致性 |
| `npm run bench:audit:manual`       | 有头交互式差异审计脚本，产物输出到 `test-results/`                                                                                                                                                                                                  |
| `npm run bench:handoff:manual`     | 有头交互式人工接管验证脚本，产物输出到 `test-results/`                                                                                                                                                                                              |
| `npm run bench:worker-environment` | 验证 Dedicated / Shared / Service Worker 的启动暂停覆盖能力（`Target.setAutoAttach` + `waitingForDebugger`）且无双暂停死锁                                                                                                                          |
| `npm run bench:ax-subtree`         | 对比整帧 `Accessibility.getFullAXTree` 与局部 `Accessibility.queryAXTree` 的结果等价性、延迟与密码脱敏行为                                                                                                                                          |
| `npm run test:soak`                | 跨 HTTP（`pipe`）与 Socket（`websocket`）MCP 服务的多小时长跑，监控引用数、CDP 会话数、监听器上限与多租约 Cookie 隔离                                                                                                                               |

## 快速执行命令

在已安装 Chrome 的 Linux、macOS 或 CI 环境中运行：

```bash
# 1. MCP 延迟、快照规模与多租约池基准
BENCH_SAMPLES=7 BENCH_ROUNDS=5 npm run bench:mcp

# 2. 环境与 Worker 一致性差异审计（Linux 有头模式可加 AUDIT_XVFB=1）
AUDIT_REPEATS=2 AUDIT_TRANSPORTS=pipe,websocket npm run bench:audit

# 3. Worker 启动暂停对齐与 AX 子树等价性验证
npm run bench:worker-environment
npm run bench:ax-subtree

# 4. 有界 20 轮浸泡冒烟验证
node benchmarks/soak.ts --cycles 20 --interval-ms 500 --output test-results/soak-check
```

## 常用配置参数

| 环境变量 / 参数                           | 适用套件             | 说明                                  |
| ----------------------------------------- | -------------------- | ------------------------------------- |
| `BENCH_SAMPLES`                           | `bench:mcp`          | 单项延迟采样的样本次数                |
| `BENCH_ROUNDS`                            | `bench:mcp`          | 多租约池吞吐负载轮数                  |
| `AUDIT_REPEATS`                           | `bench:audit`        | 差异审计重复执行轮次                  |
| `AUDIT_TRANSPORTS`                        | `bench:audit`        | 逗号分隔传输方式（`pipe,websocket`）  |
| `AUDIT_XVFB=1`                            | `bench:audit`        | 在 Linux 下启用 Xvfb 运行有头对比基线 |
| `--cycles` / `--interval-ms` / `--output` | `benchmarks/soak.ts` | 运行轮数、轮间间隔与遥测输出目录      |

## 通过闸门与输出产物

- **协议卫生闸门**：`bench:mcp`、`bench:audit`、`bench:worker-environment` 与 `test:soak` 均对 `PipeTransport` / `WebSocketTransport` 埋点监测，若默认路径出现禁止命令（`Runtime.enable`、`Runtime.addBinding`、`Console.enable`、`Debugger.enable`、`Page.addScriptToEvaluateOnNewDocument`）则直接失败。
- **差异审计（`checkAudit`）**：检测到非预期 `globalThis` 属性描述符变更、额外 DOM 改动、HTTP `User-Agent` / `Sec-CH-UA` 与 `navigator` 不一致或未清理的 Worker 时以非零码退出。
- **浸泡遥测与优雅停止**：`test:soak` 原子输出 `status.json` 心跳与 `samples.jsonl` 内存/FD 采样；在 `--output` 目录创建空 `STOP` 文件（或发送 `SIGINT`）即可优雅停机并核验临时配置清理与零租约泄漏。
