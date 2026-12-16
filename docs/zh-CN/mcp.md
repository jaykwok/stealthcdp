# Agent 原生 MCP 工具集与零 Token CLI（`stealthcdp`）

[English](../mcp.md)

`stealthcdp` 内置按意图拆分的模块化 Model Context Protocol（MCP）服务端，以及零 Schema Token 消耗的本地守护进程 CLI（`stealthcdp`）。

## 按意图拆分的 MCP 工具集（`agent`、`inspect`）

`createBrowserMcpServer` 提供两套共享同一底层强类型执行内核的工具集（`BROWSER_MCP_TOOLSETS`；`BROWSER_MCP_TOOLS` 包含全部 19 个核心与扩展工具名称）：

- **`toolset: 'agent'`（默认）**：注册 **10 个聚焦的核心工具**（`AGENT_MCP_TOOLS`）及按宿主能力门控的扩展工具（`AGENT_EXTENSION_TOOLS`）。默认仅在满足宿主前提时启用 `downloads`（配置 `downloadDir`）、`evaluate` 与 `handoff`（远程接管可用）；`run_script`、`network`、`console` 与 `admin` 为显式按需启用（通过 `--extensions` / `extensions` 指定；传入 `--extensions none` 或 `extensions: []` 仅注册 10 个核心工具）。已移除的 `classic` 工具集、旧版 `disabledTools` 名称（`browser_observe`、`browser_devtools`）以及未知工具名均会直接抛出 `TypeError`。注意 `disabledTools` 按单个工具独立生效且不做隐式级联（例如禁用 `browser_act` 或 `browser_navigate` 不会连带禁用 `browser_dialog` 或 `browser_close_tab`；如需完全只读请使用 `toolset: 'inspect'` / `--read-only`）。
- **`toolset: 'inspect'`（`readOnly: true` / `--read-only` 下的默认值）**：严格只注册 **6 个只读观察工具**（`INSPECT_MCP_TOOLS`，不暴露 `saveAs`、`browser_capture` 与 `browser_response_body`）；仅在 `extensions` 显式列出时追加只读 `browser_network` / `browser_console`。将 `readOnly: true` 与 `toolset: 'agent'` 混用会直接抛出 `TypeError`。

| 工具（`agent` 核心与扩展）                                                                        | 支持的动作与核心能力                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `browser_tabs`                                                                                    | 列出打开的标签页、frame、弹窗、`activeTabId` 与连接级 `inputBlocked`，不触发 Chrome 启动。默认精简输出（省略 `inputPolicy`/`lastInput`），传入 `verbose: true` 恢复完整输入策略与诊断；支持按 URL/标题子串或 `*` 通配符做可选 `filter`。                                                                                                                                                                                                                                                                                                                                                                                                               |
| `browser_snapshot`                                                                                | 默认 `mode: 'interactive'`（亦支持 `diff`、`viewport`、`full`），输出 `[e12]` 引用与单调递增的 `[sN]` 快照 ID，保留无名 ARIA `dialog`/`alertdialog` 内的正文文本，将 2 个及以上 `about:blank` 兄弟子帧折叠为短编号摘要（`about:blank × N [f3,f4,f6-f17]`），支持显式 `since: 'sN'` 差异基线、`excludeDisabled: true`，并在 diff 中默认过滤纯滚动导致的 `offscreen` ↔ `in-viewport` 伪变更（传入 `includeViewportChurn: true` 可恢复）。隐式 `diff` 自动继承同一 `(tab, frame, generation)` 最近一次兼容 interactive 快照的过滤范围（`excludeDisabled`/`limit`/`includeBoxes`）。                                                                       |
| `browser_find`                                                                                    | 通过结构化 `target`（`{ role, name?, exact? }`、`{ css }`、`{ text, exact? }` 或 `{ xpath }`）跨 open/closed Shadow DOM 与多帧查找元素（CSS 支持 `>>>` 穿透）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `browser_read`                                                                                    | 在隔离世界中批量读取 1–20 个引用的实时状态（`value` 自动对密码掩码、`checked`、`selectedIndex`/`selectedText`、`disabled`、`readonly`、`visible`、`href`、`text`），单个失效引用以 `{ ref, found: false, reason: 'stale' }` 独立报告而不中断整批读取。                                                                                                                                                                                                                                                                                                                                                                                                 |
| `browser_wait`                                                                                    | 等待结构化 `condition`（`target`/`ref` 状态、`url` 通配、`textGone`、`loadState`——每种条件均支持可选 `condition.frameId` 定位子 iframe）或固定 `ms` 延时；穿透 closed Shadow DOM，遇到 JS 弹窗立即中断。                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `browser_screenshot`                                                                              | 截取视口、单元素 `ref`、`fullPage` 或 Set-of-Marks（`marks: 'interactive' \| 'all'`）标注截图（可写模式且配置 `downloadDir` 时支持 `saveAs`）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `browser_navigate`                                                                                | `action: 'open' \| 'goto' \| 'back' \| 'forward' \| 'reload'`。`open` 支持 `background: true`（后台开页，不抢前台焦点且不覆盖当前活跃 `lastActiveTabId`），`goto` 支持 SPA 哈希路由同文档强制重载（`reloadIfSameDocument: true`），并支持导航后声明式 `expect` 校验与 `snapshot: true`。                                                                                                                                                                                                                                                                                                                                                               |
| `browser_act`                                                                                     | 顺序遇错即停的 1–20 步 `steps`（`click`、`click_at`、`hover`、`drag`、`fill`、`type`、`press_key`、`select`、`check`、`scroll`、`upload`、`wait`），含整批静态参数预校验、自动监听目标子 iframe 重载、跨尾部 `wait` 步骤的首选帧保持、`snapshotRoot: 'activeDialog'` 弹层局部快照（无弹层时仅报 `snapshotError` 而绝不静默扩大为全页）、新开 ARIA 弹层检测（`observedChange: 'dialog'`）以及声明式 `expect`（`modal`、`newTab`、`ref`+`value`+`stableMs`、`download` 或等待条件）。仅当已执行至少一个非 `wait` 输入步骤时，预期或后置等待超时才返回 `dispatch: 'sent'`（`actionCompleted: true`、`retryable: false`；纯 `wait` 批次省略 `dispatch`）。 |
| `browser_dialog` / `browser_close_tab`                                                            | `browser_dialog` 走插队队列应答原生 JS 弹窗；`browser_close_tab` 关闭指定 `tabId`（显式拒绝 `"active"` 防止误关）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 扩展（默认 `downloads`、`evaluate`、`handoff`；按需 `run_script`、`network`、`console`、`admin`） | `browser_downloads`（`list`/`wait`/`get`，支持 `filter` 并返回 `path`/`sizeBytes`/`sha256`，显式 `after`/`filter` 不污染共享游标）、`browser_evaluate`（内联 `script` 或 `--script-dir` 沙箱 `scriptFile` + `saveAs` 直落盘 JSON/文本/base64/`Blob`/`ArrayBuffer`：内联上限 12 MiB，超过 12 MiB 的 `Blob`/`ArrayBuffer` 单次执行按 3 MiB 分片流式落盘最高 100 MiB）、`browser_run_script`（不暴露任意内联脚本的受控执行）、`browser_network`（`durationMs` 为请求开始到收到响应头的耗时；失败请求统计到失败事件）/`browser_console`/`browser_capture`/`browser_response_body`、`browser_handoff` 与判别联合 `browser_admin`。                          |

主 frame 或点击所在 frame 的倒计时更新，也可能让点击回执返回 `observedChange: "dom"`。探针还会观察被点击元素所在的 ShadowRoot 以及新显示的 ARIA/原生弹层（`observedChange: "dialog"`）。重试提交前，应在预期显示结果的 frame 中核对确认消息或状态。

在可写会话中，`storage_clear_site_data` 无需配置 `stateDir`，其中 `browser_admin` 要求显式指定 `domains`/`origins` 或 `allKnown: true`。只有 `save` 和 `restore` 依赖 `stateDir`。

当 `browser_evaluate` 同时传入 `world: "main"` 与元素 `ref` 时，会通过 CDP `Runtime.callFunctionOn` 直接绑定元素，以避免向 `globalThis` 写入临时属性。由于 CDP `callFunctionOn` 不支持同步执行超时参数，宿主超时仅表示调用方停止等待，页面里已经开始的同步脚本仍可能继续执行；涉及副作用的操作超时后请先核对页面状态再重试。

`browser_act` 在派发第 0 步之前会对整批 `steps` 做静态参数预校验（覆盖 `hover`、`type` 的 `replace`/`keyDelay`、`press_key` 组合键及重复物理键、`scroll` 参数组合与 `wait` 条件），命中静态参数错误时返回 `completedSteps: 0`、`failedStepIndex`、`failedStepAction` 与 `retryable: false` 且零输入派发。读取 `browser://tabs/{tabId}/snapshot` 资源或执行 Set-of-Marks（`marks`）标注截图不会推进 `diff` 快照基线。`browser://state` 与 `browser_tabs` 暴露连接级 `inputBlocked`（仅在永久清理失败锁死托管输入时为 `true`，不含瞬态清理）；当其为 `true` 时应新建浏览器会话/连接，而不是反复刷新引用。

## 单端点双时代协议自动协商

所有传输方式（`stdio`、Streamable HTTP `/mcp` 与本地 `socket`）均在单一端点上自动识别并协商 MCP `2026-07-28` 与 `2025-11-25` / `2025-06-18`（`MCP_SUPPORTED_VERSIONS`）。

```bash
# 默认 stdio MCP 服务（agent 工具集；首次调用 open 时按需延迟启动浏览器）
npx -y --package=stealthcdp stealthcdp-mcp

# 仅保留 10 个核心工具，不加载任何扩展
npx -y --package=stealthcdp stealthcdp-mcp --extensions none

# 只读 inspect 模式连接已有外部浏览器并观察既有标签页
npx -y --package=stealthcdp stealthcdp-mcp --read-only --endpoint http://127.0.0.1:9222 --expose-existing-tabs

# 仅开放白名单脚本库，不暴露任意内联 JS 执行
npx -y --package=stealthcdp stealthcdp-mcp --script-dir ./scripts --extensions downloads,run_script,network

# 启动有头模式、拟人输入节奏、远程人工接管与带鉴权 POST /admin/shutdown 的 HTTP MCP 服务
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

具备终端执行能力的编码智能体可完全跳过 MCP 工具 Schema 注入开销，直接通过简洁子命令操控常驻本地守护进程（默认原生对接 `agent` 工具集）：

```bash
# 准备白名单脚本（函数体）并启动本地守护进程（状态文件权限受限为当前用户 0600）
mkdir -p ./scripts && printf 'return { title: document.title };\n' > ./scripts/extract.js
stealthcdp daemon start --input-mode human --script-dir ./scripts

# 同页可直接执行的完整路径：打开页面、开启采集、快照/基线对比、截图、白名单脚本落盘与读取采集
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

# 表单与子帧示意命令（请将 e3/e5/f2 替换为当前页面快照返回的实际引用与帧 ID）
stealthcdp read e3 e5
stealthcdp wait --text "Saved" --frame f2
stealthcdp fill e3 "agent@example.com" --submit --diff
stealthcdp batch --stdin --diff <<'EOF'
[{"action":"fill","ref":"e3","text":"user"},{"action":"click","ref":"e5"}]
EOF

# 关闭指定标签页或整条浏览器会话，再停止守护进程
stealthcdp close t1
stealthcdp close browser
stealthcdp daemon stop
```

支持的 CLI 子命令包括：`daemon`（`start|stop|status`，支持 `--input-mode` 与 `--input-activate-tab auto|never` 任意顺序组合）、`open`（`--background`）、`goto`（`--reload`）、`back`、`forward`、`reload`、`tabs`（`--filter`、`--verbose`）、`close`（`<tabId>` / `--tab <id>` / `browser` / `--all`）、`snap`（`--full|--viewport|--diff`、`--since`、`--exclude-disabled`、`--limit`、`--offset`）、`find`、`read`、`wait`、`shot`、`click`、`fill`、`type`、`press`、`select`、`check`、`hover`、`drag`、`scroll`、`dialog`、`batch`、`eval`（`--script-file`、`--save-as`、`--overwrite`、`--encoding`）、`downloads`（`list|wait|get`）、`net`（`start|stop|read|clear|body`、`--limit`）与 `console`（`start|stop|read|clear`、`--limit`）。子命令不支持的选项与裸 `close` 会在连接守护进程前直接拒绝。追加 `--json` 输出结构化 JSON；导航与交互命令含 `hover`、`dialog` 均支持 `--snap` 或 `--diff`；`batch` 支持 `--stdin` 读取不超过 1 MiB 的 JSON 步骤数组或严格 `{ "steps": [...] }` 对象，`dialog` 仅接受 `accept` 或 `dismiss`。注意启用 `--input-activate-tab never` 或 `background: true` 时，Chromium 可能节流后台标签页定时器与动画帧（卡顿输入仍由 StealthCDP 呈现恢复机制兜底）。

## 安全边界与 `beforeAction` 策略钩子

- **只读模式（`--read-only` / `readOnly: true`）**：默认自动切换为 `toolset: 'inspect'`（严格仅暴露 6 个只读观察工具，移除 `saveAs`、`browser_capture` 与 `browser_response_body`；仅在 `extensions` 显式列出时追加只读 `network`/`console`），执行工具注册、Schema 裁剪与操作层只读校验，跳过 `Browser.setDownloadBehavior`；配置外部 `--endpoint` / `connect` 时会在首次观察调用惰性连接已有浏览器而不新建或导航标签页（观察该外部浏览器既有标签页需一并传 `--expose-existing-tabs` / `exposeExistingTabs: true`）。同时传 `readOnly: true` 与 `toolset: 'agent'` 会抛出 `TypeError`。
- **目录沙箱隔离**。文件上传（`uploadDir`）、下载、截图及 `eval` 的 `saveAs` 落盘产物均强制校验目录边界（其中 `eval` 的 `saveAs` 对 JSON/文本/内联产物上限 12 MiB 解码字节 / 16 MiB Base64 或 JSON 字符传输上限，超过 12 MiB 的 `Blob`/`ArrayBuffer` 自动单次执行按 3 MiB 分片流式写入独占暂存文件并校验增量 SHA-256，最高支持 100 MiB，通过原子 `rename`/`link` 提交，仅在不支持硬链接的文件系统回退为排他 `COPYFILE_EXCL`；内联截图走独立的 `MAX_SCREENSHOT_BYTES` 上限，浏览器常规下载不受 `saveAs` 上限约束）。白名单 `.js`/`.mjs` 脚本库（`scriptDir`，强制 `realpath` 包含、常规文件与解析后后缀校验，且禁止与 `downloadDir`/`stateDir` 重叠）以及加密会话状态（`stateDir` 和 32 字节 `stateKey`）同样强制校验目录边界。编程 API 与 `--endpoint` 连接需显式开启下载。CLI 自行启动的非只读/非 `inspect` 浏览器（含 `--user-data-dir`）默认使用 `~/Downloads/stealthcdp`，可用 `--download-dir` 指定其他目录或用 `--no-download-dir` 关闭。
- **手动下载**。Chrome 的下载目录对整个浏览器上下文生效，包括与 `--endpoint` 连接共享默认上下文的其他标签页。对未附着标签页或瞬态弹窗触发的新下载，StealthCDP 会在下载完成后按 Chrome 建议的文件名和扩展名保存，清洗不安全字符并避免覆盖同名文件。若目标已消失，只有在所有活跃上下文已配置的下载目录去重后仅有一个时才恢复文件名，否则保留 GUID。无法关联到标签页的下载不会出现在 MCP 下载回执中，也不会推进等待游标。
- **原生下载控件**。调用 `Browser.setDownloadBehavior` 后，Chromium 会挂载 DevTools 下载代理，不再转发原生打开操作。如需在有头独立配置中保留 Chrome 原生下载气泡与点击打开功能，请传 `--no-download-dir`，并通过配置目录的 `Preferences`（如使用 `updateProfileSettings()`）设置 `download.default_directory` 和 `download.prompt_for_download`。
- **HTTP 生命周期与 2025 时代会话配额**：配置 `onShutdown`（CLI `--http` 模式自动接入）后，本地环回 HTTP 服务提供幂等的 Bearer 鉴权 `POST /admin/shutdown`（返回 `202`）优雅关闭入口；服务端配置的任意已认证令牌均可调用该入口，因此在共享多租户宿主中除非信任所有令牌停机，否则不要配置 `onShutdown`。`/mcp` 上有状态兼容会话默认每个 lease 最多 `16` 个并发会话（`--max-sessions-per-lease` / `maxSessionsPerLease`），空闲超时 `300_000` ms（`--session-idle-ms` / `sessionIdleMs`）；满额返回 `429` 前会先同步回收已超时的空闲会话。
- **`beforeAction` 审计钩子**：宿主应用可拦截每次 `BrowserActionContext`（`open`、`goto`、`reload`、`click`、`fill`、含 `scriptSha256` 的 `evaluate`、`storage_state` 等），抛出 `ActionBlockedError` 拒绝越权域名或敏感操作。
