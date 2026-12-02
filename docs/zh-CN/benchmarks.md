# 性能基准、差分不变量审计与长稳压测

[English](../benchmarks.md)

`stealthcdp` 在仓库 `benchmarks/` 目录下提供可复现的性能基准、差分环境不变量审计与长稳浸泡测试（Soak Testing）套件。

## 设计原则

- **显式按需运行**：基准与浸泡测试会启动真实 Chrome 进程，绝不会在离线单元测试（`npm test`）中隐式触发。
- **协议卫生硬性断言**：各套件直接对底层传输通道（`PipeTransport` / `WebSocketTransport`）插桩，一旦默认路径出现禁用命令（`Runtime.enable`、`Runtime.addBinding`、`Console.enable`、`Debugger.enable`、`Page.addScriptToEvaluateOnNewDocument`）即刻判定失败。
- **客观透明指标**：报告完整记录中位数（`p50`）、长尾分位（`p95`/`p99`）、原始样本、软硬件环境及实际 Chrome 版本号，不做推演夸大。

## 套件一览

| npm 脚本                           | 用途说明                                                                                                                                                                                                                                                                           |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run bench:mcp`                | 测量 `pipe` 与 `websocket` 冷启动耗时、`Browser.getVersion` 往返延迟、`100` / `1,000` / `10,000` 节点规模下的 AX+DOM 快照传输与解析耗时，以及 `BrowserSessionManager` 多租约并发池吞吐量（覆盖 `browser_navigate`、`browser_observe` 与 `browser_act`）。                          |
| `npm run bench:compare`            | 在同机同夹具条件下对比 `stealthcdp` 与 Python `nodriver`（冷启动、CDP RTT、`evaluate`、CSS `query`、页面导航及万级节点读取）。                                                                                                                                                     |
| `npm run bench:audit`              | 受控本地差分审计：以无 CDP 原生浏览器（`C-raw`）为基线，逐项比对 `default-native`、`default-masked`（`maskHeadless: true`）、`explicit-environment` 与 `preset: 'agent'` 在主文档、Dedicated Worker、Shared Worker、Service Worker 及 HTTP Client Hints（`Sec-CH-UA`）上的一致性。 |
| `npm run bench:worker-environment` | 验证浏览器根会话与页面会话在三类 Worker 启动暂停阶段（`Target.setAutoAttach` + `waitingForDebugger`）注入环境覆盖的可靠性与无死锁保证。                                                                                                                                            |
| `npm run bench:ax-subtree`         | 对比跨 Frame 与 Shadow DOM 场景下全量 `Accessibility.getFullAXTree` 与子树级 `Accessibility.queryAXTree` 快照的等价性，并断言密码框内容绝不外泄。                                                                                                                                  |
| `npm run test:soak`                | 跨 `http`（`pipe`）与 `socket`（`websocket`）双通道的连续多小时浸泡压测，循环执行 `browser_navigate`（含同会话标签页反复开关回收）、`browser_observe`、`browser_act` 与多租约隔离校验，断言保留引用数、CDP 会话数与监听器零泄漏。                                                  |

## 运行方式

在已安装 Chrome 的 Linux、macOS 或 CI 环境上执行：

```bash
# 运行 MCP 延迟、快照规模与多租约并发池基准
BENCH_SAMPLES=7 BENCH_ROUNDS=5 npm run bench:mcp

# 运行差分环境与三类 Worker 一致性审计
AUDIT_REPEATS=2 AUDIT_TRANSPORTS=pipe,websocket npm run bench:audit

# 运行限定 20 轮的快速长稳基线核验
node benchmarks/soak.ts --cycles 20 --interval-ms 500 --output test-results/soak-check
```

## 解读审计与浸泡测试结果

- **差分审计（`bench:audit`）**：一旦 `checkAudit` 检测到非预期的 `globalThis` 属性描述符变动、测试按钮之外的 DOM 变更、HTTP `User-Agent` / `Sec-CH-UA` 与 `navigator` 不一致，或任一 Worker 未彻底注销，进程将以非零状态码退出。
- **浸泡压测（`test:soak`）**：周期性原子写入 `status.json` 心跳与 `samples.jsonl` 内存/文件描述符采样。在 `--output` 目录内创建空文件 `STOP`（或发送 `SIGINT`）即可触发优雅停机，并自动核验临时配置目录删除与租约归零。
