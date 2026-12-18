# 性能基准、差分不变量审计与长稳压测

[English](../benchmarks.md)

`stealthcdp` 在仓库 `benchmarks/` 目录下提供可复现的性能基准、差分环境不变量审计与长稳浸泡测试（Soak Testing）套件。

## 设计原则

- **显式按需运行**：基准与浸泡测试会启动真实 Chrome 进程，绝不会在离线单元测试（`npm test`）中隐式触发。
- **协议卫生校验**：协议卫生相关套件（`bench:mcp`、`bench:audit`、`bench:worker-environment` 与 `test:soak`）对底层传输通道（`PipeTransport` / `WebSocketTransport`）插桩，校验默认路径不发送禁用命令（`Runtime.enable`、`Runtime.addBinding`、`Console.enable`、`Debugger.enable`、`Page.addScriptToEvaluateOnNewDocument`），按套件设计在执行中或结束汇总闸门判定失败；`bench:ax-subtree` 则专注于全量与子树 AX 查询的等价性、延迟及密码脱敏对比。
- **客观透明指标**：报告如实记录实测样本与各套件对应指标（如延迟分位 `p50`/`p95`/`p99`、运行环境元数据或资源上限采样），不做推演夸大。

## 套件一览

| npm 脚本                           | 用途说明                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run bench:mcp`                | 测量 `pipe` 与 `websocket` 冷启动耗时、`Browser.getVersion` 往返延迟、`100` / `1,000` / `10,000` 节点规模下的 AX+DOM 快照传输与解析耗时，以及 `BrowserSessionManager` 多租约并发池吞吐量（覆盖 `browser_navigate`、`browser_snapshot` 与 `browser_act`），并在结束时汇总校验协议卫生。                                                                                |
| `npm run bench:audit`              | 受控本地差分审计：以三组原生浏览器对照基线（无调试标志的 `A-native`、仅开启调试端点的 `B-endpoint`、已建 WebSocket 但零协议命令的 `C-raw`）逐项比对 `default-native`、`default-masked`（`maskHeadless: true`）、`explicit-environment` 与 `preset: 'agent'` 在主文档、Dedicated Worker、Shared Worker、Service Worker 及 HTTP Client Hints（`Sec-CH-UA`）上的一致性。 |
| `npm run bench:worker-environment` | 验证浏览器根会话与页面会话在三类 Worker 启动暂停阶段（`Target.setAutoAttach` + `waitingForDebugger`）注入环境覆盖的可靠性与无死锁保证。                                                                                                                                                                                                                               |
| `npm run bench:ax-subtree`         | 对比跨 Frame 与 Shadow DOM 场景下全量 `Accessibility.getFullAXTree` 与子树级 `Accessibility.queryAXTree` 快照的等价性、耗时与错误记录，并对对照组执行密码脱敏断言。                                                                                                                                                                                                   |
| `npm run test:soak`                | 跨 `http`（`pipe`）与 `socket`（`websocket`）双通道的连续多小时浸泡压测，循环执行 `browser_navigate`（含同会话 `browser_close_tab` 标签页反复开关回收）、`browser_snapshot`、`browser_act` 与多租约隔离校验，并对保留引用数、CDP 会话数与监听器强制执行上限检查。                                                                                                     |

## 运行方式

在已安装 Chrome 的 Linux、macOS 或 CI 环境上执行：

```bash
# 运行 MCP 延迟、快照规模与多租约并发池基准
BENCH_SAMPLES=7 BENCH_ROUNDS=5 npm run bench:mcp

# 运行差分环境与三类 Worker 一致性审计（Linux 上可追加 AUDIT_XVFB=1 运行有头 Xvfb 对照）
AUDIT_REPEATS=2 AUDIT_TRANSPORTS=pipe,websocket npm run bench:audit

# 运行限定 20 轮的快速长稳基线核验
node benchmarks/soak.ts --cycles 20 --interval-ms 500 --output test-results/soak-check
```

## 解读审计与浸泡测试结果

- **差分审计（`bench:audit`）**：一旦 `checkAudit` 检测到非预期的 `globalThis` 属性描述符变动、测试按钮之外的 DOM 变更、HTTP `User-Agent` / `Sec-CH-UA` 与 `navigator` 不一致，或任一 Worker 未彻底注销，进程将以非零状态码退出。
- **浸泡压测（`test:soak`）**：周期性原子写入 `status.json` 心跳与 `samples.jsonl` 内存/文件描述符采样。在 `--output` 目录内创建空文件 `STOP`（或发送 `SIGINT`）即可触发优雅停机，并自动核验临时配置目录删除与租约归零。
