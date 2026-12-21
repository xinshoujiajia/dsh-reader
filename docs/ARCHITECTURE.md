# 架构说明

## 一眼看懂

```text
┌──────────────────────────── DeepSeek Harness Desktop / Web ────────────────────────────┐
│                                                                                        │
│  Client 插件（src/client → dist/client.js，React）                                      │
│  ┌──────────────┐   ┌─────────────────────────────┐   ┌──────────────────────────────┐ │
│  │ 目录          │   │ 阅读区（分页/划词/浮窗）       │   │ AI 共读侧边栏                 │ │
│  │              │   │                             │   │ 会话选择 / 模式 / 引用 / 消息   │ │
│  └──────────────┘   └─────────────────────────────┘   └──────────────────────────────┘ │
│            │                       │  fetch('/api/reader.rpc')                         │
│            └───────────────────────┴───────────────────────────┐                        │
│                                                                ▼                        │
│  Host 插件（src/host → dist/index.js）                        已认证 connection.fetch 路由 │
│  ┌──────────────────────────── ReaderService ────────────────────────────────────────┐ │
│  │ 书库/进度/模式/引用/高亮 · 持久化（~/.dsh/reader） · 串行变更队列                     │ │
│  └──────────────┬──────────────────────────────┬──────────────────────────┬──────────┘ │
│                 │ sessionController            │ ctx.tools                │ systemPrompt │
│                 ▼                              ▼                          ▼              │
│  ┌──────────────────────────┐    ┌──────────────────────────┐   ┌─────────────────────┐ │
│  │ 真实 DSH 会话日志与 Agent   │◄───│ reader_* 工具（10 个）      │   │ 动态阅读上下文 section │ │
│  │ prompt / cancel / events   │    │ 读取进度、目录、章节、搜索…  │   │ 书名/页/章/进度/引用   │ │
│  └──────────────────────────┘    └──────────────────────────┘   └─────────────────────┘ │
│                 │                                                                      │
│                 ▼                                                                      │
│  纯 TypeScript 核心（src/core）                                                         │
│  EPUB/NCX/Nav 与 Markdown 解析 → 章节/块 → 分页/目录 → 位置范围解析/检索                 │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

核心原则是 **一个操作，一个实现，两种调用者**：侧边栏和 Agent 工具调用同一组 `ReaderService` 方法。UI 通过 `/api/reader.rpc` 调，Agent 通过 `reader_*` 工具调；两者对阅读位置、引用、模式产生完全一致的效果。唯一用户专属的动作（例如绑定会话）不在 Agent 工具中提供。

## 为什么是 DSH 插件而不是独立 Electron 壳

- 阅读器要“能在 DSH 支持的所有平台上运行”。DSH 的客户端本身就是跨平台 Web/Electron 界面；把阅读器做成 DSH 的 `main` 面板 + `sidebar.panellist` 入口，天然获得 Windows/macOS/Linux/Web 的宿主窗口、主题、字体和会话数据，无需再打包一个带第二套模型配置的独立应用。
- 侧边栏的 AI 对话必须是 DSH 会话。Host 与 Client 同进程/同源通信，可以调用 DSH 的 `sessionController` 和 `tools`，而独立应用只能反向连接某个本地服务，复杂度与权限风险都更高。
- 这是 0.1.0 的取舍：项目现在不是一个可脱离 DSH 单独运行的 `.exe`。若未来需要独立壳，可复用 `src/core` 与协议层，另写 Host adapter；当前不把未实现的能力写成已有功能。

## 三层

### 1. 阅读核心 `src/core`（纯 TypeScript）

- 输入：Markdown 字符串或 EPUB 二进制。
- 输出：规范化 `Book`：章节（规范化纯文本 + 块）、目录、页。
- `Chapter.text` 是块文本用 `\n\n` 连接后的纯文本。所有位置范围都针对这个字符串，避免“屏幕坐标/复制文本/DOM 路径”在重排或字体变化后失效。
- EPUB：`jszip` 解包 → `container.xml` → OPF manifest/spine → XHTML 转块；目录从 EPUB 3 `nav`（`epub:type="toc"`）或 EPUB 2 NCX 解析，解析相对路径、URI 编码、fragment 锚点与嵌套层级。
- Markdown：`markdown-it` token → 块；H1/H2 开新章，H1–H3 组成目录。
- 分页：核心默认约 1100 字符预算；Host 导入时显式使用约 840 字符/页，以让常见 1080p DSH 窗口中的一页尽量完整显示。优先在段落边界切页，长段落在标点/换行附近切；每页记录 `PageSegment[]`，`Page.text === chapter.text.slice(startOffset,endOffset)` 是不变量。
- 位置：`resolveRange` 返回引用原文、前文、后文、所在页与章节；`resolveLocation` 把页码 / TOC ID / 章节+字符偏移统一解析成页码。
- 不依赖 DOM、Electron、DSH 或网络，可单独复用于未来的 CLI/移动端/其它编辑器插件。

### 2. Host 插件 `src/host`

入口 `src/host/index.ts` 导出 `inject` 与 `apply(ctx, config)`。主要模块：

- `service.ts`：`ReaderService`。持有书库摘要与当前阅读状态，串行化所有变更，负责持久化和业务规则（同步触发矩阵、引用生命周期、发送消息）。
- `session-bridge.ts`：对 DSH 服务的薄适配：`list`、`create`、`validate`、`readChat`、`prompt`、`cancel`、`running`。真实 DSH API 的确切形状集中在这里，便于升级 DSH 时修改与测试替身。
- `prompt.ts`：构造写入会话的用户消息与系统阅读上下文；把用户文本/同步页/位置引用变为明确、有界的上下文。
- `routes.ts`：注册 `connection.fetch` 的 `POST /api/reader.rpc`，解析 `RpcRequest`，分发到 `ReaderService`，返回 `RpcResponse`。
- `tools.ts`：10 个 `reader_*` 工具的 JSON Schema、参数校验、有界输出和文本渲染，全部委托给同一个 `ReaderService`。
- `index.ts`：把以上模块接入 `ctx.connection.fetch`、`ctx.tools`、`ctx.systemPrompt`，管理清理。

#### 真实 DSH 会话接入（DSH 0.3.0-rc.2）

- **绑定**：`sessionId` 只是 `snapshot.sessionId`；`bindSession` 会验证会话存在。空绑定只影响阅读器。
- **列表**：`ctx.sessionController.list({}, signal)`；标题取 `item.projections?.values?.title`，没有时使用 cwd 名/短 ID/占位标题。
- **新建**：`ctx.sessionController.create({cwd})`，cwd 位于阅读器数据目录的 `workspace/`，创建后绑定。新建本身不会触发模型回合。
- **发送**：`ctx.sessionController.prompt({requestId, sessionId, mode:'queue', content:[{type:'text',text}]}, signal)`。它是真实会话 Agent 的收件箱入口；模型是否运行、用哪个模型、工具如何执行都由该 DSH 会话决定。
- **聊天展示**：Host 用 `ctx.sessionController.events({address:{kind:'session',sessionId}, ...})` 冷安全地读该会话日志，映射 `user/message`、`assistant/message`、`tool/call`、`tool/result` 为 `ChatMessage`；`state({sessionId})` 提供 `running`。Client 轮询 RPC 获取新消息。
- **取消**：`sessionController.cancel({sessionId})`。
- 不写会话 JSONL、不伪造事件、不直接调模型 API。

#### 同步触发矩阵

| 模式 | 操作 / 原因 | 页码变化 | 向绑定会话发送 |
| --- | --- | --- | --- |
| 静默 | 任意 | 是 | 否 |
| 同步 | 下一页 `reason=next`，且 `new = old + 1`，已绑定 | 是 | **是**，同步提示 `[DSH Reader Sync]` |
| 同步 | 上一页 `reason=prev` | 是 | 否 |
| 同步 | 指定页码 / 目录 / 进度条 / 打开书 / Agent 跳转 `reason=jump` | 是 | 否 |
| 同步 | Agent `reader_turn_page` | 是 | 否（同步仅指用户正常翻下一页） |
| 同步 | 未绑定会话或已在末页 | 否或仅跳转 | 否 |

同步发送失败不回滚页码；`snapshot.lastSync` 记录 `{pageIndex, at, status:'failed', message}`，成功记录 `status:'sent'`。用户主动发消息时若尚未绑定，服务会自动新建并绑定真实 DSH 会话。

#### 位置引用的生命周期

1. 前端选中文本，计算 `{chapterIndex, start, end}`。
2. RPC `addReference` → 服务端 `core.resolveRange` 校验范围、重新取原文与前后文，保存为 `kind:'quote'` 的 `ReadingReference` 并进入 `pendingReferences`。请求里不带 quote 文本。
3. 侧边栏展示引用卡片；发送消息时带入当前 `referenceIds`。服务端再次核对它们属于当前待发送引用，把每个引用及其前文/后文写入会话用户消息，然后从待发送列表移除。
4. 发送失败时引用保留。高亮走相似的 `addHighlight/removeHighlight`，但独立存在 `highlights` 中，不随消息消费。

### 3. Client 插件 `src/client`

- 入口 `src/client/index.tsx` 默认导出 `{inject, apply(ctx)}`；`scripts/build.mjs` 用 esbuild 打包成 IIFE，并包进 DSH 的模块加载器调用：
  `window.__ModuleLoader__.load({id:'@dsh-reader/plugin', factory(require){ ... }})`。
- `react` 是唯一外部运行时依赖，由 DSH 页面通过 factory 的 `require('react')` 注入；不导入任何 `@deepseek-ai/*` 运行时模块，避免随 DSH 内部版本变化而失效。
- 注册：
  - `main` keyed slot，`key: 'reader'` → `ReaderApp`；
  - `sidebar.panellist` list slot，`id: 'reader'` → 书本+火花图标；
  - 自己的 `reader` locale 命名空间（中/英）。
- 布局用 CSS Grid 三栏；窄窗口自动把目录/侧栏收为抽屉。颜色只来自 DSH 主题 token（如 `--dsw-alias-bg-base`、`--dsw-alias-bg-layer-1`、`--dsw-alias-brand-primary` 等）及 `color-mix` 派生；明暗主题随 DSH 切换。
- 所有 DOM 选区映射、高亮切分、消息显示解析都有纯函数并有单测；窗口事件、定时器、AbortController 在卸载/切换时清理。样式内联在组件根节点，卸载即移除。

## RPC 协议

- 单一已认证端点：`POST /api/reader.rpc`（DSH `connection.fetch` 共享通道；不暴露额外端口）。
- 请求：`{ "op": "<RpcOp>", ...参数 }`，符合 `src/shared/contracts.ts` 的 `RpcRequest`。
- 响应：`{ "ok": true, "value": ... }` 或 `{ "ok": false, "error": { "code": "...", "message": "..." } }`。
- 变更操作会递增 `snapshot.revision` 并立即原子持久化；Client 约每秒通过 `getState({withChat:true})` 同步，因此 Agent 工具改变页码/会话内容也会反映到界面。
- 导入以 base64 放进 JSON；DSH 默认缓冲路由上限为 300 MiB，阅读器自身限制原始文件 64 MiB。`READER_LIMITS` 统一管理消息、阅读与上下文输出上限。

## 持久化

默认根目录：`process.env.DSH_READER_DATA_DIR`，否则 `path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'reader')`。

```text
reader/
  state.json                 阅读进度、模式、绑定会话、引用、高亮、最后同步、书库摘要
  books/<bookId>.json        规范化 Book（章节/目录/页）
  books/<bookId>.source.<ext> 原始导入文件副本
  workspace/                 新建 DSH 会话使用的 cwd
```

- 写入采用临时文件 + rename 原子替换；服务内部 Promise 队列串行化变更；损坏的状态文件会备份/降级而不是让插件崩溃。
- `snapshot.highlights` 只返回当前打开书的高亮，`openBook` 切换书籍时清除上一本书的 `lastSync`，避免旧同步状态在新书页码上造成误解；历史高亮仍保留在磁盘，切回即恢复。
- 数据不进入仓库、不打进发布包、不上传第三方。

## 已知架构边界

- **单阅读器状态**：当前只维护一个活动阅读位置/模式/绑定会话，适合单用户桌面；同一 DSH 打开多个 Reader 窗口时会共享这一状态。未来多用户/多窗口需要把 Reader 状态按窗口或工作区隔离。
- **Host 轮询 Client/Agent 状态**：Client 通过轮询 RPC 获取会话日志更新。对话量很大时每次读取最近有限消息；实时 streaming 帧暂未接入。
- **图片/复杂版式**：核心只输出文本块与目录，阅读区不渲染 EPUB 内嵌图片；扩展 `ChapterBlock` 增加 image 类型并保持位置模型，是后续自然的演进方向。
- **跨平台**：Host 仅依赖 Node 标准 API 与 DSH `ctx`（无 Windows 专有路径/命令），Client 为标准 React + CSS；平台差异交给 DSH。当前验证范围仅 Windows。
