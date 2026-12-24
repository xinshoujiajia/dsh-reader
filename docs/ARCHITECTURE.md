# 架构说明

## 一眼看懂

```text
┌──────────────────────────── DeepSeek Harness Desktop / Web ────────────────────────────┐
│                                                                                        │
│  Client 插件（src/client → dist/client.js，React）                                      │
│  ┌──────────────┐   ┌─────────────────────────────┐   ┌──────────────────────────────┐ │
│  │ 目录          │   │ 阅读区                        │   │ AI 共读侧边栏                 │ │
│  │ EPUB/MD TOC   │   │ EPUB/MD 分页富文本            │   │ 会话选择 / 模式 / 引用 / 消息   │ │
│  │ PDF outline   │   │ PDF 单页 canvas（PDF.js）      │   │ PDF 页面图片随消息发送          │ │
│  └──────────────┘   └─────────────────────────────┘   └──────────────────────────────┘ │
│            │   fetch: reader.rpc · reader.asset · reader.pdf · reader.pdfjs ·          │
│            │          reader.import-pdf（流式 POST）                                   │
│            └───────────────────────────┬────────────────────────────────────────────────┘
│                                        ▼                                               │
│  Host 插件（src/host → dist/index.js）                    已认证 connection.fetch 路由  │
│  ┌──────────────────────────── ReaderService ────────────────────────────────────────┐ │
│  │ 书库/进度/模式/引用/高亮/资产 · PDF 元数据/源文件 · 持久化（~/.dsh/reader） · 串行变更队列│ │
│  └──────────┬──────────────────────────────┬──────────────────────────┬───────────────┘ │
│             │ sessionController            │ ctx.tools                │ pdfjs-dist     │
│             ▼                              ▼                          ▼ (Node legacy)  │
│  ┌──────────────────────────┐   ┌───────────────────────────┐   ┌────────────────────┐ │
│  │ 真实 DSH 会话日志与 Agent   │◄──│ reader_* 工具（10 个）      │   │ PDF 元数据/大纲解析  │ │
│  │ prompt(文本+可选图片)      │   │ 按需查询；不注入系统提示     │   │ （临时源文件 Range） │ │
│  └──────────────────────────┘   └───────────────────────────┘   └────────────────────┘ │
│                 │                                                                      │
│                 ▼                                                                      │
│  纯 TypeScript 核心（src/core）                                                         │
│  EPUB/NCX/Nav 与 Markdown 解析（富文本）→ 章节/块 → 分页/目录 → 位置范围解析/检索         │
│  （固定版式 PDF 不经过 core；只共享 contracts 中的 Book/PdfMetadata 形状）                │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

核心原则是 **一个操作，一个实现，两种调用者**：侧边栏和 Agent 工具调用同一组 `ReaderService` 方法。UI 通过 `/api/reader.rpc` 调，Agent 通过 `reader_*` 工具调；两者对阅读位置、引用、模式产生完全一致的效果。唯一用户专属的动作（例如绑定会话）不在 Agent 工具中提供。

EPUB/Markdown 与 PDF 走两条明确的路径：EPUB/Markdown 在 `src/core` 解析为章节/文本页，AI 上下文是文本投影；PDF 是固定版式，没有文本层，`src/core` 不解析 PDF，Host 用 `pdfjs-dist` 的 Node legacy 构建只提取页数/标题/作者/大纲，客户端用 PDF.js 把页面渲染到 canvas，并按消息离屏渲染页面图片。两条路径共享同一套书库、阅读位置、模式、绑定会话与同步触发规则。

## 为什么是 DSH 插件而不是独立 Electron 壳

- 阅读器要“能在 DSH 支持的所有平台上运行”。DSH 的客户端本身就是跨平台 Web/Electron 界面；把阅读器做成 DSH 的 `main` 面板 + `sidebar.panellist` 入口，天然获得 Windows/macOS/Linux/Web 的宿主窗口、主题、字体和会话数据，无需再打包一个带第二套模型配置的独立应用。
- 侧边栏的 AI 对话必须是 DSH 会话。Host 与 Client 同进程/同源通信，可以调用 DSH 的 `sessionController` 和 `tools`，而独立应用只能反向连接某个本地服务，复杂度与权限风险都更高。
- 这是 0.1.0 的取舍：项目现在不是一个可脱离 DSH 单独运行的 `.exe`。若未来需要独立壳，可复用 `src/core` 与协议层，另写 Host adapter；当前不把未实现的能力写成已有功能。

## 三层

### 1. 阅读核心 `src/core`（纯 TypeScript）

- 输入：Markdown 字符串或 EPUB 二进制；**不处理 PDF**（PDF 为固定版式，由 Host 的 `pdf-meta.ts` 与 Client 的 PDF.js 处理）。
- 输出：规范化 `Book`：章节（规范化纯文本 + 富文本块）、目录、页；导入函数另返回需要单独落盘的图片资产 `assets: ExtractedAsset[]`。`Book.assets` 只保存资产元数据（MIME、字节数、宽高、可选 sha256），二进制字节由 Host store 写盘。PDF 书使用同一个 `Book` 形状，但 `format: 'pdf'`、`chapters/pages/toc: []`、`totalChars: 0`，页数与大纲放在 `Book.pdf`（`PdfMetadata`）。
- `Chapter.text` 是块文本用 `\n\n` 连接后的纯文本。所有位置范围都针对这个字符串，避免“屏幕坐标/复制文本/DOM 路径”在重排或字体变化后失效；文本块的 `ChapterBlock.inline` 是富文本 runs，约定 `inline` 各项的 `text` 拼接严格等于 `block.text`。旧书没有 `inline` 时客户端按纯文本回退。
- 富文本辅助模块：
  - `assets.ts`：图片 MIME 白名单（PNG / JPEG / GIF / WebP / SVG）、data URI 解码与大小上限、从常见图片文件头读取固有宽高、资产 ID 规则（`ASSET_ID_PATTERN`）及仅元数据的 `BookAsset` 投影。
  - `math.ts`：Markdown 公式保护（代码围栏、行内代码、缩进代码与 `\$` 不解析）与 EPUB MathML 树白名单清洗（剥离 `annotation`/`annotation-xml`，只保留受支持的 MathML 标签、属性和文本，限制字符串长度）。
  - `rich.ts`：把跨越文本 runs、行内公式和行内图片的空白折叠为规范形式，合并 marks/href 相同的相邻文本，并产出 `{text, inline}`，保证拼接不变量。
- EPUB：`jszip` 解包 → `container.xml` → OPF manifest/spine → XHTML 转块；目录从 EPUB 3 `nav`（`epub:type="toc"`）或 EPUB 2 NCX 解析，解析相对路径、URI 编码、fragment 锚点与嵌套层级。正文中实际引用的 `<img>`、SVG `<image>`、`<picture>` 内的 `<img>` 以及 `data:image/...` 会解析为资产引用并回填固有宽高；单张超过 16 MB 或整书累计超过 64 MB 的图片跳过并保留 alt/题注文本。只读取正文实际引用的归档图片，不执行或抓取 CSS 背景图、`srcset` 候选与外部 URL；内联 SVG 只提取被引用的 `<image>`，不渲染矢量内容。`<math>` 经白名单清洗为 `MathTreeNode`，`alttext` / TeX `annotation` / 可读文本作为 `MathSpec.source` 文本投影；表格、嵌套列表与行内 marks 也在 XHTML 解析阶段产出。
- Markdown：`markdown-it` token → 块；H1/H2 开新章，H1–H3 组成目录。解析前先用 `protectMarkdownMath` 保护行内 `$...$` 与独立 `$$...$$`，再恢复为 `format:'tex'` 的 `MathSpec`；图片只接受 `data:image/...` 并抽出资产，外链、相对路径与无效 data URI 降级为带链接样式的文本；支持 GFM 表格（`rows` / `headerRows`，文本投影以空格连接单元格）、有序/无序/嵌套列表（marker / depth）与行内 marks（strong、emphasis、code、del、link）。
- 分页：核心默认约 1100 字符预算；Host 导入时显式使用约 840 字符/页，以让常见 1080p DSH 窗口中的一页尽量完整显示。优先在段落边界切页，长段落在标点/换行附近切；每页记录 `PageSegment[]`，`Page.text === chapter.text.slice(startOffset,endOffset)` 是不变量。块级图片、公式、表格作为**原子块**不跨页拆分，`richLayoutCost` 依据图片宽高比、公式源码长度、表格行数给出 `visualCost` 并参与页预算；这只影响装入哪一页，不改变字符偏移或文本不变量。
- 位置：`resolveRange` 返回引用原文、前文、后文、所在页与章节；`resolveLocation` 把页码 / TOC ID / 章节+字符偏移统一解析成页码。
- 不依赖 DOM、Electron、DSH 或网络，可单独复用于未来的 CLI/移动端/其它编辑器插件。

### 2. Host 插件 `src/host`

入口 `src/host/index.ts` 导出 `inject` 与 `apply(ctx, config)`。`inject` 仅含 `connection`/`sessionController`/`tools`（不依赖 `systemPrompt`）。主要模块：

- `service.ts`：`ReaderService`。持有书库摘要与当前阅读状态，串行化所有变更，负责持久化和业务规则（同步触发矩阵、引用生命周期、发送消息、资产落盘/读取/清理）。`importBook` 依次写入 Book 元数据、资产字节、源文件副本与状态；任一步失败会清理未提交的文件。`getAsset` 只接受 `book.assets` 中登记的 id，并通过 store 的资产目录读取字节。PDF 新增：
  - `importPdf`：流式接收请求体 → store `writePdfTempStream`（带上限仅来自磁盘/流的错误，不设产品大小上限）→ `extractPdfMetadata` → 小体积 Book JSON + `books/<bookId>.source.pdf` → 状态提交；失败/取消/加密/非法文件清理临时文件且不改状态；只有书库为空/无活动书时，新导入 PDF 才成为活动书（不会抢占已有阅读位置）。
  - `getPdfMeta`、`getPdfSourceInfo`、`getPdfRange`：仅对已登记且 `format: 'pdf'` 的书提供元数据或源文件读取；查询 id 经 `isValidBookId` / store 校验，文件范围由 store 按 `books/<bookId>.source.pdf` 打开。
  - `page`：PDF 分支校验页范围（越界 `page-invalid`），先持久化新页码；同步仅在 `mode=sync && reason=next && pageIndex=old+1 && sessionId!=null` 时触发；PDF 只发送 `buildPdfSyncPrompt` + 校验后的 `pageImage`，缺图抛 `pdf-image-required`、渲染/发送失败写入 `lastSync.status='failed'` 且**不回滚页码**，绝不发送纯文本；EPUB/Markdown 分支忽略 `pageImage`。
  - `sendMessage`：PDF 分支要求 `pageImage`（缺图 `pdf-image-required`、校验失败 `invalid-image`），忽略待发送引用，构造 `buildPdfChatPrompt`（书名/页码 + “附带页面图片、不发送正文文本”的说明，绝不带页面文本），经 `bridge.sendPrompt(sessionId, prompt, pageImage)` 发送；发送失败不消费引用，`image-unsupported`/`attachment-invalid` 以原错误码透出，其余映射为 `send-failed`。
  - Agent 操作：`agentState` 对 PDF 省略 `currentPage`；`getToc` 把 `book.pdf.outline` 映射为 `TocEntry`（`id: pdf-toc-N`、`chapterIndex: -1`、`offset: 0`、`pageIndex` 可 `-1`）；`readChapter`/`readPage`/`getContext`/`search` 对 PDF 抛 `pdf-no-text`；`goto` 对 PDF 只支持 `pageIndex` 与 `tocId`（不可定位的大纲项目报 `location-invalid`，`chapterIndex`/`offset` 报 `pdf-no-text`）；`turnPage` 支持 PDF 且**绝不触发同步**；`listAnnotations` 对活动/指定 PDF 返回空列表（不把其他书的文本标注错当 PDF 注解）。
- `store.ts`：原子写入 Book JSON、状态与源文件，校验 bookId/assetId 为单个安全文件名片段，维护 `books/<bookId>.assets/<assetId>`；`deleteBook` 一并删除资产目录与 `books/<bookId>.source.pdf`，读取失败/损坏状态降级但不崩溃。PDF 相关：`writePdfTempStream`（`books/.import-<pid>-<ts>-<rand>.pdf.tmp`，带写背压，失败/取消删临时文件）、`commitPdfSource`（temp → `source.pdf` 原子 rename，仅接受自己创建的临时路径）、`discardTempSource`、`statPdfSource`、`createPdfReadStream(start,end)`（`fs.open` 后 `createReadStream({start,end,autoClose:true})` 转 Web `ReadableStream`，打开失败在返回前即抛出；只读、不缓冲整文件）。
- `pdf-meta.ts`：通过 `pdfjs-dist/legacy/build/pdf.mjs` 解析 PDF 元数据。使用 `PDFDataRangeTransport` 从已落盘的临时文件按需读取字节（不是把整个上传作为内存数组传入）；只调用 `getMetadata`/`getOutline`/`getPermissions`/`getPageIndex` 等元数据 API，**不渲染页面、不加载 XFA/表单、不启用脚本、不提供密码**；`task.onPassword` 直接拒绝。需要密码的文件抛 `PasswordException` → `pdf-encrypted`；仅所有者密码的 PDF 能打开但 `getPermissions()` 非 `null` → 同样 `pdf-encrypted`。其它解析错误 → `pdf-invalid`。大纲限制 `PDF_LIMITS`（2000 项、10 层、标题 300 字符、书名 500、作者 300；超出时置 `outlineTruncated`），不可解析目标保留 `pageIndex: -1`，损坏的大纲不阻止阅读。`finally` 中销毁 loading task、`abort` transport、等待 pending range 读取并关闭文件句柄。注意：上传是流式的，但 PDF.js 解析非线化的 PDF 时**自己**可能请求整个文件范围来重建 xref 表；这部分内存归 PDF.js，并在 destroy 后释放。
- `pdf-range.ts`：单个 `Range: bytes=...` 的纯解析器（`start-end`、`start-`、后缀 `-n`；end 含端点并夹到 `size-1`；无 Range 返回整文件 `partial:false`）。多范围、非 bytes、带内部空白、畸形或不可满足（`start>=size`、`end<start`）返回 `{ok:false}`，路由据此回 416 `Content-Range: bytes */<size>`。
- `pdf-image.ts`：`validatePdfPageImage` 校验/规范化 `sendMessage.pageImage` 与 `page.pageImage`：仅 `image/jpeg`/`image/png`；`data` 必须是（去除空白后）合法 base64，按长度估算解码字节 ≤ `READER_LIMITS.maxPageImageBytes`（16 MiB）；可选 `name` 去首尾空白后非空、≤120 字符、不得为路径或含路径分隔符/控制字符；可选 `width`/`height` 为 1–100000 的整数；结构错误抛 `invalid-image`。
- `pdfjs-assets.ts`：`GET/HEAD /api/reader.pdfjs?path=` 的处理。**DSH 的 `connection.fetch` 是 exact pathname 路由**，因此同一路径靠 `?path=` 选资源，不能用路径前缀或子路径。白名单只有 `worker.mjs`、`cmaps/<单段>.bcmap`、`standard_fonts/<单段>.(pfb|ttf|otf|ttc)`、`wasm/<单段>.(wasm|js)`；单段名须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`，禁止 `/` 与点段；再用 `path.resolve` 做纵深防御。MIME：JS `text/javascript; charset=utf-8`、WASM `application/wasm`、TTF/OTF/TTC 对应字体类型、CMap/PFB 为 `application/octet-stream`。成功头为 `Cache-Control: private, no-cache`（URL 跨插件升级稳定，不能 immutable，否则旧 worker 会与新 bundle 不匹配）、`X-Content-Type-Options: nosniff`、`Content-Length`；`HEAD` 无 body。非 GET/HEAD → 405 `Allow: GET, HEAD`；非法/缺失 path 或文件不存在 → 404 `pdfjs-asset-not-found`；其它 I/O 错误 → 500 `pdfjs-asset-unavailable`；错误 `Cache-Control: no-store`。资源目录默认从 Host bundle 旁的 `pdfjs/`（即发布包 `dist/pdfjs/`）或源码树 `dist/pdfjs/` 查找，可用 `DSH_READER_PDFJS_DIR` 覆盖。
- `session-bridge.ts`：对 DSH 服务的薄适配：`list`、`create`、`validate`、`readChat`、`prompt`、`cancel`、`running`。真实 DSH API 的确切形状集中在这里，便于升级 DSH 时修改与测试替身。`sendPrompt(sessionId, text, image?)` 提交 `mode:'queue'`，`content` 为 `[{type:'text', text}]`，有图片时追加 `{type:'image', mediaType, data, name?}`（`data` 为不带 `data:` 前缀的原始 base64）。图片相关错误映射：当 DSH 拒绝原因含 `MODEL_DOES_NOT_SUPPORT_IMAGES` 或匹配英文“model does not support images”/中文“模型不支持图片”等模式 → 抛 `SessionPromptError('image-unsupported', IMAGE_UNSUPPORTED_MESSAGE)`，消息为“当前绑定会话的模型不支持图片输入，请先在 DSH 中切换到支持图片的模型。”；否则若含 `session/attachment-invalid`/`attachment-invalid` → `SessionPromptError('attachment-invalid', …)` 保留原始详情；其它错误原样保留 `describeError`。这些识别在结构化错误码/原因/消息上做，不依赖单一文案。
- `prompt.ts`：构造写入会话的用户消息（当前页、同步页与位置引用）；把阅读上下文变为明确、有界的消息内容，不构造系统提示。PDF 新增 `buildPdfChatPrompt`（用户问题第一行 + `【阅读上下文】` 块，只含 `PDF：《书名》· 第 N / M 页` 与“本消息附带当前页的页面图片……不发送页面正文文本”的说明）与 `buildPdfSyncPrompt`（保留 `DSH Reader 自动同步 · 第 N / M 页` 首行与 `[DSH Reader Sync] 第 N / M 页 · 书名：《…》 · PDF` 标记行，随后是附带图片说明与尾部自动来源说明）；两者都**不包含任何 PDF 正文文本**。
- `routes.ts`：在 `connection.fetch` 注册 5 条精确路由，`registerReaderRoutes` 统一返回幂等 disposer，任一注册失败会回滚已注册的路由：
  1. `POST /api/reader.rpc`（`requestBody:'buffered'`）：解析 `RpcRequest`、分发到 `ReaderService` 并返回 `RpcResponse`；`page`/`sendMessage` 的 `pageImage` 先经 `validatePdfPageImage`。请求体上限 `MAX_RPC_BODY_BYTES`（按 64 MiB 导入 base64 + 2 MiB 余量）用于旧的 EPUB/Markdown base64 导入。
  2. `GET/HEAD /api/reader.asset?bookId=&assetId=`：仅通过不透明 id 查 `ReaderService.getAsset` 返回白名单图片字节；查询值永不拼成文件路径；非法/未知/缺失/非图片一律 404；成功带 `X-Content-Type-Options: nosniff`、`Content-Security-Policy: sandbox; default-src 'none'`、`Cache-Control: private, max-age=31536000, immutable`，错误带 `no-store`。
  3. `GET/HEAD /api/reader.pdfjs?path=`：见 `pdfjs-assets.ts`。
  4. `POST /api/reader.import-pdf?filename=`（`requestBody:'streaming'`，**无聚合 body 上限**）：非 POST → 405；缺 `filename` → HTTP 200 JSON envelope `invalid-filename`；调用 `service.importPdf({filename, body: request.body, signal})`；应用层结果统一 HTTP 200 + `{ok, value|error}` envelope（`Cache-Control: no-store`、`nosniff`），只有传输层方法错误用非 200。
  5. `GET/HEAD /api/reader.pdf?bookId=`：校验 `bookId` 后查 `getPdfSourceInfo`，解析 `Range`；整文件 200 或单范围 206 都从磁盘流式返回（不整体读入内存），头为 `Content-Type: application/pdf`、`Content-Length`、`Accept-Ranges: bytes`、`Content-Range`（206 时）、`Cache-Control: private, no-cache`、`X-Content-Type-Options: nosniff`；`HEAD` 返回相同状态/头、无 body；畸形/不可满足 Range → 416 `Content-Range: bytes */<size>` + `Accept-Ranges: bytes`；未知/非 PDF/文件缺失 → 404；非 GET/HEAD → 405 `Allow: GET, HEAD`；其它存储错误 → 500（不暴露存储路径）。
- `tools.ts`：10 个 `reader_*` 工具的 JSON Schema、参数校验、有界输出和文本渲染，全部委托给同一个 `ReaderService`；返回的始终是 `Chapter.text`/`Page.text` 的纯文本投影，不返回二进制资产或资产 URL。工具描述明确写了 PDF 行为（`pdf-no-text`、`pdf-toc-N`、`chapterIndex: -1`、`pageIndex` 可 `-1`、`reader_goto` 仅 `pageIndex`/`tocId`、`reader_turn_page` 支持、`reader_list_annotations` 空）。工具**没有任何 PDF 文本抽取或页面图片接口**；PDF 的图片只由客户端随用户消息/同步消息发送。
- `index.ts`：把以上模块接入 `ctx.connection.fetch`（5 条路由）与 `ctx.tools`，管理清理；不依赖 `ctx.systemPrompt`。

#### 真实 DSH 会话接入（DSH 0.3.0-rc.2）

- **绑定**：`sessionId` 只是 `snapshot.sessionId`；`bindSession` 会验证会话存在。空绑定只影响阅读器。
- **列表**：`ctx.sessionController.list({}, signal)`；标题取 `item.projections?.values?.title`，没有时使用 cwd 名/短 ID/占位标题。
- **新建**：`ctx.sessionController.create({cwd})`，cwd 位于阅读器数据目录的 `workspace/`，创建后绑定。新建本身不会触发模型回合。
- **发送**：`ctx.sessionController.prompt({requestId, sessionId, mode:'queue', content:[{type:'text',text}]}, signal)`；有 PDF 页面图片时 `content` 追加 `{type:'image', mediaType, data, name?}`。它是真实会话 Agent 的收件箱入口；模型是否运行、用哪个模型、是否支持图片、工具如何执行都由该 DSH 会话决定。DSH 对不支持图片模型的拒绝被映射为带稳定错误码的失败（见 `session-bridge.ts`），手动发送与同步记录都能显示清晰原因。
- **聊天展示**：Host 用 `ctx.sessionController.events({address:{kind:'session',sessionId}, ...})` 冷安全地读该会话日志，映射 `user/message`、`assistant/message`、`tool/call`、`tool/result` 为 `ChatMessage`；`state({sessionId})` 提供 `running`。Client 轮询 RPC 获取新消息。会话日志里的图片块不会变成文本消息。
- **取消**：`sessionController.cancel({sessionId})`。
- **不注入系统提示**：Host 不注册 `systemPrompt` section；阅读上下文只随 `sessionController.prompt()` 发往绑定会话的消息发送，其他会话不会收到阅读状态。
- 不写会话 JSONL、不伪造事件、不直接调模型 API。

#### 同步触发矩阵

| 模式 | 操作 / 原因 | 页码变化 | 向绑定会话发送 |
| --- | --- | --- | --- |
| 静默 | 任意 | 是 | 否 |
| 同步 | EPUB/Markdown 下一页 `reason=next`，且 `new = old + 1`，已绑定 | 是 | **是**，文本同步提示 `[DSH Reader Sync]` |
| 同步 | PDF 下一页 `reason=next`，且 `new = old + 1`，已绑定，带有合法 `pageImage` | 是 | **是**，仅 `buildPdfSyncPrompt` + 目标页图片（图片为 `content` 第二项）；**不发送文本正文** |
| 同步 | PDF 需同步但缺图 / 图片校验失败 / bridge 拒绝（含模型不支持图片） | 是（不回滚） | 否；`snapshot.lastSync` 记录 `{pageIndex, at, status:'failed', message}`（截断到 500 字符），只有 `status:'sent'` 才表示发出 |
| 同步 | 上一页 `reason=prev` | 是 | 否 |
| 同步 | 指定页码 / 目录 / 进度条 / 打开书 / Agent 跳转 `reason=jump` | 是 | 否 |
| 同步 | Agent `reader_turn_page` | 是 | 否（同步仅指用户正常翻下一页；绝不为 Agent 翻页渲染/发送图片） |
| 同步 | 未绑定会话或已在末页 | 否或仅跳转 | 否 |

EPUB/Markdown 的同步发送失败同理不回滚页码；`snapshot.lastSync` 记录 `{pageIndex, at, status:'failed', message}`，成功记录 `status:'sent'`。用户主动发消息时若尚未绑定，服务会自动新建并绑定真实 DSH 会话。同步时客户端在发 `page` RPC 之前先离屏渲染**目标页**；若渲染失败，仍发送不带 `pageImage` 的普通 `page` 请求并提示用户，Host 记 `failed`。

#### PDF 页面图片契约与分享流程

- 共享类型 `PdfPageImage`：`{ mediaType: 'image/jpeg' | 'image/png', data: string（裸 base64，无 data: 前缀）, name?: string, width?: number, height?: number }`；RPC 中 `sendMessage.pageImage` 与 `page.pageImage` 都是可选字段。EPUB/Markdown 发送时传了也会被服务忽略。
- 客户端 `src/client/pdf.ts`：`renderPdfPageImage(pdfDocument, pageIndex, options)` 用 `document.createElement('canvas')` 从 PDF 文档离屏渲染指定物理页（与屏幕上的 canvas、缩放、旋转无关；请求可带 `rotation`、`maxLongEdge`、`mediaType`、`quality`），默认 `maxLongEdge` 1600、JPEG 0.86、长边上限 8192、像素预算 32,000,000（约 128 MB RGBA）；返回 `{base64, dataUrl, mediaType, width, height, pageIndex, pageCount}`。`PdfReaderHandle.renderPageImage({pageIndex?, ...})` 在文档未就绪/切换期间抛 `pdf-unavailable`，并烘焙当前视图旋转。
- `src/client/pdf-sharing.ts`：手动提问与自动同步共用的**固定**默认值为 **2000 px 长边、JPEG 质量 0.88**（`PDF_PAGE_IMAGE_MAX_LONG_EDGE = 2000`、`PDF_PAGE_IMAGE_QUALITY = 0.88`、`PDF_PAGE_IMAGE_MEDIA_TYPE = 'image/jpeg'`）。
  - `buildPdfQuestionRequest`：用当前页渲染；渲染完成后对比 `latestSnapshot`，若期间换书/换页则报 `pdf-render`（不发送错页）；返回 `{text, pageImage}`，**不含 `referenceIds`、不含页面文本**；附件名为 `DSH Reader - <安全书名> - 第 N 页.jpg`，清洗路径/保留字符、≤120 字符。失败抛错，调用方（`ReaderApp.handleSend`）显示本地化提示并返回 `false`，输入框保留文字。
  - `shouldRenderPdfSyncPageImage(snapshot, reason, targetPageIndex)`：仅当活动书 `format==='pdf'`、`mode==='sync'`、`reason==='next'`、`sessionId` 非空、`target === current+1` 且合法页范围时为真。`buildPdfSyncPageRequest` 渲染**目标页**；渲染/命名失败不阻断翻页，返回不带 `pageImage` 的请求并附 `imageError`（UI 提示 `chat.pdfSyncImageFailed`）。
  - Host 校验（`pdf-image.ts`）是最终信任边界：16 MiB 解码上限、媒体类型、base64 结构、名称安全、宽高范围；更细的图像尺寸/模型视觉能力由 DSH 在提交 prompt 时校验。
- 文档来源：PDF 页面图片只在客户端由 PDF.js 离屏渲染生成；不是 UI 截图，不写入书库目录，也不经 Host 缓存。是否在会话日志中留存由 DSH 决定。

#### 位置引用的生命周期（EPUB / Markdown）

1. 前端选中文本，计算 `{chapterIndex, start, end}`。
2. RPC `addReference` → 服务端 `core.resolveRange` 校验范围、重新取原文与前后文，保存为 `kind:'quote'` 的 `ReadingReference` 并进入 `pendingReferences`。请求里不带 quote 文本。
3. 侧边栏展示引用卡片；发送消息时带入当前 `referenceIds`。服务端再次核对它们属于当前待发送引用，把每个引用及其前文/后文写入会话用户消息，然后从待发送列表移除。
4. 发送失败时引用保留。高亮走相似的 `addHighlight`，但独立存在 `highlights` 中，不随消息消费；另提供 `setHighlightColor` 与 `removeHighlight`。高亮可携带五种预设颜色之一（`yellow`/`green`/`blue`/`pink`/`purple`，默认 `yellow`）；旧版本保存的无色高亮在加载时归一为黄色。引用永远不带颜色。五种高亮色是内容标注色板，固定声明在 `.dshr-app` 的 `--dshr-hl-*` 上，不随 DSH 主题 token 改变；其余界面颜色继续只使用 DSH 语义 token。PDF 没有文本层，前端不产生选区/引用/高亮，Host 的 PDF 发送分支也不消费或发送任何引用。

### 3. Client 插件 `src/client`

- 入口 `src/client/index.tsx` 默认导出 `{inject, apply(ctx)}`；`scripts/build.mjs` 用 esbuild 打包成 IIFE，并包进 DSH 的模块加载器调用：
  `window.__ModuleLoader__.load({id:'@dsh-reader/plugin', factory(require){ ... }})`。
- `react` 是唯一外部运行时依赖，由 DSH 页面通过 factory 的 `require('react')` 注入；不导入任何 `@deepseek-ai/*` 运行时模块，避免随 DSH 内部版本变化而失效。`temml@0.14.1`（MIT）与 `pdfjs-dist@6.5.438`（Apache-2.0）的浏览器构建 `pdfjs-dist/build/pdf.mjs` 作为生产依赖内联打进 `dist/client.js`（不是运行时 `require`）；PDF.js 的模块代码在单文件 bundle 中，但通过动态 `import()` 懒加载——首次打开 PDF 时才初始化执行，EPUB/Markdown 会话不会执行其初始化。其 worker（`worker.mjs`）与 CMaps/标准字体/WASM 不打包进 `client.js`，而是由 Host 的 exact 路由提供。产物大小：`dist/client.js` **1997.2 KiB**（富文本轮次为 786.0 KiB），`dist/index.js` **2991.1 KiB**，`dist/pdfjs/` **4471.9 KiB**。
- 注册：
  - `main` keyed slot，`key: 'reader'` → `ReaderApp`；
  - `sidebar.panellist` list slot，`id: 'reader'` → 书本+火花图标；
  - 自己的 `reader` locale 命名空间（中/英）。
- 布局用 CSS Grid 三栏；窄窗口自动把目录/侧栏收为抽屉。颜色只来自 DSH 主题 token（如 `--dsw-alias-bg-base`、`--dsw-alias-bg-layer-1`、`--dsw-alias-brand-primary` 等）及 `color-mix` 派生；明暗主题随 DSH 切换。
- `pdf.ts`：PDF.js 客户端门面。`loadPdfjs()` 懒加载 `pdfjs-dist/build/pdf.mjs` 并把 `GlobalWorkerOptions.workerSrc` 指向 `PDFJS_WORKER_URL = '/api/reader.pdfjs?path=worker.mjs'`；`cMapUrl`/`standardFontDataUrl`/`wasmUrl` 分别指向同一 exact 路由的 `?path=cmaps/`、`?path=standard_fonts/`、`?path=wasm/`。`openPdfDocument(bookId, {onLoadingTask})` 以 `url: '/api/reader.pdf?bookId=…'`、`withCredentials:true`、`disableAutoFetch:true`、`disableStream:true`、`disableRange:false`、`enableXfa:false`、`verbosity:0` 打开；`getPermissions() !== null` 时抛 `pdf-encrypted`。纯视图函数：`computePdfFitScale`、`clampPdfScale`（0.25–8）、`zoomPdfScale`（1.25×）、`normalizePdfRotation`/`rotatePdfRotation`（90°）、`pdfRenderPixelRatio`（上限 3）、`computePdfCanvasMetrics`；加载/页面/渲染/图片各阶段错误由 `classifyPdfError` 归一为 `pdf-encrypted`/`pdf-invalid`/`pdf-not-found`/`pdf-unavailable`/`pdf-network`/`pdf-render`/`pdf-empty`/`pdf-cancelled`，`pdfErrorKeys` 提供本地化标题/消息。`renderPdfPageImage` 见上。
- `PdfReader.tsx`：单页 canvas 查看器。打开/销毁 PDF loading task；`ResizeObserver` 监听阅读区滚动容器，扣除 padding 后计算 fit-width 缩放（默认模式 `fit-width`）；按 DPR 设置 canvas backing store；缩放/旋转变化时取消旧 render task（generation 守卫），用 `task.cancel()` 并在卸载时销毁文档；`pageKey = bookId:pageIndex:rotation` 缓存当前页几何；`computePdfCanvasMetrics` 计算 CSS/像素尺寸；白底 `#ffffff` 渲染页面，工具栏用主题 token；放大后内容溢出时鼠标拖拽平移（`setPointerCapture`，卸载清理）；加载骨架、渲染中提示、本地化错误页 + 重试（重建 loading task）、`role="img"` 的 canvas 带页码 alt；**没有文本层 DOM、没有选区/高亮工具栏**。通过 `React.forwardRef` 暴露 `PdfReaderHandle`：`renderPageImage(options?)`、`pageIndex`、`reload()`；`renderPageImage` 检查文档是否已被切换，并用 `rotationRef` 把当前旋转烘焙进离屏图片。切换书重置为适应宽度/0°/100%，换页保持缩放与旋转。
- `pdf-sharing.ts`：见“PDF 页面图片契约与分享流程”。
- `ReaderApp.tsx`：活动书为 PDF 时：不显示分页富文本，改渲染 `<PdfReader ref={pdfViewerRef} t bookId pageIndex pageCount />`；选区捕获、高亮编辑入口、划词浮窗与标记编辑面板对 PDF 禁用；`requestPage` 先调用 `buildPdfSyncPageRequest`（仅 PDF+同步+已绑定+正常 `next` 会渲染目标页），再发 `page` RPC；`handleSend` 对 PDF 调用 `buildPdfQuestionRequest` 并只发 `{text, pageImage}`，失败时恢复输入并提示；导入流程按扩展名分流：`.pdf` 用 `importPdfFile` 以 `File` 原始请求体 `POST /api/reader.import-pdf?filename=`（`AbortController` 可取消），EPUB/Markdown 仍走 base64 RPC；输入区对 PDF 显示提示“PDF：提问会附带当前页图片；同步模式翻页时自动发送当前页图片”。PDF 页不显示页脚页码/进度条吗——底部控制条仍由共享页码/跳转逻辑驱动（`pageCount` 来自 `pdf.pageCount`）。
- `Library.tsx` / `Toc.tsx` / `importing.ts` / `toc-model.ts` / `locales.ts`：书库卡片按 `format` 显示 EPUB / MD / PDF 徽标，PDF 只显示页数（`library.metaPdf`）；`Toc` 对 PDF 渲染大纲（层级缩进、当前页附近高亮、可定位项显示页码并可点击 `onJump(pageIndex)`，未解析项显示 `—` 且禁用；空大纲显示页数提示；截断显示提示）；`toc-model.ts` 提供 `findActivePdfOutlineIndex`；`importing.ts` 提供 `isPdfFilename`、`importRejectKey`（PDF 跳过 64 MB 客户端上限）、`importPdfFile`（解析 `{ok, value|error}` envelope，错误码 → 本地化文案）。`locales.ts` 增加 PDF 中英文键（工具栏、加载/错误、TOC、导入错误、页面图片失败/同步失败、输入区提示）。
- `MathNode.tsx`：渲染 `MathSpec`。TeX 通过 Temml 的内部 MathML 树构建接口 `__renderToMathMLTree(source, {displayMode, throwOnError:true, trust:false, strict:'ignore'})` 转换，不把任何 HTML 字符串交给 `dangerouslySetInnerHTML`，而是递归重建 React 元素；只放行白名单 MathML 标签（允许 `annotation` 的文本子节点，拒绝 `annotation-xml`/`mglyph`/`maction`）、惰性属性和受限的内联样式键/值（禁止 `url()`、`expression()`、`javascript:`、`var()` 等）。EPUB 的 `MathTreeNode` 走同一白名单转换。转换或解析失败时输出 `<code class="dshr-math-fallback">` 源码回退；TeX 结果有有限容量缓存（256 项），`MathNode` 用 `React.memo`。
- `RichText.tsx`：按 `block.inline` 渲染行内 marks（strong/emphasis/code/del/sup/sub；链接渲染为带 `title`/`data-href` 的 `span`，不导航）、行内公式与行内图片，并把高亮/引用切片叠加在文本 run 上；每个文本叶子和原子节点都带 `data-chapter-start/end`（绝对 chapter 偏移）。`AssetImage` 通过 `/api/reader.asset?bookId=…&assetId=…`（查询值 `encodeURIComponent`）懒加载，尺寸优先取 `ImageSpec` 再回退 `Book.assets`，请求失败换成 alt 文本。没有 `inline` 的旧块回退到按切片渲染的纯文本。
- `dom-selection.ts`：浏览器 DOM Range 的起止端点先解析到最近的 `data-chapter-start/end` 叶子/原子节点（文本节点只在叶内测量 UTF-16 偏移；元素/跨块端点取文档序相邻叶子；原子公式/图片不可拆分），再由 `selection.ts` 的纯函数校验、排序并夹到当前页范围，得到稳定的 chapter 选区。DOM 中没有这些属性时返回 `null`，`ReaderApp` 退回旧的页面局部 `mapSelectionToRange` 路径。
- `ReaderPage.tsx`：集中渲染块类型：标题、段落、引用、列表项（marker/depth 缩进）、代码、图片 figure/figcaption、公式块和带 `thead`/`tbody` 的表格（横向与纵向滚动容器）。`ReaderApp` 把 `activeBook.id` 与 `activeBook.assets` 传给 `ReaderPage`；表格单元格文本在能精确对齐 `block.text` 时才贴 chapter 偏移，否则使用普通文本。
- 所有 DOM 选区映射、高亮切分（保留高亮 id/颜色并在重叠时由最新高亮覆盖）、消息显示解析都有纯函数并有单测；点击带 id 的高亮片段会打开 `HighlightToolbar`，提供五色单选与删除，点击外部/翻页/滚动/Escape 关闭；窗口事件、定时器、AbortController 在卸载/切换时清理。样式内联在组件根节点，卸载即移除。聊天/助手回复仍走独立的 `markdown.ts` + `MarkdownText.tsx` 轻量安全渲染器，不在本次书籍正文富文本范围内。

## RPC 协议与网络路由

- 已认证同源路由（DSH `connection.fetch` 共享通道；不暴露额外端口）：
  - `POST /api/reader.rpc`：JSON RPC（`requestBody:'buffered'`）。
  - `GET/HEAD /api/reader.asset?bookId=&assetId=`：只读图片资产。`bookId`/`assetId` 按单个安全文件名片段校验后经 `ReaderService.getAsset` 查询，只返回 `book.assets` 已登记且 MIME 在白名单（PNG/JPEG/GIF/WebP/SVG）内的字节；成功响应带 `X-Content-Type-Options: nosniff`、`Content-Security-Policy: sandbox; default-src 'none'`、`Cache-Control: private, max-age=31536000, immutable` 与 `Content-Length`；错误（404/405/500）为 JSON 且 `Cache-Control: no-store`，未知、畸形、路径穿越或非图片一律 404。`HEAD` 不返回 body，其他方法 405 + `Allow: GET, HEAD`。
  - `GET/HEAD /api/reader.pdfjs?path=`：见 `pdfjs-assets.ts` 与 `CONTRIBUTING.md`。exact path 路由，查询参数白名单资源；不得把 `path` 当作任意路径拼到磁盘。
  - `POST /api/reader.import-pdf?filename=`：PDF 原始请求体流式上传（`requestBody:'streaming'`），无聚合大小上限，返回 HTTP 200 JSON envelope。
  - `GET/HEAD /api/reader.pdf?bookId=`：PDF 原始字节 / Range 读取（200/206/416/404/405/500），`HEAD` 无 body。
  - 5 条路由由 `registerReaderRoutes` 一起注册；任何失败回滚已注册项，插件卸载时一个幂等 disposer 释放全部。
- 请求：`{ "op": "<RpcOp>", ...参数 }`，符合 `src/shared/contracts.ts` 的 `RpcRequest`。
- 响应：`{ "ok": true, "value": ... }` 或 `{ "ok": false, "error": { "code": "...", "message": "..." } }`。
- 变更操作会递增 `snapshot.revision` 并立即原子持久化；Client 约每秒通过 `getState({withChat:true})` 同步，因此 Agent 工具改变页码/会话内容也会反映到界面。
- 导入通道：EPUB/Markdown 仍以 base64 放进 `importBook` RPC（DSH 默认缓冲路由上限 300 MiB，阅读器自身限制原始文件 64 MiB，`READER_LIMITS.maxImportBytes`）；PDF 不走该 RPC，使用流式路由，**没有** 64 MiB 或其它产品大小上限。PDF 页面图片经 RPC 传递 base64，单张解码后上限 `READER_LIMITS.maxPageImageBytes` = 16 MiB，其余读取/消息/资产上限仍由 `READER_LIMITS` 统一管理（`maxAssetBytes` 16 MiB、`maxBookAssetBytes` 64 MiB、`maxMathChars` 4000、`maxPageImageNameChars` 120）；PDF 元数据上限由 `PDF_LIMITS` 管理（大纲 2000 项/10 层/标题 300 字符、书名 500、作者 300）。RPC 返回的 `Book` 对 EPUB/Markdown 只含 `assets: BookAsset[]` 元数据；PDF 书含 `pdf` 元数据、不含 PDF 字节。

## 持久化

默认根目录：`process.env.DSH_READER_DATA_DIR`，否则 `path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'reader')`。

```text
reader/
  state.json                 阅读进度、模式、绑定会话、引用、高亮、最后同步、书库摘要
  books/<bookId>.json        规范化 Book（章节/目录/页；assets 仅元数据；PDF 只含 pdf 元数据）
  books/<bookId>.assets/<assetId> 图片二进制（EPUB/Markdown 实际引用、且未超限的资产）
  books/<bookId>.source.<ext> 原始导入文件副本（EPUB/Markdown 的 .epub/.md/.markdown，以及 PDF 的 .source.pdf）
  books/.import-<pid>-<ts>-<rand>.pdf.tmp 正在流式写入的 PDF 临时文件（成功后原子 rename，失败/取消删除）
  workspace/                 新建 DSH 会话使用的 cwd
```

- 写入采用临时文件 + rename 原子替换；服务内部 Promise 队列串行化变更；损坏的状态文件会备份/降级而不是让插件崩溃。导入失败会清理未提交的 Book、资产和源文件；`deleteBook` 同时删除 `<bookId>.assets/` 目录与 `<bookId>.source.pdf`。删除 PDF 时 `state.json` 里的摘要/进度/高亮/最后同步按既有规则清理。
- `snapshot.highlights` 只返回当前打开书的高亮，`openBook` 切换书籍时清除上一本书的 `lastSync`，避免旧同步状态在新书页码上造成误解；历史高亮仍保留在磁盘，切回即恢复。PDF 的 `lastSync` 记录同步失败原因（例如模型不支持图片），切书同样清除旧记录。
- PDF 原文件不进入 Book JSON、不进入 `state.json`、不进入仓库或发布文档；只在本地 `books/<bookId>.source.pdf` 保存。
- 数据不进入仓库、不打进发布包、不上传第三方。

## 构建与打包结构

- `scripts/build.mjs`：Host 用 esbuild（node22 / ESM），将 `pdfjs-dist` 及 `pdfjs-dist/*` 设为 external（Node legacy 构建在运行时从已安装依赖解析，避免把浏览器 bundle 打进 Host）；Client 用 esbuild（browser / IIFE / React external）内联 `temml` 与 `pdfjs-dist/build/pdf.mjs`（单文件 IIFE；动态 `import()` 在首次调用时初始化该模块，不产生额外 chunk 文件）；随后把 `pdfjs-dist` 的 `build/pdf.worker.min.mjs` 复制为 `dist/pdfjs/worker.mjs`，并复制 `cmaps/*.bcmap`、`standard_fonts/*.(pfb|ttf|otf|ttc)`、`wasm/*.(wasm|js)`；任一必需资源缺失即构建失败。
- `scripts/verify-package.mjs`：校验 `dist/pdfjs/worker.mjs`（存在且大小合理）、`cmaps`（≥1 `.bcmap`）、`standard_fonts`（≥1 字体）、`wasm`（≥1 `.wasm`）、`pdfjs-dist` 在 dependencies 中、manifest/exports/locale/icon、Host ESM 导入与导出、Client 在无浏览器 VM 中按 `window.__ModuleLoader__.load` 加载并注册两个 slot、Client 运行时只 `require('react')`。
- `scripts/pack-release.mjs`（由发布流程执行，最终交付前打包）：检查 tarball 含 `dist/index.js`、`dist/client.js`、`dist/pdfjs/worker.mjs`、CMaps、标准字体、WASM 与文档，不允许 `node_modules`/`.env`/`test-results` 进入包；写 `release/SHA256SUMS.txt`。本轮文档复验**未运行**该脚本；最终包大小以主代理打包结果为准。
- `scripts/make-notices.mjs`：收集全部生产依赖及 `pdfjs-dist` 额外附带的 CMap、标准字体与 WASM 许可证文件（`cmaps/LICENSE`、`standard_fonts/LICENSE_FOXIT`、`standard_fonts/LICENSE_LIBERATION`、`wasm/LICENSE_*`），写入 `THIRD_PARTY_NOTICES.md`。

## 已知架构边界

- **单阅读器状态**：当前只维护一个活动阅读位置/模式/绑定会话，适合单用户桌面；同一 DSH 打开多个 Reader 窗口时会共享这一状态。未来多用户/多窗口需要把 Reader 状态按窗口或工作区隔离。
- **Host 轮询 Client/Agent 状态**：Client 通过轮询 RPC 获取会话日志更新。对话量很大时每次读取最近有限消息；实时 streaming 帧暂未接入。
- **固定版式 PDF**：只支持 PDF.js 能渲染的固定版式页面，不重排、不 OCR、无文本层、无 PDF 文本抽取、无选区/高亮/引用/文本搜索；加密/DRM（含仅所有者密码）拒绝。Host 以 `pdfjs-dist` 为 external 运行时依赖，因此发布/安装必须保证该依赖可解析。PDF.js 解析非线化 PDF 时可能在自身内存中请求大范围数据（destroy 后释放），上传流式不等于元数据解析阶段零内存。浏览器端依赖 canvas、Web Worker 与 `dist/pdfjs/` 静态资源；若 DSH 宿主的 CSP/环境阻止 worker、WASM 或同源模块 worker，页面渲染可能失败或回退到 fake worker（本轮未单独检查真实 DSH 的 worker/fake-worker 状态）。升级 `pdfjs-dist` 时需同步升级 worker/CMaps/字体/WASM 资源、重建、跑 `verify-package` 与 `make-notices`，并在真实 DSH 中重验页面/BigInt WASM 解码器与模型图片路径。
- **PDF 页面图片**：固定 2000 px 长边 / JPEG 0.88 是客户端默认分享参数；Host 只做结构校验（16 MiB、媒体类型、base64、名称、宽高），不验证图像内容、像素或模型视觉能力。绑定模型不支持图片时，手动发送以 `image-unsupported` 失败，同步写入 `lastSync.status='failed'`，都不会降级为文本。图片是否被 DSH 会话日志长期保留由 DSH 决定；阅读器自身不缓存历史页面图片。
- **富文本范围**：EPUB 只提取正文实际引用的受支持图片（`<img>`、SVG `image`、`<picture>` 的 `img`、data URI）及其 MathML，不抓取 CSS 背景图/`srcset`/外链，不渲染内联 SVG 矢量、Canvas、EPUB CSS/字体、固定版式 EPUB、DRM 或复杂脚本；Markdown 图片只支持 `data:image/...`，任务列表/脚注/原始 HTML 不做富样式。单图超过 16 MB 或整书累计超过 64 MB 会跳过并降级为 alt/题注。聊天/助手 Markdown 仍由独立轻量渲染器处理，不在书籍正文富文本范围内。
- **公式与客户端依赖**：公式依赖客户端打包的 `temml@0.14.1` 与白名单转换；不保证覆盖全部 TeX 宏，解析失败回退源码 `<code>`。升级 Temml 或调整 MathML 白名单时需重跑 `tests/client/rich.test.ts`、包校验与 `node scripts/make-notices.mjs` 更新第三方声明。
- **选区的浏览器层**：纯函数与 `data-chapter-*` 属性已有单测，但 DOM Range 端点遍历（`dom-selection.ts`）依赖真实浏览器 DOM，自动化没有浏览器级拖选测试；真实 DSH 桌面端验收需覆盖跨块/原子节点拖选、复制、标记与引用。
- **跨平台**：Host 仅依赖 Node 标准 API 与 DSH `ctx`（无 Windows 专有路径/命令），Client 为标准 React + CSS；平台差异交给 DSH。当前验证范围仅 Windows。
