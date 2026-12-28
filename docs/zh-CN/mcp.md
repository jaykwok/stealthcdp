# MCP 服务与零 Token CLI（`stealthcdp`）

[English](../mcp.md)

`stealthcdp` 提供按意图拆分的 Model Context Protocol（MCP）服务端（`stealthcdp-mcp`）以及共用同一强类型执行内核的零 Token 本地薄客户端 CLI（`stealthcdp`）。

## 快速开始

### 接入 MCP 客户端（`stdio`）

将 `stealthcdp-mcp` 加入 Claude Code、Codex、Cursor 或任意 MCP 客户端配置。单端点自动协商 MCP `2026-07-28` 与 `2025-11-25` / `2025-06-18`（`MCP_SUPPORTED_VERSIONS`）：

```json
{
  "mcpServers": {
    "browser": {
      "command": "npx",
      "args": ["-y", "--package=stealthcdp", "stealthcdp-mcp"]
    }
  }
}
```

### 常用启动组合（CLI 参数）

```bash
# 默认 stdio MCP 服务（agent 工具集；首次调用 open 时延迟启动浏览器）
npx -y --package=stealthcdp stealthcdp-mcp

# 仅启用 10 个核心工具，不加载扩展
npx -y --package=stealthcdp stealthcdp-mcp --extensions none

# 只读 inspect 模式附着到已有外部 Chrome 实例
npx -y --package=stealthcdp stealthcdp-mcp --read-only --endpoint http://127.0.0.1:9222 --expose-existing-tabs

# 仅开放白名单脚本库，不暴露任意内联 JS 执行
npx -y --package=stealthcdp stealthcdp-mcp --script-dir ./scripts --extensions downloads,run_script,network

# 启动鉴权 Streamable HTTP 服务，开启拟人输入节奏与远程人工接管
STEALTHCDP_MCP_TOKEN="$(openssl rand -hex 32)" \
  npx -y --package=stealthcdp stealthcdp-mcp --http --port 3100 --headful --input-mode human --remote-handoff
```

### 零 Token 本地 CLI

```bash
# 启动本地守护进程（写入 0600 状态文件），无需加载 MCP Schema 即可执行浏览器操作
mkdir -p ./scripts ./uploads
printf 'return { title: document.title };\n' > ./scripts/extract.js
stealthcdp daemon start --input-mode human --script-dir ./scripts --upload-dir ./uploads \
  --extensions downloads,evaluate,run_script,network,console,admin

stealthcdp open https://example.com --wait-until domcontentloaded --snapshot true
stealthcdp snap --mode diff
stealthcdp shot preview.jpg
stealthcdp run extract.js --save-as export.json --min-bytes 2
stealthcdp tools
stealthcdp daemon stop
```

## MCP 工具集与速查表

`createBrowserMcpServer` 在 20 个工具（`BROWSER_MCP_TOOLS`）之上提供两套工具集（`BROWSER_MCP_TOOLSETS`）：

- **`toolset: 'agent'`（默认）**：注册 **10 个核心工具**（`AGENT_MCP_TOOLS`）以及按宿主能力门控的扩展工具（`AGENT_EXTENSION_TOOLS`）。默认仅在满足宿主前提时启用 `downloads`（配置 `downloadDir`）、`evaluate` 与 `handoff`（远程接管可用）；`fetch`、`run_script`、`network`、`console` 与 `admin` 通过 `--extensions` / `extensions` 按需启用（传 `--extensions none` 或 `extensions: []` 仅注册 10 个核心工具）。未知或已废弃的 `disabledTools` 会抛 `TypeError`，且单个禁用不隐式级联（完整只读隔离请用 `--read-only` / `toolset: 'inspect'`）。
- **`toolset: 'inspect'`（`--read-only` / `readOnly: true` 下的默认工具集）**：严格只注册 **6 个只读观察工具**（`INSPECT_MCP_TOOLS`，裁剪 `saveAs`、`returnImage`、`browser_capture` 与 `browser_response_body`），仅当 `extensions` 显式列出时追加只读 `browser_network` / `browser_console`。将 `readOnly: true` 与 `toolset: 'agent'` 混用会抛 `TypeError`。

| 工具                    | 分组   | 核心能力摘要                                                                                                                                                                                                                                                                                     |
| ----------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `browser_tabs`          | 观察   | 列出标签页（含 `sessionId`/`tag`/`protected`/`owned`）、子帧（含 `name`）、弹窗、`activeTabId` 与 `inputBlocked`，不启动浏览器（支持 `filter`/`tag`/`onlyOwned`/`onlyCurrentConnection`/`verbose`）。                                                                                            |
| `browser_snapshot`      | 观察   | 输出 `[eN]` 引用与 `[sN]` 快照 ID（默认 `interactive`，支持 `diff`/`viewport`/`full`/`since`、`root` 引用或 `{ role, name?, exact? }` / `rootCss`、`roles`/`excludeRoles`、`excludeOffscreen`/`maxValueLength`/`includeFrameList`/`frameId`/`frame`，长值输出 `valueTruncated`/`valueLength`）。 |
| `browser_find`          | 观察   | 跨 open/closed Shadow DOM 与子帧按 `{ role, css, text, xpath }` 查找元素，支持 `visible`/`enabled` 过滤。                                                                                                                                                                                        |
| `browser_read`          | 观察   | 批量读取实时 `value`（密码自动掩码；超 1,000 字符输出 `valueTruncated`/`valueLength`）、`checked`、`selected*`、`disabled`、`readonly`、`visible`、`href`、`text`。                                                                                                                              |
| `browser_wait`          | 观察   | 等待单文档锚定的 `condition`（`target`/`ref` 默认 `state: 'visible'`、`url`、`textGone`、`loadState`）或固定 `ms`。                                                                                                                                                                              |
| `browser_screenshot`    | 观察   | 截取视口、`fullPage`、单元素（`ref`/`target`+`frame`）或 Set-of-Marks（`marks`）；默认 `preset: 'preview'`，支持 `original` 与 `returnImage: false`。                                                                                                                                            |
| `browser_navigate`      | 核心写 | `open`（`background`/`tag`/`protected`/`ephemeral: "connection"`、严格 CAS `uniqueTag`、`cloneSessionStorageFromTabId` 与已退出浏览器自恢复）、`goto`（`reloadIfSameDocument`）、`back`、`forward`、`reload` 及 `tab_meta`（`tag`/`protected`/`uniqueTag`）。                                    |
| `browser_act`           | 核心写 | 顺序执行、遇错即停的 1–20 步 `steps`（`click`/`fill`/`type`/`select`/`check`/`drag`/`scroll`/`upload`/`wait`；动态 `target` 步骤支持 `optional: true`；内联 `fill` 返回 `verified`/`valueLength`/`valueTruncated`）+ `expect`（含紧凑 `modal` 摘要）+ `snapshot`。                               |
| `browser_dialog`        | 核心写 | 走中断通道应答原生 JS 弹窗，支持可选后置 `snapshot`。                                                                                                                                                                                                                                            |
| `browser_close_tab`     | 核心写 | 关闭显式指定的 `tabId`（拒绝 `"active"`；遇 `protected` 拒绝关闭除非传 `force: true`；支持锁内复检 `expectedTag`/`expectedSessionId`/`onlyOwned` 前置条件）。                                                                                                                                    |
| `browser_downloads`     | 扩展   | `list` / `wait` / `get` 下载记录，返回 `path`/`sizeBytes`/`sha256` 与 `wait_start`/`in_progress` 超时诊断。                                                                                                                                                                                      |
| `browser_evaluate`      | 扩展   | 执行内联 JS 或 `--script-dir` 沙箱 `scriptFile`（支持 `frameId`/`frame`、`arg`、`saveAs` 与可选后置 `snapshot`）。                                                                                                                                                                               |
| `browser_fetch`         | 扩展   | 在孤立世界与同页共享读车道执行带 Cookie/Origin 的认证 `fetch()`（同页可并发），支持内联 `text`/`json`/`base64` 或流式二进制 `saveAs`（`saveAs` 默认开启 `requireOk: true`，支持 `rejectContentTypes` 与 `contentDispositionFilename`）。                                                         |
| `browser_run_script`    | 扩展   | 仅执行 `--script-dir` 白名单 `.js`/`.mjs` 脚本，不暴露任意内联 JS 求值（`run_script`，支持 `concurrency: "parallel"` 共享读车道并行执行且要求无 `ref`/`snapshot`，支持 `saveAs` 与后置 `snapshot`）。                                                                                            |
| `browser_network`       | 扩展   | 读取网络请求记录（`durationMs` 计至响应头或失败，支持 `resourceTypes` 与 `onlyErrors`）。                                                                                                                                                                                                        |
| `browser_console`       | 扩展   | 读取控制台与页面异常日志（支持 `levels`、`limit`）。                                                                                                                                                                                                                                             |
| `browser_capture`       | 扩展   | 启动、停止或清空 `network` / `console` 采集通道（仅可写会话）。                                                                                                                                                                                                                                  |
| `browser_response_body` | 扩展   | 按 `requestId` 读取已采集响应体字节（需 `--allow-network-body`，仅可写会话）。                                                                                                                                                                                                                   |
| `browser_handoff`       | 扩展   | 通过 MCP elicitation 或鉴权 HTTP 远程视图暂停自动操作，交由人工接管。                                                                                                                                                                                                                            |
| `browser_admin`         | 扩展   | 判别联合管理命令：`close_browser`、`input_policy_*`、`environment_*`、`storage_*`（按需启用 `admin`）。                                                                                                                                                                                          |

## 常用 MCP 场景配方

### 1. 打开页面、增量快照与批量操作

常规 DOM 交互优先使用 `browser_snapshot`（`mode: 'interactive'` 或 `'diff'`），用 `browser_act` 在一次往返中串联填写、等待稳态、点击与结果核验：

```json
{
  "steps": [
    {
      "action": "click",
      "target": { "role": "button", "name": "我知道了" },
      "optional": true
    },
    { "action": "fill", "target": { "css": "#title" }, "textFile": "title.txt" },
    { "action": "wait", "matchStepIndex": 1, "stableMs": 300 },
    {
      "action": "click",
      "target": { "role": "button", "name": "Submit" },
      "frame": { "name": "checkout" }
    }
  ],
  "expect": { "anyOf": [{ "modal": true }, { "newTab": true }] },
  "snapshot": { "mode": "diff", "excludeOffscreen": true, "includeFrameList": false }
}
```

### 2. 截图与 Set-of-Marks 标注（`browser_screenshot`）

`browser_screenshot` 通过两个正交参数 `preset`（`"preview"` | `"original"`）与 `returnImage`（`true` | `false`），明确区分**视觉观察、无损原图归档与仅保存文件**三种用途：

- **默认轻量视觉预览（`preset: "preview"`）**：MCP、`DaemonClient.screenshot()` 与 CLI `shot` 统一默认采用 `format: "jpeg"`、`quality: 80` 与 `maxWidth: 1280`（覆盖视口、`fullPage` 与单元素），一次拍摄即消除 HiDPI 像素冗余；显式传入 `format`（如文字密集页面传 `preset: "preview", format: "png"`）、`quality`、`scale` 或 `maxWidth` 始终优先。
- **无损原图归档（`preset: "original"`）**：原始分辨率无损 PNG，不默认限宽，且**绝不**静默将 PNG 降级为 JPEG 或二次重拍。
- **纯落盘零回传（`saveAs` + `returnImage: false`）**：原子写入 `downloadDir`，仅返回数百字节元数据（含 `tabId`、`savedAs`、`mimeType`、`bytes`、`width`、`height`），不构造 Base64 图像块（适用 32 MB（`32,000,000` 字节）归档上限，不受 4.5 MB（`4,500,000` 字节）内联上限约束）。已知扩展名（`.png`、`.jpg`/`.jpeg`、`.webp`）严格校验与编码一致（未传 `format` 时自动按扩展名推断）。
- **统一内联大小保护**：所有 `returnImage: true` 截图——包括 `marks`、元素、显式 `scale`、`jpeg` 与 `webp`——均统一执行 **4.5 MB**（`4,500,000` 字节）原始字节内联上限（避免 Base64 触发 Socket 8 MiB 输出缓冲断连），超限时明确报错引导改用 `preset: "preview"` 或 `saveAs` + `returnImage: false`。
- **单元素与 Set-of-Marks**：支持 `ref` 或动态 `target`（配合可选 `frameId` / `frame`），元素截图启用 `captureBeyondViewport: true` 避免长元素截断；`marks: "interactive" | "all"` 绘制高对比 5×7 带边框标签并自动防重叠（仅 PNG，`preview` 默认限宽 `1280`，`original` 不限宽，支持 `includeFrames: true`）。

| 捕获模式 / 参数                 | 兼容参数                                                           | 说明                                                                                          |
| ------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `preset: "preview"`（默认）     | 任意模式；显式 `format`/`quality`/`scale`/`maxWidth` 覆盖          | MCP、Client 与 CLI 统一默认：`jpeg` q80、`maxWidth: 1280`（`marks` 保持 `png` 且限宽 1280）。 |
| `preset: "original"`            | 任意模式；支持显式参数覆盖                                         | 原分辨率无损 `png`（CLI 传 `--preset original`），绝不静默切换格式。                          |
| `fullPage: true`                | `preset`、`format`、`quality`、`scale` 或 `maxWidth`               | 与 `ref`、`target`、`marks` 互斥。                                                            |
| `ref` 或 `target`               | `preset`、`format`、`quality`、`scale` 或 `maxWidth`（配 `frame`） | 启用 `captureBeyondViewport: true`；与 `fullPage`/`marks` 互斥。                              |
| `marks: "interactive"\|"all"`   | `preset`、`includeFrames`、`scale` 或 `maxWidth`、`format: "png"`  | 仅支持 PNG；不推进 `browser_snapshot` 的 `diff` 基线。                                        |
| `saveAs` + `returnImage: false` | 任意捕获模式（可写且配置 `downloadDir`）                           | 原子写盘并省略 Base64 图像块（归档上限 32 MB）。                                              |

```json
{
  "preset": "original",
  "target": { "css": "#invoice-summary" },
  "frame": { "name": "billing" },
  "saveAs": "invoice.png",
  "returnImage": false
}
```

```bash
# 轻量预览（默认）、原图本地归档、服务端纯落盘归档与元素/标注截图
stealthcdp shot preview.jpg
stealthcdp shot report.png --preset original
stealthcdp shot full.jpg --full-page
stealthcdp shot card.png --css "#invoice-summary" --frame-name billing
stealthcdp shot marks.png --marks interactive --include-frames
stealthcdp shot --save-as archive.png --preset original  # 自动附加 returnImage=false
stealthcdp shot --save-as preview.jpg                    # 压缩预览仅在服务端落盘
```

### 3. 白名单脚本与大产物落盘

启用 `--script-dir ./scripts --extensions run_script` 即可在关闭任意内联求值的情况下调用受控脚本，并将 JSON 或大型二进制 `Blob` / `ArrayBuffer` 产物按字节上下界直接落盘至 `downloadDir`：

```json
{
  "scriptFile": "extract.js",
  "arg": { "pid": "123" },
  "saveAs": { "name": "export.json", "overwrite": true, "minBytes": 2 }
}
```

## 执行、等待与自恢复语义

### 原生多标签页并发（`maxConcurrentTabs`）

自 `v0.6.0` 起，MCP 与 CLI 服务端默认通过严格的五层锁模型（`Session LifecycleBarrier` → `Browser LifecycleBarrier` → 按 `targetId` 的单标签页 FIFO `OperationQueue` → Browser 并发额度闸门 `ConcurrencyGate` → 连接级 `InputCoordinator`）**并行执行不同标签页上的操作**；Node.js SDK（`Browser`、`Tab`）与 `stealthcdp/raw` 继续保持既有自由异步语义：

- **同页独占 FIFO + 写者优先共享读车道**：针对不同 `tabId`（`t1`、`t2`、`t3`）的导航、等待、快照、截图与脚本默认并发执行，上限由 `maxConcurrentTabs` 控制（默认 `4`，可通过 `--max-concurrent-tabs <n>` 或 `BrowserMcpOptions` / `BrowserSessionManagerOptions` 调整）。同一标签页上，DOM 交互、导航与串行脚本继续严格 FIFO，而 `browser_fetch` 与 `browser_run_script({ concurrency: "parallel" })`（要求无 `ref`/`snapshot`）运行在写者优先的共享读车道上，同页可彼此并行，同时与导航/写操作严格互斥、绝不饿死写者，且继续受 `maxConcurrentTabs` 并发额度约束。排队请求在各自标签页队列等待，不抢占其他标签页额度；整体等待数受 `queueLimit`（默认 `32`）约束。将 `maxConcurrentTabs` 设为 `1` 可恢复单并发执行。
- **连接级临时标签页（`ephemeral: "connection"`）**：在持久本地 Socket 或 `stdio` 连接上调用 `browser_navigate({ action: "open", ephemeral: "connection" })`（在 `open` 与 `tab_meta` 中均与 `protected: true` 互斥）可将新标签页绑定到当前连接的 `ClientScope`。连接正常关闭或进程崩溃（`SIGKILL`）断开时，服务端会自动发起临时标签页回收，无需依赖定时器或 TTL 猜测（若底层 CDP 关闭失败，该页仍保留临时归属标记并记录 `ephemeral-reap-failed` 诊断事件）。
- **共享输入锁与 `open` 并发控制**：托管键鼠输入与标签页激活继续复用连接级 `InputCoordinator` 串行互斥（避免多标签页交错键鼠或争抢焦点，并通过单调 `frontTab` 激活代际防止迟到 `Page.bringToFront` 回包污染焦点缓存）。`browser_navigate({ action: "open" })` 即使在连续创建超时时也通过 `holdPermit` 严守 `maxConcurrentTabs` 上限，在 `Target.createTarget` 返回并同步预占新标签页 FIFO 槽位前不暴露早到的 `about:blank` 目标，关闭超时后的迟到孤儿页（若关闭被拒则自动恢复该显式目标至可见以便 `browser_tabs` 处置），并在发送前台 `Target.createTarget` 前协调 `browser.input`、调用方超时即释放输入锁（`background: true` 跳过输入锁）。
- **分级生命周期屏障与中断穿透**：写优先读写屏障防止释放/关闭操作饥饿（涵盖 `session.release()`、`close_browser`、`handoff`、`storage_*`、`recoverExitedBrowser` 及池内浏览器销毁），并将租约级独占隔离在当前 Session 内，不阻塞共享同一浏览器的其他健康租约。中断通道（`browser_dialog`、`browser_downloads`、`browser_tabs`、`browser_handoff` 应答）在存在活跃读操作时可穿过等待中的销毁型写锁以解除弹窗阻塞，活跃读操作清零后则让位给等待中的销毁写锁以防饥饿，且在等待活跃销毁期间严格遵守工具超时截止时间。超时后的后台清理通过操作级 `holdCurrent` 仅锁定所属标签页及读锁，不阻塞兄弟标签页；`close_tab` 超时后则通过 `holdTab` 仅保持目标标签页的 Level-3 FIFO 队列而不持有生命周期读锁（已通过 Level 1 准入的其他排队请求仍会在其截止时间内延迟优雅释放 `session.release()`，而 `session.dispose()` 会立即主动取消并回收）。
- **目标绑定、队列回收与 `newTabs` 归属**：并发操控多个标签页时应显式传入 `tabId`（`t1`、`t2`）。省略 `tabId` 或传入 `"active"` 会在入队前解析并绑定一次具体 CDP `targetId`（排队期间目标关闭则直接报 `DisconnectedError`，绝不漂移至其他标签页；存在先后依赖的调用如先 `open` 再操作新页须等待前一步完成）。关闭标签页会立即回收其队列并拒绝尚未开始的排队任务。`session.act`、`browser_act` 与 `expect.newTab` 统一通过 `attributedNewTabs()` 判定归属：有明确 CDP `openerId` 时严格按来源匹配；无 `openerId`（如 `rel="noopener"`）仅在整个观测窗口内未发生过任何竞争操作或并发 `open` 时回退差集，避免并发误认领。

### `open` 对已退出自有浏览器的受控自恢复

当用户手动关闭 StealthCDP 启动的 Chrome 窗口或 Chrome 进程崩溃后，CDP 连接会断开；现有常规命令（`click`、`snap`、`goto`、`act`、`eval` 等）仍保持快速报 `DisconnectedError`，避免静默掩盖已丢失的页面状态。

仅可写模式下的 **`browser_navigate({ action: "open" })`**（含 `stealthcdp open`）具备受控自恢复能力：

- **触发条件**：当前会话持有自有浏览器进程（`browser.owned`）、CDP 连接已断开，且确认操作系统进程已退出（或在工具截止时间内的短暂等待中完成退出）。
- **恢复行为**：先执行 `beforeAction` 审批（审批被拒时零清理、零重启），随后释放旧引用/标签页/下载游标与池分配，并在浏览器池内跨租约串行化旧实例回收以释放持久 `userDataDir` 锁，最后重新获取浏览器并打开目标页面。
- **恢复回执**：成功回执（以及恢复成功后若导航或 `expect` 失败时的错误回执）均携带 `browserRecovered: true`，提醒调用方旧标签页与引用已清空；常规 `open` 不输出该字段。
- **拒绝恢复场景**：CDP 断连但 Chrome 进程仍在运行、外部 `--endpoint` 连接或已移交所有权的浏览器（`!browser.owned`）、存活连接被标记 `input.blocked`、传入了 `cloneSessionStorageFromTabId`（禁止跨浏览器实例派生），或只读/`inspect` 会话。
- **同源内存态 `sessionStorage` 派生（`cloneSessionStorageFromTabId`）**：`browser_navigate({ action: "open", url, cloneSessionStorageFromTabId })`（CLI `open --clone-session-storage-from-tab-id <tabId>`）采用两阶段非嵌套调度（阶段 1 的 `tab_shared` 读许可在阶段 2 `open` 许可前释放，保证 `maxConcurrentTabs: 1` 绝不自锁）：阶段 1 先执行 `beforeAction` 审批，校验来源页存活、未崩溃、无未关闭弹窗、处于同一会话及同一 `BrowserContext` 且与目标 `url` 严格同源，在孤立世界读取 `sessionStorage`（UTF-8 上限 2 MiB，绝不写入日志、回执或错误详情）；阶段 2 复核精确的 `(sessionId, browser, context)` 身份及来源页的存活与同源文档身份（禁止浏览器退出自恢复），创建新标签页并在首次 `tab.goto(url)` 前通过临时 `visitOrigins` 在内存中注入非空 `sessionStorage`（绝不注入 `Page.addScriptToEvaluateOnNewDocument`），注入或导航失败时自动关闭新建标签页（若关闭自身失败则标记 `retryable: false`）。StealthCDP 不会将派生数据落盘到 SDK 状态文件，但浏览器进程自身的存储生命周期仍由 Chrome 管理。

### 导航、派发追踪与批次安全

- **统一截止时间与 `DispatchLedger`**：单次调用从排队等待、选页、`beforeAction`、执行、`expect` 到后置 `snapshot` 共享同一截止时间。一旦变更或导航命令真实送出至传输层，超时或失败统一报告 `dispatch: "sent"` 与 `retryable: false`（绝不虚报 `actionCompleted: true`）；派发前拒绝、纯 `wait` 批次或零输入无操作批次省略 `dispatch` 并保持原生可重试分类。
- **单趟整批静态预检**：`browser_act` 在派发第 0 步前校验全部 `steps`、`expect` 与 `snapshot` 选项，静态错误直接返回 `completedSteps: 0`、`failedStepIndex`、`failedStepAction` 与 `retryable: false`，零输入派发。
- **文档锚定与复合动作保护**：所有文档作用域等待（`browser_wait`、`browser_navigate.expect`、`browser_act` `wait` 步骤与 `browser_act.expect`）、相对导航（`reload`/`back`/`forward`）及动态 `target` 交互均锚定 `(frame, session, generation, documentCommit)`，跨越 `beforeAction`、激活标签页与分阶段输入持续复检，防止导航或子帧漂移导致误操作或拼凑跨文档结果。
- **步骤核验、`optional` 可选步骤、紧凑弹窗摘要与内联 `fill` 回执**：
  - `browser_act` 在使用动态 `target` 的 `click`/`fill`/`select`/`check` 步骤上支持 `optional: true`（静态拒绝搭配 `ref`，且禁止 `matchStepIndex` 引用可选步骤）。仅在操作尚未派发且抛出 `ActionabilityError`（`reason: "target-not-found"` 或 `"target-hidden"`）时跳过并记为 `{ skipped: true, reason: "target_not_found" | "target_hidden" }`，`skippedSteps` 与 `completedSteps` 独立统计；多目标歧义、禁用/被遮挡控件、子帧缺失、`beforeAction`/人工接管拒绝、断连、超时、取消与派发后错误**绝不**跳过。
  - 内联 `fill` 回执新增 `valueLength`、`valueTruncated`（预览超过 500 字符时）与页面侧全文精确比对的 `verified`（无需把大段富文本回传至 Node；对虚拟化 `proxy-textarea`、非替换式 `type` 及敏感控件省略 `verified`，同时保持密码与 `textFile` 脱敏边界）。
  - `expect: { modal: true }` 直接复用同一次 `Accessibility.getFullAXTree` 采集结果提取有界紧凑摘要（`role`、`name`、最多 500 字符的 `text` 且跳过输入框值与按钮文本、最多 12 个附带新签发 `[eN]` `ref`/`name`/`focused`/可选 `disabled` 的 `buttons`，遍历上限 500 个节点），零额外 CDP 调用；原生 JS 弹窗保持原有 `{ dialog }` 结构，不虚构按钮 `ref`。
  - 同时支持派发边界跨文档 `newDocument: true` 门控、步骤级 `value` / `matchStepIndex` + `stableMs` 稳态校验（自动拒绝虚拟化 `proxy-textarea` 缓冲区）、`expect.anyOf`（2–5 个不可嵌套分支）、`modalGone`、`download`、`newTab`、被动只读 `windowOpens` 与 `observedChange`（`"dom"` / `"dialog"`）。
- **快照与 `inputBlocked`**：`browser_snapshot` 在分页前执行 `roles` / `excludeRoles` 与 `excludeOffscreen: true` 过滤（跳过被滤除父容器时仍继续遍历子控件并独立保留 `activeDialog`；`excludeOffscreen` 独立于 `viewportOnly`，保留无布局盒子的节点并纳入差分作用域与缓存键），支持 `maxValueLength`（`0`–`10000`，默认 `500`；设为 `0` 时省略非敏感控件预览值但保留 `valueTruncated`、`valueLength` 与基于内部不序列化摘要的全文变更检测，密码控件始终掩码为 `'••••'`），支持 `includeFrameList: false`（省略顶层 `frames` 与 `Other frames:` 行，保留节点 `frameId` 与 `Iframe` 的 `childFrameId`，不影响差分缓存键），支持通过 `root`（元素引用或 ARIA `{ role, name?, exact? }`，直接基于单次 `Accessibility.getFullAXTree` 内存解析且零额外 DOM/Runtime 调用；CLI 传 `--root-role` / `--root-name` / `--root-exact`）或 `rootCss` 唯一匹配子树（互斥，失效绝不静默回退全页，也不推进全页 diff 基线，同样适用于后置快照），在 `diff` / `since: 'sN'` 下自动继承省略的过滤选项（`browser_read` 超过 1,000 字符亦输出 `valueTruncated`/`valueLength`），折叠重复 `about:blank` 子帧并默认抑制纯滚动 `offscreen` ↔ `in-viewport` 噪声（`includeViewportChurn: true` 可恢复）；读取 `browser://tabs/{tabId}/snapshot` 与 `marks` 截图均不推进 `diff` 基线。若 `browser_tabs` 或 `browser://state` 返回 `inputBlocked: true`，应重新建立会话而非反复刷新引用。
- **标签页元数据、归属过滤与严格 CAS `uniqueTag`**：`tag`、`protected`、`owned` 与内部只读 `creatorConnectionId`（修改 `tab_meta` 时自动保留，且与 `ephemeral: "connection"` 断连回收完全独立）均为绑定当前 `sessionId` 的内存态元数据（守护进程或会话重启后清空）。`browser_tabs` 支持 `onlyOwned: true`（排除 `owned: false` 的外部页面）与 `onlyCurrentConnection: true`（仅持久本地 Socket/`stdio` 连接可用，无状态 HTTP 直接拒绝）；两者均属于**查询过滤**而非同一租约内的强权限隔离，若活跃页被滤除则将 `activeTabId` 置为 `null` 同时在 `totalTabs` 中保留会话总页数。`browser_navigate({ action: "tab_meta" | "open" })` 支持严格 CAS 语义的 `uniqueTag: true`（配合 `expectedPreviousTabId`、`expectedSessionId`）：在单次无 `await` 的同步临界区内完成冲突复检、旧标签剥离与新标签写入——无冲突直接生效，存在其他持有者默认拒绝（`reason: "tag-conflict"`、`conflictTabIds`），唯一旧持有者处于 `protected: true` 时拒绝（`reason: "tab-protected"`），仅当 `expectedPreviousTabId` 精确匹配唯一未受保护旧页（且 `expectedSessionId` 匹配）时允许迁移并返回 `clearedTagFrom`（保留旧页的 `protected`/`owned`/`creatorConnectionId`）；`open` 提交发生并发冲突时会自动回收新建标签页。`tabs --tag` 支持子串/`*` 通配查询，而 `stealthcdp close --tag <tag>` 仅执行**精确**标签匹配，默认跳过外部页面（`owned: false`）与受保护页面（`--force` 仅解除 `protected`），并向服务端透传 `expectedTag`、`expectedSessionId` 与 `onlyOwned: true`，由服务端在单页锁内关闭前再次复检（并发改标等变化归入 `skippedChanged`）。

### 脚本失败阶段与大产物上限

- **`failedPhase` 阶段分类**：`browser_evaluate` 与 `browser_run_script` 失败时通过 `failedPhase` 区分 `"preflight"`（`scriptCompleted: false`；参数/策略校验、读文件或排队超时、`beforeAction`/`beforeSend` 拒绝、派发前文档漂移）、`"exec"`（`retryable: false` 且省略 `scriptCompleted`；派发后执行超时或页面未捕获异常）与 `"save"`（`scriptCompleted: true`、`retryable: false`；落盘或 `minBytes`/`expectedBytes` 校验失败）。
- **脚本后置快照状态**：当 `browser_evaluate` / `browser_run_script` 请求了 `snapshot` 但因原生弹窗或页面关闭无法采集时，结果仍保留脚本返回值，并显式返回 `snapshotSkipped: "dialog"`（附 `dialog`）或 `snapshotSkipped: "tabClosed"`（附 `tabClosed: true`），不会无提示消失。
- **产物流式上限、`rejectContentTypes` 与 `contentDispositionFilename`**：`saveAs` 对 JSON/文本/内联产物上限 **12 MiB** 解码字节（16 MiB 传输字符串）；`Blob` / `ArrayBuffer` 产物（含 `browser_fetch` 的 `saveAs` 流式落盘）在单次执行内按 3 MiB 分片流式写入并做增量 SHA-256 校验，最高 **100 MiB** 后原子提交。`browser_fetch` / `client.fetchToFile` 支持 `rejectContentTypes`（精确小写 MIME 或 `type/*`，如 `["text/html", "application/json"]`，CLI `--reject-content-types`），在浏览器侧完成 `requireOk` 判断后、**读取响应体前**直接拦截并取消响应体流，绝不创建或覆盖本地文件，返回 `failedPhase: "content_type"`、`retryable: false`、`status`、`url`、`mediaType` 与 `headers`。成功的 `browser_fetch` / `fetchToFile` 响应在服务端返回 `Content-Disposition` 时还会附带经安全清洗的 `contentDispositionFilename`（优先解析 RFC 5987 `filename*`，回退 RFC 6266 `filename`；跨域响应需服务端返回 `Access-Control-Expose-Headers: Content-Disposition`）。下载传输期间响应体会在浏览器侧暂存为 `Blob` 再切片传输（因此浏览器侧内存随单文件体积与并发下载数增长，受 `maxConcurrentTabs` 与 100 MiB 上限约束），完成、报错或取消后立即释放远端句柄。截图与常规浏览器下载使用各自独立的边界。

## 长连接守护进程客户端（`stealthcdp/client`）

对于多步业务编排、多标签页并发或同页并发附件下载，建议直接使用官方持久 IPC 客户端 `stealthcdp/client`。客户端在单条本地 Socket 长连接上多路复用所有请求（零子进程冷启动、零 Windows `cmd.exe` 转义坑、零 MCP 握手与 MCP Server 模块加载开销），并在 `close()` / `await using` 释放或进程异常退出时自动触发服务端回收 `ephemeral: "connection"` 临时标签页。调用超时严格分离：`args.timeout` 控制服务端工具执行期限，`options.timeout` 仅控制客户端 RPC 等待期限（省略 `options.timeout` 时保留默认 60 秒下限与 `args.timeout + 15 秒` 宽限）：

```ts
import {
  connectDaemon,
  ensureDaemon,
  daemonStatus,
  DaemonClient,
  ToolCallError,
  type ClientDialogOptions,
  type ClientDownloadsOptions,
  type ClientFindOptions,
  type ClientLocator,
  type ClientNavigateHistoryOptions,
  type ClientScreenshotOptions,
  type ClientScreenshotResult,
  type ClientSnapshotOptions,
  type ClientSnapshotRoleRoot,
  type ClientWaitOptions,
  type DaemonConcurrencyStats,
  type TabMetaOptions,
} from 'stealthcdp/client';

const status = await daemonStatus();
const slots: DaemonConcurrencyStats | undefined = status.concurrency;
console.log(status.running, status.config?.maxConcurrentTabs, slots?.availableSlots);

const { client } = await ensureDaemon({
  flags: ['--max-concurrent-tabs', '8', '--queue-limit', '64'],
  restartOnMismatch: true,
  leaseId: 'batch-worker',
});
try {
  const { tabId } = await client.open('https://example.com', {
    background: true,
    ephemeral: 'connection',
  });
  const roleRoot: ClientSnapshotRoleRoot = { role: 'form', name: 'Order', exact: true };
  const snapOpts: ClientSnapshotOptions = {
    mode: 'interactive',
    root: roleRoot,
    excludeOffscreen: true,
    includeFrameList: false,
    maxValueLength: 100,
  };
  await client.snapshot(tabId, snapOpts);
  const locator: ClientLocator = { role: 'button', name: 'Submit' };
  const findOpts: ClientFindOptions = { tabId, limit: 5 };
  await client.find(locator, findOpts);
  await client.read(['e1'], { tabId });
  const waitOpts: ClientWaitOptions = { tabId, ms: 50 };
  await client.wait(waitOpts);
  const shotOpts: ClientScreenshotOptions = { tabId, preset: 'preview' };
  const shot: ClientScreenshotResult = await client.screenshot(shotOpts);
  const navOpts: ClientNavigateHistoryOptions = { waitUntil: 'load' };
  await client.reload(tabId, navOpts);
  await client.back(tabId);
  await client.forward(tabId);
  const dlOpts: ClientDownloadsOptions = { action: 'list', tabId };
  await client.downloads(dlOpts);
  const dlgOpts: ClientDialogOptions = { tabId };
  void dlgOpts;
  const metaOpts: TabMetaOptions = { tag: 'worker:inbox', uniqueTag: true };
  await client.tabMeta(tabId, metaOpts);
  await client.tabs({ onlyCurrentConnection: true });
  // `client.runScript()` 已原生支持 `frame: { name | url }` 子帧执行。
  // 单条 Socket 连接在同一标签页上并发流式落盘多个认证附件：
  const files = await Promise.all([
    client.fetchToFile(
      '/api/file/1',
      { name: 'doc-1.pdf', overwrite: true },
      { tabId, rejectContentTypes: ['text/html', 'application/json'] },
    ),
    client.fetchToFile(
      '/api/file/2',
      { name: 'doc-2.pdf', overwrite: true },
      { tabId, rejectContentTypes: ['text/html', 'application/json'] },
    ),
  ]);
  console.log(
    files.length,
    files[0]?.contentDispositionFilename,
    shot.mimeType,
    client instanceof DaemonClient,
    typeof connectDaemon,
    typeof ToolCallError,
  );
} finally {
  await client.close();
}
```

## 零 Token CLI（`stealthcdp <cmd>`）

本地 CLI 直连本地守护进程轻量 RPC Socket，并与 `DaemonClient` 及 MCP Schema 保持 **1:1 规范参数对齐**（每个 CLI 参数均为对应 Client/MCP 字段的严格 kebab-case，所有可取反布尔参数统一支持 `--<name>`、`--no-<name>` 与 `--<name>=true|false`）：

1. **高频快捷命令**：`open`、`goto`、`back`、`forward`、`reload`、`tabs`、`tab-meta`、`close`、`snap`、`find`、`read`、`wait`、`shot`、`click`、`fill`、`press`、`dialog`、`eval`、`run`、`fetch`、`downloads`、`net`、`console`。（单步镜像命令 `type`/`select`/`check`/`hover`/`drag`/`scroll`/`upload` 与 `chain` 已在 `v0.8.0` 移除：完整 12 种动作批次请用 `act`，多步或并发编排请用 `stealthcdp/client`。）
2. **完整 `act` 请求**：通过内联参数、`--stdin` 或 `--file <path>` 提交完整 `browser_act` JSON，支持 `--tab-id`、`--timeout` 与 `--snapshot`（与顶层 JSON 字段冲突时在连接前报错）。
3. **直接操作与资源入口**：`tools`、`describe <tool>`、`call <tool>`、`resource list|read <uri>` 直接访问守护进程暴露的全部操作与未来字段。`call` 仅接受 `--stdin`、`--file`、`--lease-id`、`--socket-path`、`--token-env`、`--json` 并原样透传 JSON。（`browser_handoff` 需交互式 MCP elicitation 或 HTTP 远程客户端，本地 CLI 会直接快速失败。）

| 类别       | 命令                                                                                             | 常用参数                                                                                                                                                                                                                                                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 守护进程   | `daemon start\|ensure\|status\|stop`                                                             | `start`/`ensure` 支持服务端参数，`ensure` 支持 `--restart-on-mismatch`，支持 `--json`                                                                                                                                                                                                                                                                  |
| 导航       | `open`、`goto`、`back`、`forward`、`reload`、`tabs`、`tab-meta`、`close <tabId\|--tag\|browser>` | `--tab-id`、`--wait-until`、`--wait-text`/`--wait-css`/`--wait-frame-name`、`--background`、`--tag`、`--unique-tag`/`--expected-previous-tab-id`/`--expected-session-id`、`--clone-session-storage-from-tab-id`、`--only-owned`、`--protected`/`--no-protected`、`--ephemeral`、`--expected-tag`、`--force`、`--reload-if-same-document`、`--snapshot` |
| 观察       | `snap`、`find`、`read`、`wait`、`shot`                                                           | `--mode`、`--root`/`--root-css`/`--root-role`+`--root-name`+`--root-exact`、`--roles`/`--exclude-roles`、`--include-boxes`/`--include-frame-list`、`--exclude-disabled`、`--exclude-readonly`、`--exclude-offscreen`、`--max-value-length`、`--frame-id`/`--frame-name`/`--frame-url`、`--since`、`--marks`、`--preset`                                |
| 交互       | `click`、`fill`、`press`、`dialog`、`act`                                                        | 动态 `--css`/`--role`/`--name`/`--text`/`--xpath`、`--optional`、`--button`、`--click-count`、`--text-file`、`--wait-for`、`--expect`、`--snapshot`、`--stdin`、`--file`                                                                                                                                                                               |
| 脚本与诊断 | `eval`、`run`、`fetch`、`downloads`、`net`、`console`                                            | `--world`、`--concurrency`、`--method`、`--header`、`--body`、`--require-ok`/`--no-require-ok`、`--reject-content-types`、`--arg`/`--arg-kv`/`--arg-text`、`--save-as`、`--snapshot`、`--only-errors`、`--include-runtime`、`--resource-types`、`--levels`                                                                                             |
| 直接 RPC   | `tools`、`describe <tool>`、`call <tool>`、`resource list\|read <uri>`                           | `--stdin`、`--file`、`--json`、`--lease-id`、`--socket-path`、`--token-env`                                                                                                                                                                                                                                                                            |

核心行为约定：

- **幂等守护进程管理与实时并发槽位（`daemon ensure` 与 `daemon status`）**：`daemon status [--json]`（以及 `daemonStatus()` / `client.status()`）直接从存活守护进程返回 `running`、`pid`、`path`、`statePath`、`version`、脱敏规范化后的生效配置 `config` 以及调度器实时 `concurrency` 指标（`maxConcurrentTabs`、`activeBrowsers`、`maxBrowsers`、`capacitySlots`、`maxCapacitySlots`、`activeSlots`、`availableSlots`、`waitingOperations`、`queueLimit`——冷启动 `activeBrowsers: 0` 时以 `capacitySlots: 0` 明确区分当前已运行容量与配置理论上限 `maxCapacitySlots`，且绝不输出 `token`、`stateKey` 或代理密码原文）。`daemon ensure [serverFlags...] [--restart-on-mismatch]` 在无守护进程时自动启动，生效配置完全一致时零中断复用（`action: "reused"`），不一致时默认返回精确字段级 `diff` 并以退出码 `1` 失败，显式传 `--restart-on-mismatch` 时先优雅停旧再启新。
- **超时上限**：工具执行预算受守护进程 `--operation-timeout`（默认 30,000 毫秒）约束；本地 RPC 客户端在此基础上多等 15 秒接收回执（最短 60 秒，最长不超过 Node.js 定时器上限），不改变工具自身超时语义。
- **只读筛选**可用 `browser_snapshot` 的 `excludeReadonly: true` 或 `snap --exclude-readonly`。未禁用的组合框、带弹出或展开状态（含折叠）的控件，以及单独显示手型光标的只读输入框会保留 `readonly` 状态和引用。输入框继承手型光标时，快照最多向上检查 16 层，查找同样显示手型光标且只包含一个可见字段的可点击容器，遇到 `label`、表单或表格行等边界就停止。仅凭 `isClickable` 无法区分普通输入框和选择器。旧式选择器若缺少上述信号，可关闭筛选或用 `browser_find` 定位。
- **默认守护进程扩展**：未显式传 `--toolset`、`--extensions` 或 `--read-only` 时自动启用 `downloads,evaluate,fetch,network,console,admin`。仅传 `--script-dir` **不会**自动启用 `run_script`，需显式传 `--script-dir ./scripts --extensions run_script`。
- **严格启动与探活**：带显式参数调用 `stealthcdp daemon start` 会先预检所有服务端配置，并拒绝静默复用已运行的守护进程（幂等启动请用 `daemon ensure`，或先 `daemon stop` / 通过 `STEALTHCDP_CLI_STATE` 隔离）。探活采用零租约鉴权 `ping` 握手，即使连接满载也绝不回退至占用租约的握手。
- **解析、帮助与大小限制**：`--help` / `<cmd> --help` 输出至 `stdout`（退出码 `0`，不拉起守护进程），错误输出至 `stderr`。支持 `--`、`--key=value` 与统一布尔取反（`--<flag>`、`--no-<flag>`、`--<flag>=true|false`；拒绝空格分隔的 `--flag false` 以消除位置参数歧义），支持 `SIGINT` 取消与本地 `shot <file>` 原子写入。原始 JSON 输入上限 **1 MiB**（至多移除一个 BOM + 严格 RFC 8259 空白），`eval`/`run` 连接前按 **32,768 个 UTF-16 码元**预检 `arg`，客户端发送前校验 **256 KiB** 默认 Socket UTF-8 帧长而不破坏健康连接。

### Agent 实例隔离与 PowerShell 安全传参

Windows PowerShell 5.1 中内联 `--arg '{"pid":"123"}'` 会被外壳剥离双引号。实战 Agent 与多项目隔离推荐组合使用 `STEALTHCDP_DAEMON_MODE=existing`（未设置/空值默认为 `auto`，非法值直接抛 `TypeError`）与独立 `STEALTHCDP_CLI_STATE`，显式启动守护进程，并通过 `--arg-kv`、`--arg-text`、UTF-8 `--arg-file` 或 `--arg-stdin` 传入参数。`existing` 模式仅禁止业务命令隐式拉起默认守护进程（未运行时快速失败，不创建锁或状态文件），不影响 `daemon start|stop|status`、`--socket-path`、`--help` 与 `--version`：

```powershell
# 独立 Agent 守护进程 + 禁止隐式拉起 + PowerShell 安全传参
# （假设 .\scripts\extract.js 已存在，例如 `return { title: document.title, arg };`）
$env:STEALTHCDP_DAEMON_MODE = 'existing'
$env:STEALTHCDP_CLI_STATE = Join-Path $env:LOCALAPPDATA 'stealthcdp\my-agent\daemon.json'

stealthcdp daemon start `
  --user-data-dir (Join-Path $env:LOCALAPPDATA 'stealthcdp\my-agent\profile') `
  --script-dir '.\scripts' `
  --extensions run_script

# 打开带会话标签的页面，并用免 JSON 参数直达 SPA 就绪态
stealthcdp open https://example.com --tag batch1 --wait-text "Dashboard" --timeout 15000

# 通过 --arg-kv（纯字符串、不做隐式类型推断）与 --arg-text（本地 UTF-8 文件）安全传参
stealthcdp run extract.js --arg-kv id=000123 --arg-text expected=.\draft.txt --snapshot true

# 需要嵌套 JSON 结构时仍可配合 UTF-8 --arg-file / --arg-stdin 作为底表合并
[System.IO.File]::WriteAllText("$PWD\args.json", '{"pid":"123"}', [System.Text.UTF8Encoding]::new($false))
stealthcdp run extract.js --arg-file .\args.json

# 按标签安全清理批次内未受保护的临时页
stealthcdp close --tag batch1 --json
```

## 编程接入与多租户传输（`stdio`、`http`、`socket`）

可通过 `stealthcdp/mcp`、`stealthcdp/mcp/http` 与 `stealthcdp/mcp/socket` 在宿主应用中嵌入或托管多租户服务：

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

const manager = new BrowserSessionManager({
  maxBrowsers: 2,
  contextsPerBrowser: 4,
  maxConcurrentTabs: 4,
});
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

用于自定义宿主嵌入与工具链集成的其他子路径导出：

- **`stealthcdp/mcp`**：`BrowserMcpSession`（单租约浏览器与短引用运行时）、`LeaseError`（租约配额/查找异常）、`BROWSER_RESOURCE_URIS`、`MCP_PROTOCOL_VERSION`、`MCP_COMPATIBLE_VERSIONS` 与 `toolError()`（结构化 MCP 错误序列化辅助函数）。
- **`stealthcdp/mcp/http`**：`createBrowserMcpHttpService()`，用于将 `/mcp`、`/health` 与 `/admin/shutdown` 挂载到宿主现有的 Node.js `http.Server` 而不额外监听端口。
- **`stealthcdp/mcp/socket`**：`DEFAULT_SOCKET_MAX_MESSAGE_BYTES`（默认 256 KiB NDJSON 帧长上限）与 `socketJsonRpcFrameBytes()`（UTF-8 线缆字节计数）。

## 安全边界与 `beforeAction` 策略钩子

- **只读隔离（`--read-only` / `readOnly: true`）**：自动收敛为 `toolset: 'inspect'`，跳过 `Browser.setDownloadBehavior`，配置 `--endpoint` / `connect` 时在首次观察调用惰性连接外部浏览器而不新建或导航标签页（观察既有标签页需传 `--expose-existing-tabs` / `exposeExistingTabs: true`）。
- **目录沙箱隔离**：
  - `uploadDir`：门控文件上传与 `browser_act` 的 `textFile`（`fill`/`type`，`type` 必须指定 `ref`；严格 UTF-8 上限 400,000 字节 / 100,000 个 UTF-16 码元；解码至多移除一个开头 BOM 并原样保留尾部换行与空白）。目标节点在每标签页最多 32 个文档的有界 LRU 中加注脱敏标记，避免输入回执、后续值校验与报错回显正文（显式观察工具 `browser_snapshot`、`browser_read` 仍如实读取已渲染 DOM，且不追踪页面脚本复制到新节点的正文）。
  - `downloadDir`：门控 `browser_downloads`、截图 `saveAs`/`returnImage: false` 与脚本 `saveAs`。CLI 启动的可写浏览器默认使用 `~/Downloads/stealthcdp`（可用 `--download-dir` 修改或 `--no-download-dir` 关闭）。
  - `scriptDir`：白名单 `.js`/`.mjs` 目录，强制 `realpath` 包含、常规文件校验，且禁止与 `downloadDir`/`stateDir` 重叠。
  - `stateDir` 与 32 字节 `stateKey`：用于加密存储状态 `save`/`restore`。可写会话中 `storage_clear_site_data` 无需 `stateDir`，但要求显式指定 `domains`/`origins` 或 `allKnown: true`。
- **手动与原生 Chrome 下载**：Chrome 下载目录按 `BrowserContext` 生效（含 `--endpoint` 共享上下文）。未附着标签页或瞬态弹窗触发的下载在活跃上下文仅有一个下载目录时恢复清洗后文件名，但不计入 MCP 下载回执。启用 `Browser.setDownloadBehavior` 会接管原生下载气泡；若需在有头独立配置保留 Chrome 原生下载提示，请传 `--no-download-dir` 并用 `updateProfileSettings()` 写入配置目录 `Preferences`。
- **HTTP 生命周期与 2025 时代会话配额**：配置 `onShutdown`（CLI `--http` 自动启用）的环回 HTTP 服务暴露 Bearer 鉴权 `POST /admin/shutdown`（`202`），多租户宿主若不信任全部令牌停机则勿配置。`/mcp` 有状态会话默认每租约 `16` 个（`--max-sessions-per-lease`），`--session-idle-ms` 默认跟随 `limits.leaseIdleMs`（默认 `1_800_000` ms 即 30 分钟，启动日志打印生效值）并在访问时惰性过期。遇到 `404` 时，若仅会话过期则保留原 `Browser-Lease-Id` 重新初始化；若租约本身已过期则需改用新租约初始化。
- **`beforeAction` 审计钩子**：宿主可拦截每次 `BrowserActionContext`（`open`、`goto`、`reload`、`click`、`fill`、含 `scriptSha256` 的 `evaluate`、`storage_state` 等），抛出 `ActionBlockedError` 在任何浏览器操作或自恢复发生前直接拒绝。
