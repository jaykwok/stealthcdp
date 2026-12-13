# Agent 原生 6 工具 MCP 服务与零 Token CLI（`stealthcdp`）

[English](../mcp.md)

`stealthcdp` 内置面向智能体优化的低上下文开销 Model Context Protocol（MCP）服务端，以及零 Schema Token 消耗的本地守护进程 CLI（`stealthcdp`）。

## 6 工具正交 MCP 架构（`BROWSER_MCP_TOOLS`）

`createBrowserMcpServer` 摒弃近 30 个碎片化工具带来的上下文膨胀，仅注册 **6 个正交工具**（`readOnly` 模式下收敛为 3 个；`browser_handoff` 仅在启用本地或远程人工接管通道时按需注册）：

| 工具名             | 支持的动作与核心能力                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `browser_navigate` | `action: 'open' \| 'goto' \| 'back' \| 'forward' \| 'reload' \| 'tabs' \| 'close_tab' \| 'close_browser'`。支持 `snapshot: true`（`snapshotMode: 'interactive' \| 'diff' \| 'viewport' \| 'full'`），单次往返完成导航并返回页面快照。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `browser_observe`  | `action: 'snapshot' \| 'find' \| 'wait' \| 'screenshot'`。输出带短引用（`[e12]`）、内联 `[frame=f2]` 标记、`invalid`/`placeholder`/`offscreen` 属性及 `activeDialog` 弹窗锚点引用的紧凑无障碍快照（未指定 `root` 且首页超出 `limit` 时，会保留尾部 `dialog`/`alertdialog` 与 `contentinfo` 页脚节点并插入省略分隔行，同时保持 `nextOffset` 连续，方便按行翻页核对）；建议首屏使用 `mode: 'interactive'`，后续轮次使用 `mode: 'diff'`（复用 `interactive` 基线，保留滚动位置摘要、`activeDialog`、分页字段 `totalNodes`/`truncated`/`nextOffset` 及共有节点换序时的 `reordered: true`）。亦支持 `>>>` Shadow 穿透与 ARIA `role` 查找、穿透 closed Shadow DOM 的文本等待以及 Set-of-Marks（`marks: 'interactive' \| 'all'`）标注截图。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `browser_act`      | 顺序遇错即停的 `steps: [...]` 动作序列（`click`、`click_at`、`hover`、`drag`、`fill`、`type`、`press_key`、`select`、`check`、`scroll`、`upload`、`dialog`、`wait`；遇错、导航、弹窗或关页立即中止，不回滚已完成步骤，返回 `completedSteps`（不含仍被弹窗阻塞的 `pendingSteps`）、提前停止时未开始的 `remainingSteps`、跨步骤去重汇总的 `newTabs`/`downloads` 及 `failedStepIndex` / `failedStepAction` / `retryable: false`）。等待步骤使用平铺选择器字段（`css`、`xpath`、`text`、`role`、`name`、`exact`）；`click` 附带诚实的 `observedChange` 信号（`navigation \| dialog \| tab \| download \| state \| dom \| resource \| focus-only \| none`，区分输入送达/失焦与真实页面变更），`scroll` 在 `moved: false` 时返回 `noMoveReason`（`not-scrollable \| at-boundary \| obscured-or-wrong-target \| blocked-or-intercepted`）；写入类操作返回采样回读控件值（`value`、`checked`、`values`；回读失败或命中代理 `<textarea>` 缓冲区时省略 `value`），附带快照或增量 diff 时顶层透出 `activeDialog`（首屏 `interactive` 后建议传 `snapshot: true, snapshotMode: 'diff'`），并提供 `submit: true` 自动回车（文本已写入但后续 `Enter` 失败时标记 `retryable: false` 与 `textWritten: true, submitted: false`）、`obscuredBy` 遮挡诊断与 `staleCandidates` 失效引用恢复建议。 |
| `browser_evaluate` | **默认在 `world: 'isolated'` 隔离世界执行**异步 JavaScript 函数体（零 `window` 全局污染；仅在确需读取页面主世界全局变量时显式传 `world: 'main'`）。支持 `arg` JSON 入参与绑定为 `el` 的可选元素 `ref`（`world: 'main'` 配合 `ref` 时直接经 `Runtime.callFunctionOn` 绑定 `el`，不向主世界 `globalThis` 写入临时属性）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `browser_devtools` | `action: 'network' \| 'console' \| 'input_policy' \| 'environment' \| 'downloads' \| 'storage_state'`。按需采集网络与控制台日志、动态调整 `InputPolicy` 或 `Environment`、等待下载完成及读写加密会话状态。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `browser_handoff`  | `action: 'request' \| 'wait' \| 'cancel'`（`mode: 'elicit' \| 'remote'`）。通过本地可见窗口或一次性鉴权远程视图将登录/人工确认安全交接给操作者，模型全程不接触凭据。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

主 frame 或点击所在 frame 的倒计时更新，也可能让点击回执返回 `observedChange: "dom"`。探针还会观察被点击元素所在的 ShadowRoot。重试提交前，应在预期显示结果的 frame 中核对确认消息或状态。

在可写会话中，`storage_state` 的 `clear_site_data` 无需配置 `stateDir`。只有 `save` 和 `restore` 依赖该目录。

当 `browser_evaluate` 同时传入 `world: "main"` 与元素 `ref` 时，会通过 CDP `Runtime.callFunctionOn` 直接绑定元素，以避免向 `globalThis` 写入临时属性。由于 CDP `callFunctionOn` 不支持同步执行超时参数，宿主超时仅表示调用方停止等待，页面里已经开始的同步脚本仍可能继续执行；涉及副作用的操作超时后请先核对页面状态再重试。

`browser_act` 在派发第 0 步之前会对整批 `steps` 做静态参数预校验（覆盖 `hover`、`type` 的 `replace`/`keyDelay`、`press_key` 组合键及重复物理键、`scroll` 参数组合与 `wait` 条件），命中静态参数错误时返回 `completedSteps: 0`、`failedStepIndex`、`failedStepAction` 与 `retryable: false` 且零输入派发。读取 `browser://tabs/{tabId}/snapshot` 资源或执行 Set-of-Marks（`marks`）标注截图不会推进 `diff` 快照基线。`browser://state` 与 `browser_navigate({ action: "tabs" })` 暴露连接级 `inputBlocked`（仅在永久清理失败锁死托管输入时为 `true`，不含瞬态清理）；当其为 `true` 时应新建浏览器会话/连接，而不是反复刷新引用。

## 单端点双时代协议自动协商

所有传输方式（`stdio`、Streamable HTTP `/mcp` 与本地 `socket`）均在单一端点上自动识别并协商 MCP `2026-07-28` 与 `2025-11-25` / `2025-06-18`（`MCP_SUPPORTED_VERSIONS`）。

```bash
# 默认 stdio MCP 服务（首次调用 open 时按需延迟启动浏览器）
npx -y --package=stealthcdp stealthcdp-mcp

# 低上下文开销 3 工具精简配置（仅启用 navigate / observe / act，工具定义约减少 34%）
npx -y --package=stealthcdp stealthcdp-mcp --disable-tool browser_evaluate,browser_devtools,browser_handoff

# 启动有头模式、拟人输入节奏与远程人工接管的 HTTP MCP 服务
STEALTHCDP_MCP_TOKEN="$(openssl rand -hex 32)" \
  npx -y --package=stealthcdp stealthcdp-mcp --http --port 3100 --headful --input-mode human --remote-handoff
```

## 多租户传输接入（`stdio`、`http`、`socket`）

可通过 `stealthcdp/mcp`、`stealthcdp/mcp/http` 与 `stealthcdp/mcp/socket` 在宿主应用中嵌入或托管服务：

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

## 零 Token CLI 薄客户端子命令（`stealthcdp <cmd>`）

具备终端执行能力的编码智能体可完全跳过 MCP 工具 Schema 注入开销，直接通过简洁子命令操控常驻本地守护进程：

```bash
# 启动后台守护进程（状态文件权限受限为本机当前用户 0600）
stealthcdp daemon start --input-mode human

# 导航、分页/增量快照、等待条件、批量填表提交及读取网络/控制台错误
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

# 停止守护进程并回收浏览器会话
stealthcdp daemon stop
```

支持的 CLI 子命令包括：`daemon`（`start|stop|status`）、`open`、`goto`、`back`、`forward`、`reload`、`tabs`、`close`、`snap`、`find`、`wait`、`shot`、`click`、`fill`、`type`、`press`、`select`、`check`、`hover`、`drag`、`scroll`、`dialog`、`batch`、`eval`、`net` 与 `console`（追加 `--json` 输出结构化 JSON；导航与交互命令含 `hover`、`dialog` 均支持 `--snap` 或 `--diff`；`batch` 支持 `--stdin` 读取不超过 1 MiB 的 JSON 步骤数组或严格 `{ "steps": [...] }` 对象，`dialog` 仅接受 `accept` 或 `dismiss`）。

## 安全边界与 `beforeAction` 策略钩子

- **只读模式（`--read-only` / `readOnly: true`）**：仅暴露 `browser_navigate`、`browser_observe` 及 `browser_devtools` 的只读子动作，并在底层启用 CDP 写指令拦截（`ActionBlockedError`）。
- **目录沙箱隔离**。文件上传（`uploadDir`）、下载和截图（`downloadDir`）以及加密会话状态（`stateDir` 和 32 字节 `stateKey`）均校验目录边界。编程 API 与 `--endpoint` 连接需显式开启下载。CLI 自行启动的非只读浏览器（含 `--user-data-dir`）默认使用 `~/Downloads/stealthcdp`，可用 `--download-dir` 指定其他目录或用 `--no-download-dir` 关闭。
- **手动下载**。Chrome 的下载目录对整个浏览器上下文生效，包括与 `--endpoint` 连接共享默认上下文的其他标签页。对未附着标签页或瞬态弹窗触发的新下载，StealthCDP 会在下载完成后按 Chrome 建议的文件名和扩展名保存，清洗不安全字符并避免覆盖同名文件。若目标已消失，只有在所有活跃上下文已配置的下载目录去重后仅有一个时才恢复文件名，否则保留 GUID。无法关联到标签页的下载不会出现在 MCP 下载回执中，也不会推进等待游标。
- **原生下载控件**。调用 `Browser.setDownloadBehavior` 后，Chromium 会挂载 DevTools 下载代理，不再转发原生打开操作。如需在有头独立配置中保留 Chrome 原生下载气泡与点击打开功能，请传 `--no-download-dir`，并通过配置目录的 `Preferences`（如使用 `updateProfileSettings()`）设置 `download.default_directory` 和 `download.prompt_for_download`。
- **HTTP 2025 时代会话配额**：`/mcp` 上有状态兼容会话默认每个 lease 最多 `16` 个并发会话（`--max-sessions-per-lease` / `maxSessionsPerLease`），空闲超时 `300_000` ms（`--session-idle-ms` / `sessionIdleMs`）；满额返回 `429` 前会先同步回收已超时的空闲会话。
- **`beforeAction` 审计钩子**：宿主应用可拦截每次 `BrowserActionContext`（`open`、`goto`、`click`、`fill`、`evaluate`、`storage_state` 等），抛出 `ActionBlockedError` 拒绝越权域名或敏感操作。
