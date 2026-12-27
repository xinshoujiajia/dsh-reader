# 验证记录（0.1.0）

日期：2026-12-21（初版）；2026-12-23 更新（标记改色/删除；移除成功提示并让浮窗在操作后保持打开；移除系统提示注入）；2026-12-24 更新（富文本渲染：EPUB/Markdown 图片、公式、表格、列表/行内排版、选区映射与资产路由；同日完成 Markdown 正文的真实 DSH 桌面端验收）；2026-12-24 更新（PDF 轮次：固定版式 PDF 阅读、流式导入与源文件 Range、PDF.js 资源路由、当时的手动页面图片共读与同步发图、3 本真实 PDF 的桌面端验收，以及最终自动化复验）；**2026-12-26 更新（全部格式提示词元数据化 + PDF 按需页文本：EPUB/Markdown 手动提问与自动同步不再内嵌当前页正文，改由 Agent 按 `bookId`/`pageIndex` 调用 `reader_read_page`；PDF 手动提问与同步也不再发送页面图片，只发送 `bookId`/`pageIndex`/书名/进度等元数据；同时 `reader_read_page` 现可按需提取指定 PDF 页的文本层，不做 OCR，扫描页返回空文本并标记 `hasTextLayer:false`；自动化复验通过，未重新实机验收）**。环境：Windows，DeepSeek Harness Desktop `0.3.0-rc.2`（打包版），DSH Reader `@dsh-reader/plugin@0.1.0`，Node 24.24.0 / esbuild 0.25.12 / TypeScript 5.9.3 / temml 0.14.1 / pdfjs-dist 6.5.438。

## 1. 自动化检查

### 1.0 2026-12-26 全部格式提示词元数据化 + PDF 按需页文本复验（当前基线）

按交付顺序执行（**未运行 `pack-release.mjs`**）：

```powershell
node scripts/build.mjs
node node_modules/typescript/bin/tsc --noEmit
node node_modules/tsx/dist/cli.mjs --test "tests/**/*.test.ts"
node scripts/verify-package.mjs
```

结果：

- 类型检查：`tsc --noEmit` 退出码 0，0 错误。
- 构建：退出码 0。`dist/index.js` **3,066,406 bytes（约 2994.5 KiB）**（Host）；`dist/client.js` **2,038,202 bytes（约 1990.4 KiB）**（Client）；`dist/pdfjs/` 未变（190 个文件，4471.9 KiB）。
- 测试：全量 **391 / 391 通过，0 失败**（`tests 391`, `suites 41`, `pass 391`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`）；分层单独运行同样全部通过：**核心 158 / 158**、**Host 95 / 95**、**Client 138 / 138**。
- 包校验：`node scripts/verify-package.mjs` 退出码 0（Host 导出、Client slots、manifest/icon/locale 与 bundles 全部通过）。
- 覆盖变化：
  - `tests/host/prompt.test.ts`：EPUB/Markdown 手动消息只含压缩后的阅读元数据（`bookId`、`pageIndex`、章节、进度、字符范围）与精确的 `reader_read_page({ bookId, pageIndex })` 提示，**不含当前页正文**；任意大的页面文本都不再被截断写入；其他书的选中引用仍带书名标记；同步提示保留首行/第二行标记并改为正文未附带 + 精确读取提示。
  - `tests/host/sessions.test.ts`：真实发送路径的 `sendMessage` 断言当前页正文不进入 prompt、工具提示与页码正确，选中引用的原文/前文/后文仍进入 prompt。
  - `tests/host/sync.test.ts`：真实翻页同步断言内嵌正文为空并带精确读取调用；新增回归：同步消息发出后阅读器继续跳到第 5 页，按消息里的 `bookId`/`pageIndex` 仍可读到第 2 页原文。
  - `tests/host/pdf-ai.test.ts`：PDF prompt 只含书名、`bookId`、页码/`pageIndex`、进度、“仅元数据、未附带页面图片或正文”的说明与 `reader_read_page({ bookId, pageIndex })` 按需读取提示；手动 `sendMessage` 无图片即可发送（`call.image === undefined`），忽略待发送文本引用且不消费；旧客户端附带的 `pageImage` 被忽略；PDF 同步只在 sync+bound+next 时发送目标页元数据，无图片也不影响成功，bridge 失败记录 `lastSync.status='failed'` 且不回滚页码；RPC `sendMessage`/`page` 对旧 `pageImage` 字段不校验、不转发；`reader_read_page` 对文本型 PDF 返回指定页文本层，对空白/无文本层页返回 `text:""`、`hasTextLayer:false` 与提示，显式 `bookId`/`pageIndex` 读取不移动位置、不发送消息、越界报 `page-invalid`；`reader_read_chapter`/`reader_search`/`reader_get_context` 仍以 `pdf-no-text` 拒绝并提示改用 `reader_read_page`。
  - `tests/host/pdf.test.ts`：PDF 翻页持久化与同步在没有图片时记录 `status:'sent'` 并发送纯文本元数据（原先“缺图失败”断言已随行为更新）；`readPage` 对空白 PDF 页返回 PDF 页文本层详情（空文本、`hasTextLayer:false`、提示）而不是旧 `pdf-no-text`。
  - `tests/client/pdf-context.test.ts`：活动书格式解析、底层离屏渲染函数保留回归、ChatSidebar 的 PDF 提示更新为“只发送当前页码等阅读元数据，不附带页面图片或正文”。
- 移除的测试/代码：`src/host/pdf-image.ts`、`src/client/pdf-sharing.ts` 及其附件校验/发送测试已删除；`tests/client/pdf-context.test.ts` 承接仍保留的活跃书格式、底层渲染函数与 UI 提示测试。新增 `src/host/pdf-text.ts` 与按需 PDF 页文本测试；全量测试从 400 调整到 391（删减旧图片路径测试并新增文本层抽取回归）。
- **未覆盖/未验证**：本轮没有真实 DSH 桌面端复验，因此“真实模型会先调用 `reader_read_page` 再作答”“同步自动回合在真实会话中按新提示读取所指页面”“真实 PDF 的文本层提取质量/扫描页空文本在真实模型中的表现”仅有单测/提示词构造证据，不作为实机结论；未重新生成发布 tarball。

### 1.0.1 2026-12-24 PDF 轮次最终复验（历史）

按交付顺序执行（**未运行 `pack-release.mjs`**）：

```powershell
node node_modules/typescript/bin/tsc --noEmit
node scripts/build.mjs
node node_modules/tsx/dist/cli.mjs --test "tests/**/*.test.ts"
node scripts/verify-package.mjs
# 依赖声明同步
node scripts/make-notices.mjs
```

结果：

- 类型检查：`tsc --noEmit` 退出码 0，0 错误。
- 构建：退出码 0。
  - `dist/index.js` **2991.1 KiB**（Host，3,062,838 bytes；除 `pdfjs-dist` 外的生产依赖已打包，`pdfjs-dist/legacy/build/pdf.mjs` 保持 external）。
  - `dist/client.js` **1997.2 KiB**（Client，2,045,136 bytes；React external，内联 `temml@0.14.1` 与动态导入的 `pdfjs-dist/build/pdf.mjs`，DSH loader 包装）。
  - `dist/pdfjs/` **4471.9 KiB**（190 个文件，4,579,232 bytes）：`worker.mjs` 1242.1 KiB（1,271,915 bytes）、168 个 CMaps 1138.3 KiB、14 个标准字体 756.2 KiB、7 个 WASM/JS 解码器 1335.3 KiB。
- 测试：全量 **399 / 399 通过，0 失败**（`tests 399`, `suites 41`, `pass 399`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`）。分层单独运行同样全部通过：**核心 158 / 158**、**Host 94 / 94**、**Client 147 / 147**。
  - 核心 158：Markdown/EPUB3/EPUB2 NCX 解析、元数据、目录层级/锚点、分页不变量与原子块预算、精确章节/页面读取、上下文范围、检索、定位、坏输入与性能；公式保护与 inline 归一化、图片 MIME/尺寸头/data URI 解析、行内 marks、Markdown/EPUB 表格与列表元数据、EPUB 图片提取/超限降级/MathML 清洗（PDF 不经过 core）。
  - Host 94：RPC 协议与全部操作、同步触发矩阵（含 PDF 同步发图/缺图失败）、失败保留页码与 pending 引用、真实 DSH 线形事件解析、会话桥接/创建/绑定/自动创建/取消、图片 content 与模型不支持图片错误映射、持久化/损坏恢复/并发串行、书籍删除（含 `source.pdf`）、10 个工具行为与 PDF 工具矩阵、插件不注册或依赖 `systemPrompt`、5 条 fetch 路由注册/回滚/幂等释放、subagent 过滤、切书清理旧同步与作用域高亮、解绑回静默；高亮默认色/五色/非法色拒绝/未知 ID/改色无变化不增 revision/RPC 改色/删除/重建后持久化/旧状态回退黄色/引用不带颜色；图片资产落盘/读取/删除/失败清理、旧书兼容、GET/HEAD 缓存与安全头、非法 id/路径穿越/非图片 404、MIME 白名单；PDF 流式导入（含分块、无 64 MB RPC 上限）、`%PDF-` 检查、坏文件/空文件/损坏文件/加密（用户密码与仅所有者密码）拒绝、临时文件在流错误/请求 abort 时清理、元数据大纲/深度/条数/标题/作者上限、PDF 源文件 GET 200/HEAD/Range 206/416/404/405、`source.pdf` 持久化与服务重建/删除、PDF.js 资源 MIME/缓存头/白名单/路径穿越拒绝（404）、非白名单方法与缺失资源的 405/404/500、默认 `dist/pdfjs` 可服务、5 条路由注册/回滚、`pageImage` 16 MiB/媒体类型/base64/名称 120/宽高与非法值拒绝、手动/同步 PDF prompt 不含正文文本、模型不支持图片的手动 `image-unsupported`/同步 `lastSync` 写入、EPUB/Markdown 忽略 `pageImage`。
  - Client 147：选区到位置范围映射、高亮/引用按块坐标切片回归、高亮 id 与颜色保留、重叠高亮、安全 assistant Markdown 解析/静态渲染、消息展示解析（含 已同步/同步失败 文案）、RPC 封装、导入（PDF 流式 POST/取消/envelope/错误码映射/无客户端大小限制）、状态合并、目录（含 PDF 大纲渲染、当前页高亮、空/截断/未解析提示）、中英字典完整性（含 PDF keys 与占位符一致）、CSS/源码卫生检查（允许 `pdfjs-dist` 导入但仍禁 `innerHTML`/`dangerouslySetInnerHTML`）；`MathNode` 白名单与回退、`AssetImage`、表格单元格偏移、`ReaderPage`/`RichText` 渲染、`data-chapter-*`、DOM 选区纯函数、表格单元格高亮 SSR 回归；PDF：`pdf.ts` 资源 URL 只用 exact query 路由、fit-width/缩放/旋转/DPR/画布度量、离屏图片尺寸与像素预算、错误分类与本地化 key、`PdfReader` 首屏加载视图与无文本层、`pdf-sharing` 固定 2000 px/JPEG 0.88、安全附件名 ≤120、裸 base64 payload、手动提问只发 `{text,pageImage}` 且失败不发纯文本、同步只在 PDF+同步+已绑定+next+连续目标页时发目标页、渲染失败仍翻页、`renderPdfPageImage` 取指定物理页、ChatSidebar 仅 PDF 显示输入提示、书库 PDF 徽标与页数。
- 包校验：`node scripts/verify-package.mjs` 退出码 0：Host ESM 可导入、导出 `apply/inject`（并导出 PDF 辅助函数）；Client bundle 在无浏览器 VM 中按 `window.__ModuleLoader__.load` 加载，使用真实 React 形状创建 factory 并注册 `main:reader` 与 `sidebar.panellist:reader`；manifest、导出、图标、locale 全部通过；Client 运行时只 require `react`；`dist/pdfjs/worker.mjs` 存在且 ≥100 KiB，`dist/pdfjs/cmaps` 含 `.bcmap`、`standard_fonts` 含字体、`wasm` 含 `.wasm`。
- 第三方声明：`node scripts/make-notices.mjs` 重新生成 `THIRD_PARTY_NOTICES.md`（**24 个生产依赖**，130.5 KiB，文件 133,638 bytes），确认含 `pdfjs-dist 6.5.438 | Apache-2.0`，以及 `cmaps/LICENSE`、`standard_fonts/LICENSE_FOXIT`、`standard_fonts/LICENSE_LIBERATION`、`wasm/LICENSE_JBIG2`/`LICENSE_OPENJPEG`/`LICENSE_PDFJS_JBIG2`/`LICENSE_PDFJS_OPENJPEG`/`LICENSE_PDFJS_QCMS`/`LICENSE_PDFJS_QUICKJS`/`LICENSE_QCMS`/`LICENSE_QUICKJS` 声明段。
- 发布 tarball：本轮**未运行** `pack-release.mjs`（由主代理在交付前打包并生成 `release/SHA256SUMS.txt`），因此这里不记录最终 tarball 大小/SHA-256；此前 pdf-backend 阶段的一次临时打包约 3587.6 KiB / 207 files，仅作历史参考，不是最终包。`scripts/pack-release.mjs` 已包含对 `worker.mjs`、CMaps、标准字体、WASM 的包内容检查。

### 1.1 PDF 轮次自动化覆盖（2026-12-24，历史；页面图片发送已被 2026-12-26 元数据化取代）

- **Host PDF**（`tests/host/pdf.test.ts` + `tests/host/pdf-helpers.ts`）：流式导入写入 `books/<id>.source.pdf`、Book JSON 保持小体积（不含 `%PDF-` 字节）、状态提交与首本自动打开；分块/chunked body 不受 64 MB RPC 限制；坏文件名/空文件/非 PDF/损坏 PDF/用户密码与仅所有者密码加密文件均拒绝且不留下文件或状态；流错误/请求 abort 清理临时文件；PDF 翻页持久化与 snapshot 元数据、同步无图记录失败且不发送文本；大纲深度/条数/标题与书名/作者上限；服务重建后 PDF 仍可读、删除移除 `source.pdf`/Book JSON/状态；源文件路由 200/206/HEAD/416/404/405；PDF.js 静态路由白名单/MIME/Cache-Control/穿越拒绝/405；`registerReaderRoutes` 精确注册 5 条路由、失败回滚、幂等 disposer；默认 `dist/pdfjs/` 可被默认静态路由服务。
- **Host PDF AI**（`tests/host/pdf-ai.test.ts`）：PDF prompt 构造（用户问题在首行/同步头完整/绝不含页面正文）；`validatePdfPageImage` 仅接受有界 JPEG/PNG base64 与可选安全元数据；手动 `sendMessage` 必须带图、忽略 pending quotes、图片为 content 第二项；模型/图片错误映射并保留未发送输入、绝不发纯文本；`DshSessionBridge.sendPrompt` 发送 text+image content 且保留 queue envelope/requestId，图片错误映射；`image-unsupported` 变体识别与其错误详情保留；PDF 同步只在 sync+bound+next 发送目标页图片，失败持久化且不回滚、绝不发文本；静默/未绑定时不发送、EPUB/Markdown 忽略误传 `pageImage`；RPC 对 `sendMessage`/`page` 的 `pageImage` 校验与透传；Agent 工具对 PDF 的 state/TOC/导航/翻页/annotations 与文本工具的 `pdf-no-text`。
- **Client PDF**（`tests/client/pdf.test.ts`、`pdf-ui.test.ts`、`pdf-sharing.test.ts`，以及 `hygiene.test.ts`、`importing.test.ts`、`locales.test.ts`、`toc.test.ts` 中的 PDF 断言）：exact query 资源 URL、fit-width/缩放/旋转/DPR/画布度量、离屏图片尺寸与像素预算、错误分类/本地化、`PdfReader` 首屏加载视图（含工具栏、无文本层）、PDF 大纲 TOC 缩进/当前页/页码/空/截断、书库 PDF 徽标与仅页数元数据、分享请求固定 2000 px/JPEG 0.88 与可选目标页、活动书格式/标题解析、附件名单段且 ≤120、裸 base64 payload、同步发图条件矩阵、同步图片渲染失败仍翻页、`resolvePdfImagePageIndex`、`renderPdfPageImage` 渲染指定物理页而非当前页、`ChatSidebar` 的 PDF 提示、导入拒绝策略（PDF 不受 64 MB 客户端上限）与 `importPdfFile`（流式 body、取消、envelope、错误码文案）。
- **未自动化覆盖**：真实浏览器中 PDF.js worker 的启动路径（单测在 Node/VM 中不启动真实 worker）、真实 PDF.js 对扫描件/CMap/字体/WASM 解码的逐特性覆盖、真实 DSH 的 worker/fake-worker 状态、Canvas 渲染像素、真实拖拽平移/ResizeObserver/DOM Range 选区与真实主题视觉效果。这些依赖真实桌面端或 headless 浏览器手工验收，覆盖情况见 §2.2 与 §4。

### 1.2 富文本轮次自动化覆盖（2026-12-24 早先轮次，保留）

- **Core rich**（`tests/core/rich.test.ts`）：`protectMarkdownMath` 覆盖行内 `$...$`、单行/多行 `$$...$$`，以及反引号/波浪线围栏、行内代码、缩进代码、转义 `\$` 与非公式美元符不解析；`normalizeInlineNodes` 覆盖跨 runs 空白折叠、marks/href 边界、不可见字符、原子节点及拼接不变量；`normalizeImageMediaType`/`assetFileExtension`、PNG/GIF/JPEG/WebP（VP8X/VP8/VP8L）/SVG 文件头尺寸、base64 与百分号编码 data URI 解码、非法/非图片/空负载拒绝、资产元数据不泄漏字节与 `ASSET_ID_PATTERN` 单段 id 约束。
- **Markdown**（`tests/core/markdown.test.ts`）：strong/emphasis/code/del/link 行内 runs 与嵌套；行内/独立公式及代码/转义保护；`data:image/...` 提取为 image 块、行内图片节点与 `Book.assets`；外链、相对路径和无效 data URI 降级为文本且不产生资产；表格 `rows`/`headerRows` 与空格连接文本投影；有序/无序/嵌套列表 marker/depth；原有章节、目录、坏输入/分页不变量回归。
- **EPUB**（`tests/core/epub.test.ts`）：正文引用的 PNG/JPEG/GIF/WebP/SVG 提取、去重与固有尺寸回填；超限图片跳过、保留 alt 文本并重排后续资产编号；行内/独立 MathML 节点与清洗后的树；表格块、带 marks 的行内 runs 与嵌套列表标记；原有 EPUB2/3、坏输入与目录回归。
- **Host assets**（`tests/host/assets.test.ts` + `tests/host/index.test.ts`）：导入 data URI 图片到 `book.assets` 并在 Book JSON 旁写入字节；`GET`/`HEAD` 返回白名单图片字节、`Content-Type`/`Content-Length`、`Cache-Control: private, max-age=31536000, immutable`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: sandbox; default-src 'none'`；未知 id、畸形/路径穿越 id、缺失文件、非图片书、非白名单媒体类型均 404；删除书后资产目录移除且路由 404；服务重建后资产仍可读、无 `assets` 的旧书仍加载；导入写盘失败时回滚 Book/资产/源文件；第二条路由注册失败时释放第一条。
- **Client rich**（`tests/client/rich.test.ts` + `tests/client/selection.test.ts`）：`MathNode` 把行内/独立 TeX 渲染为 MathML React 元素；sanitized MathML 过滤非白名单标签（覆盖 `<script>` 根/子节点）、事件属性、URL 属性和危险样式；无效 TeX、缺失/非法 MathML 树回退为源码 `<code>`；`readerAssetUrl` 编码与 `AssetImage` 尺寸选择；`tableCellChapterRanges` 对可对齐文本生成偏移、不匹配时拒绝；`ReaderPage` 渲染行内 marks、高亮/引用切片、公式、图片、表格、列表与旧纯文本块，且 `data-chapter-start/end` 偏移精确；`RichText` 在重叠 marks/切片/runs 下不丢字符；DOM 叶子/原子偏移 → chapter 偏移的纯函数映射（含原子节点不可拆分）。
- **未自动化覆盖的浏览器层（富文本）**：`dom-selection.ts` 的 DOM Range 端点遍历（真实拖选、跨块/原子节点端点、元素位置）依赖浏览器 DOM，单测只覆盖其背后的 chapter 偏移纯函数与渲染出的 `data-chapter-*` 属性，没有浏览器级拖选测试；此外 React 测试使用 `renderToStaticMarkup`，不覆盖图片实际加载失败事件、滚动行为与真实主题下的视觉效果。真实 DSH 桌面端对 §2.1 列出的 Markdown 富文本项做了手工验收，但未覆盖图片加载失败 alt、非法 TeX 回退、宽表格横纵滚动与跨块/原子节点端点等边界；表格单元格内标记高亮的修复目前仅由 SSR 回归测试验证，尚未再次实机复验。

### 1.3 历史自动化基线（2026-12-24 富文本轮次，已由 §1.0 取代）

- 富文本轮次最终一次完整执行：`tsc --noEmit` 0 错误；`dist/index.js` **2936.7 KiB**（Host，3,007,199 bytes，含全部生产依赖），`dist/client.js` **786.0 KiB**（Client，804,875 bytes，React external，含 `temml@0.14.1`）；未引入 Temml 时的上一版为 Host 2895.6 KiB / Client 279.5 KiB。
- 全量 **340 / 340 通过，0 失败**（`tests 340`, `pass 340`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`）；分层 **核心 157 / 157**、**Host 72 / 72**、**Client 111 / 111**。
- `THIRD_PARTY_NOTICES.md` 覆盖 **23 个打包的生产依赖**（73.9 KiB），含 `temml 0.14.1`（MIT）。
- 以上数字只作为历史基线保留；PDF 轮次当前数字见 §1.0（Host 2991.1 KiB / Client 1997.2 KiB / `dist/pdfjs` 4471.9 KiB / 399 tests / 24 个生产依赖）。

媒体与文档资源：`icon.svg` 在 18/36/72px 实际渲染过（深/浅底预览），并在真实插件详情页显示。

## 2. 真实 DSH 桌面端验收

以下均通过桌面控制在用户当前 DSH Desktop 窗口中完成（真实插件安装、真实文件对话框、真实模型会话），不是静态预览：

| 验收项 | 操作 | 观察 / 证据 |
| --- | --- | --- |
| 安装与展示 | `plugin_manager install_bundle` 指向本目录，启用后在 Plugins 页查看 | `application: applied`，无 warnings；左侧出现原创图标的「阅读」入口；详情页显示「页间 · DSH 共读 v0.1.0」、描述、README 与启用开关。|
| 两种格式导入 | 原生打开对话框一次选择 `fixtures/sample.epub` 和 `fixtures/sample.md` | 书库显示 2 本：EPUB《共读的边界》（沈知微，5 章 · 12 页）、Markdown《在页边思考》（9 章 · 16 条目录 · 15 页）；两本都能打开阅读。 |
| EPUB 阅读 | 打开 EPUB，目录、页码、翻页 | 目录 13 条按层级缩进；当前目录项高亮；页眉为章节名；页脚显示 `第 1 / 12 页`；约 840 字预算页。 |
| Markdown 阅读 | 从书库点击 Markdown 书 | 正文、目录（16 条）与页码正常；目录项如“二、慢读的技艺”正确跳页。 |
| 目录跳转 | 静默模式点“第二章”；同步模式点“第三章” | 分别跳到第 6 / 12、9 / 12 页；会话没有新增消息。 |
| 输入页码跳转 | 同步模式下点击页码，输入 `3` 回车 | 跳到第 3 / 12 页；`lastSync` 仍是之前的第 10 页，没有触发同步消息。 |
| 划词浮窗 | 拖动选择整句 | 浮窗显示 **复制 / 标记 / 引用**，带复制、高亮、引用图标；在窗口内不溢出。 |
| 标记与引用 | 选择不同句子分别点“标记”“引用” | 仅所选范围出现高亮（暖色）或引用标记（蓝色下划线）；待发送引用卡显示原文摘要与「第 1 页 · 前言 · 为什么还要一起读 · 字符 366–399」；不出现之前 bug 的整页多处误标。 |
| 标记改色与删除（2026-12-23 更新） | 在 DSH 阅读器中点击已标记句子；选蓝色；再次点击并点「删除」；新建标记后选紫色 | 点击高亮浮出编辑面板：黄、绿、蓝、粉、紫五个色钮（当前色带勾与描边）+「删除」；选蓝色后仅该句变为蓝色下划线，**编辑面板保持打开**且当前色切到蓝色，无成功提示；再次点击时蓝色为选中态，点「删除」后正文恢复无标记、阅读状态中的高亮列表为空，编辑面板因目标标记不存在而收起，无成功提示；新建高亮默认黄色，可改为紫色并写入 `state.json`（`color: purple`）。编辑面板可通过 Escape、点击外部、翻页或滚动关闭；错误时保留底部错误提示且浮窗不关闭。 |
| 浮窗保持打开 / 无成功提示（2026-12-23 后续调整） | 在划词浮窗依次点复制、标记、引用；再打开标记编辑面板并改色为绿色、删除；观察浮窗、选区、聊天输入焦点与底部提示 | 复制、标记、引用成功后浮窗均保持打开，待发送引用卡随状态更新，底部无成功提示，侧栏输入框未被自动聚焦；按 Escape 后浮窗关闭。点击已标记句子打开编辑面板，改色为绿色后句子变绿、绿色色钮为选中态，**编辑面板保持打开**且无成功提示；点「删除」后标记移除、编辑面板因目标不存在而收起。失败时（例如 RPC/剪贴板失败）仍显示底部错误提示并保留浮窗。新建会话、删除书、导入书籍成功后同样不再弹成功提示，失败提示保留。源码扫描确认成功类 `pushToast` 调用已全部移除，`selectionchange` 自动关闭监听已移除。 |
| 新建真实会话 | 侧栏点“新建会话” | 生成真实 DSH 会话并绑定；空会话标题显示「新的阅读会话」。 |
| 真实 Agent 工具 | 在绑定会话发送“请结合我引用的这段话，用 reader_search 工具搜索全书中与‘共读’有关的另一处，并告诉我它的页码。” | 引用随消息进入真实会话；侧栏出现 `reader_search`（2 次）、`reader_read_page`（2 次）工具行与最终回答；回答给出所引页第 4 页及前后文；用户提问成为 DSH 自动生成的会话标题。待发送引用被消费，高亮保留。 |
| 自动标题 | 提问后观察下拉与页眉 | 标题为真实用户问题摘要，而不是 `【阅读上下文】…`；会话列表刷新后返回事件型 `updatedAt` 不影响排序。 |
| 在 DSH 中打开 | 点击侧栏“在 DSH 中打开” | 切到同一真实会话的普通 DSH 会话视图，显示同一条同步消息、工具调用与回答；右上环境卡显示会话 cwd 为 `C:\Users\jiajia\.dsh\reader` |
| 同步模式：正常下一页 | 绑定真实会话，选“同步”，点击下一页按钮（第 9 → 10 页） | 页脚到第 10 / 12 页；模式区下出现「上一页同步：第 10 页 · 已发送」；会话出现「已同步 · 第 10 / 12 页」卡；Agent 自动回复并用 Markdown 正常排版。 |
| 未绑定状态 | 下拉选“不绑定（发送时自动新建）” | 顶栏不再显示“同步共读中”；模式回到静默，同步按钮禁用并解释需先绑定；底部输入区提示真实会话状态；无 pending 丢失。 |
| 切书与作用域 | 绑定同步后切到 Markdown 再切回 EPUB | 旧书的同步状态不显示在新书中；当前书只显示自己的高亮；切回后恢复该书阅读位置与标记。 |
| 重载/重启恢复 | 通过插件管理器重载（`set_plugin` 重新启用）或禁用再启用 | 书库、页码、模式、绑定会话、待发送引用、高亮与聊天恢复；升级后重载时旧阅读上下文 section 被撤回，DSH 按 section 生命周期显示一次撤销提示；新版本不再注册新的系统提示 section。 |
| 系统提示注入移除（2026-12-23 更新） | 重载插件后观察系统反馈与 Host 工具注册，检查插件注册代码 | 重载时收到旧 section 的撤销提示；新版本 `inject` 仅含 `connection`/`sessionController`/`tools`，不依赖 `systemPrompt`；`Tool.listTools` 仍返回 10 个 `reader_*` 工具，说明插件已重新激活；自动测试用不含 `systemPrompt` 的 HostContext 也能成功 `apply`，源码与 dist 扫描无 `systemPrompt` 注册。 |
| 历史测试会话清理/再次绑定 | 断开后从下拉重新绑定 | 只列出可绑定的普通真实会话，不再出现会报 `subagent Sessions require their durable parent address` 的 subagent 会话；重新绑定后聊天历史立即恢复。 |

上表是 2026-12-21 至 2026-12-23 的历史验收记录，覆盖当时的安装、导入、划词/高亮、同步与真实 Agent 工具流程；它**不**覆盖 2026-12-24 轮次的富文本正文或 PDF。2026-12-24 富文本轮次的真实桌面端验收见 §2.1（范围为 **Markdown 正文**；**EPUB 富文本仅自动化覆盖，未在真实 DSH 中单独导入 EPUB 实测**）；PDF 轮次的真实桌面端验收见 §2.2。

### 2.1 富文本桌面端验收（2026-12-24，Markdown，深色主题）

以下均在 Windows DSH Desktop `0.3.0-rc.2` 的真实桌面会话中通过 DSH Reader 导入临时 Markdown 验收书完成；截图前均先隐藏 DSH 左侧边栏（避免暴露工作区列表与手机号），未保存或提交任何截图。验证后已删除临时验收书，书库恢复为 2 本原书，原书《共读的边界》恢复到第 9 / 12 页。

| 验收项 | 操作 | 观察 / 证据 |
| --- | --- | --- |
| 插件重载与导入 | 重载插件；在 DSH Reader 中导入临时 Markdown 验收书并打开 | 重载后 `application: applied`；临时验收书出现在书库并可正常打开，验证后已删除。 |
| 行内排版、链接文字与行内公式 | 在深色主题下阅读含 **加粗**、*斜体*、~~删除线~~、`行内代码`、链接文字与行内公式 `$E=mc^2$` 的段落 | 各 inline marks 均按预期渲染；链接文字仅呈现为文字、不触发导航；行内公式与段落文字对齐。 |
| 独立公式 | 阅读 `$$\int_0^1 x^2 dx = 1/3$$` 及第 3 页的复杂长公式 | 独立公式居中渲染；复杂长公式在第 3 页完整居中展示，未撑破页面。 |
| Markdown data URI 图片与图注 | 打开含自定义示意 PNG（data URI）与图注「排版示意图」的段落 | 图片被提取后通过 `/api/reader.asset` 正常显示，图注「排版示意图」正确呈现。 |
| 表格与列表 | 阅读 Markdown 表格及有序/无序/嵌套列表 | 表格渲染为真实表格，表头/表体、边框、背景正常且行不拆分；有序、无序与嵌套列表的 marker 与缩进正确。 |
| 富文本拖选与标记 | 拖选跨加粗/斜体等 inline runs 的段落，点击浮窗「标记」；再在表格单元格内拖选并点「标记」 | 跨 inline runs 拖选出现划词浮窗，点「标记」后多个 `<mark>` 均显示黄色高亮且可点击编辑。表格单元格内拖选并标记**最初未显示高亮**；该问题已由后续修复（`MarkedText`/`renderRows`）解决并新增/通过 SSR 回归测试，**尚未再次在真实 DSH 桌面端复验**。 |

**本轮验收边界**：EPUB 正文的图片提取/显示与 MathML 富文本渲染目前仅由自动化测试覆盖（解析、资产存储/路由、白名单与 SSR 渲染），尚未在真实 DSH 中单独导入 EPUB 实测。真实桌面端未逐项走查的边界还包括：浅色主题观感、图片加载失败 alt、非法 TeX 回退、宽表格横纵滚动、跨块/原子节点拖选端点，以及表格单元格标记修复后的再次实机复验。

### 2.2 固定版式 PDF 桌面端验收（2026-12-24 PDF 轮次，历史；当时发送页面图片，当前已改为仅元数据）

以下均在 Windows DSH Desktop `0.3.0-rc.2` 的真实桌面会话中通过 DSH Reader 完成。测试使用用户提供的 3 个本机 PDF（文件未复制进仓库，验证后已从书库删除；`books/*.source.pdf` 仅在本机 DSH 数据目录中短暂存在）：

1. 文字版论文（2.9 MB，13 页，无内置目录；用户本机文件）；
2. CamScanner 扫描版试题（57.7 MB，82 页）；
3. Pad 版指南（2.2 MB，345 页，148 个内置目录项）。

| 验收项 | 操作 | 观察 / 证据 |
| --- | --- | --- |
| 插件重载 | 通过 DSH 插件管理器重载当前构建 | `application: applied`。 |
| 流式导入 3 本 PDF 并复制原文件 | 在 DSH Reader 中通过原生文件对话框分别选择上述 3 个 `.pdf` | 3 本全部成功导入并复制原 PDF（含 57.7 MB 扫描件）；书库显示 PDF 书与页数；指南显示 PDF 标题/作者、345 页与 148 个目录项。 |
| PDF 渲染与默认缩放 | 打开论文，观察标题页 | 默认适应宽度约 **196%**；单页 canvas 显示标题页；无选区/高亮/引用工具栏；没有文本层/DOM 文本。 |
| 扫描版渲染 | 打开 57.7 MB 扫描 PDF，查看第 1、2 页 | 第 1、2 页正常渲染（扫描页无文本层不影响显示）。 |
| PDF 大纲展示 | 打开 345 页指南，查看左侧目录 | 显示 148 个目录项与页码（仅展示/结构验证；**未点击大纲条目做跳转实测**）。 |
| 手动 AI 页面图片共读 | 在 Reader 中新建临时绑定会话，对论文第 1 页发送“请描述当前这一页的论文标题，并说明这是第几页。” | 会话运行完成后回答“当前页是《12---王安然》的第 1 页（共 13 页）……论文标题是：基于超图双重注意力机制的多模态谣言检测模型”；证明渲染出的**页面图片**真正到达视觉模型（不是 UI 截图，也不是 PDF 文本抽取）。 |
| PDF 同步发图（文字版） | 切到同步模式，点击下一页（论文第 1→2 页） | 出现“上一页同步：第 2 页 · 已发送”“已同步 · 第 2 / 13 页”；AI 回复第二页的方法/背景内容。 |
| PDF 同步发图（扫描版） | 切到同步模式，点击下一页（扫描 PDF 第 1→2 页） | 出现“上一页同步：第 2 页 · 已发送”（未等待扫描页完整回复）。 |
| 验证期间的误操作 | 在 Reader 外点击到 DSH 顶栏“新建会话” | 产生了一个空白 DSH 对话页；不影响 Reader 的 PDF 验证（如实记录）。 |
| 清理 | 删除 3 本临时 PDF；解除绑定并切回静默 | 3 本临时 PDF 均已删除，书库恢复 2 本原书（《共读的边界》《在页边思考》），原书《共读的边界》恢复到第 9 / 12 页；Reader 已解除绑定并切回静默。新创建的临时 DSH 会话“描述PDF第一页的论文标题”仍存在（**未删除**），误触新建的空白 DSH 对话页也仍在 DSH 中；没有删除任何用户原有数据。 |
| 截图与隐私 | 截图前隐藏 DSH 左侧边栏（含工作区列表与左下角手机号）；未保存/提交截图 | 本轮未保存或提交任何截图；测试 PDF 的原文件副本已随删除从书库清理，未提交进仓库。 |

**PDF 轮次未在真实 DSH 中验证的边界（不得声称为已实机覆盖）：**

- 绑定模型**不支持图片**时真实 UI 的拒绝提示路径（仅单测 mock 覆盖 `image-unsupported` 映射与手动/同步错误处理）；
- **加密 PDF** 在真实导入 UI 中的拒绝路径（Host 单测用 RC4 夹具覆盖需要密码与仅所有者密码两种情况）；
- **超大文件**（远超 57.7 MB）、极慢网络、上传中断/取消、存储失败的逐项实机操作（取消/回滚由 Host/Client 单测覆盖）；
- 页面**渲染失败**提示与重试、损坏 PDF 导入失败的实机界面；
- 卡片**拖拽**导入、缩放/旋转/拖拽平移/重置 100%/适应宽度按钮在真实 DSH 中的逐项操作（缩放/旋转/翻页由 **headless Edge smoke** 覆盖；真实 DSH 只验证了导入、渲染、手动发图、同步发图与 TOC 展示）；
- 在真实 UI 中**点击 PDF 大纲条目跳转**（仅展示与自动化覆盖 `reader_goto`/Toc 组件；未做真实点击）；
- 浅色主题下 PDF 界面与页面观感、真实触屏输入、窄窗/移动宽度；
- PDF **外部链接/表单/JavaScript 禁用**的真实文件验证（未构造带链接/表单/JS 的 PDF；`enableXfa:false`、无交互 DOM 与不执行链接由实现与单测保证）；
- PDF.js **worker 是否真正以模块 worker 运行**（而非 fake-worker 回退）以及控制台/Network 中 `/api/reader.pdfjs?path=worker.mjs` 的逐项检查（本轮只观察了页面渲染成功，未单独记录 worker 加载路径）；
- 极端 PDF 特性：需要 CMap 的 CJK 字体嵌入、WASM 解码器（JBIG2/JPEG2000/QCMS 等）的逐项真实文件覆盖（仅确认资源已构建/可服务；3 个测试 PDF 的渲染成功不证明每一种解码器都被覆盖）；
- 模型回答的准确性与不稳定性（只记录上述观察到的回答，不做逐字准确性保证）。

## 3. 独立 UX 评审与处理

按 `dsh-doc` 的交付前要求，另起只读 UX 评审子智能体，审阅了 5 张真实截图与 Client 源码。结论：无 P0 阻断/数据破坏；提出 4 个 P1 与 3 个 P2。

| 评审发现 | 处理 |
| --- | --- |
| 未绑定仍可选“同步”，界面宣称同步但 Host 不会发 | **已修**：未绑定时同步按钮禁用 + 明示“先绑定或新建”；顶栏只在 `mode=sync` 且有 session 时显示“同步共读中”；Host `bindSession(null)` 自动回到静默；新增 Host 测试覆盖，UI 真机复核通过 |
| 引用后焦点停在原处，继续按键可能误翻页；toast 文案过早 | **后续按最新反馈调整**：不再在引用成功后自动聚焦输入框或打开聊天抽屉（浮窗保持打开、选区保留，避免打断连续操作）；成功 toast 全部移除，失败错误提示保留 |
| DSH 普通会话把自动同步显示成拟用户长文 | **已修**：同步消息首行改为 `DSH Reader 自动同步 · 第 N / M 页`，正文保留但 footer 缩短且明确“自动发送、并非用户手写提问”；Client 同步卡兼容新旧格式 |
| 书库弹层缺焦点管理，删除确认默认聚焦破坏性按钮 | **已修**：打开聚焦首个操作、Tab 循环限制在对话框内、关闭还原触发按钮；删除确认 `autoFocus` 移到“取消”；真机确认焦点位于“导入书籍” |
| 窄屏引用后缺可见落点 | **部分保留**：顶栏聊天按钮显示待发送数量角标（宽/窄屏都可见）；最新反馈要求操作后浮窗不自动关闭，因此引用不再自动打开聊天抽屉 |
| 每次操作后底部成功提示频繁、浮窗自动关闭 | **已修（最新反馈）**：移除所有成功类 toast（复制/标记/引用/改色/删除标记/新建会话/删除书/导入成功），错误与必要信息提示保留；划词浮窗不再在复制、标记、引用后隐藏或清除选区，高亮编辑面板改色后保持打开。关闭条件为外部点击、Escape、滚动、resize、翻页/切书、打开书库或窄屏抽屉；删除标记后因目标不存在而收起编辑面板 |
| 右栏辅助字偏小、会话短码 `session-…` 无信息 | **已修**：辅助说明 11→12px，`lastSync` 11.5px；移除页眉与输入区短码展示，改为有信息量的说明；未绑定说明用 warn 色 |
| 最终验收时发现：同步消息/回答到达而聊天曾被滚动后，新同步卡可能停在折叠线以下 | **已修**：滚动跟随逻辑忽略程序化滚动的中间帧；新的用户/同步消息强制回到底部，后续回答继续跟随。最终构建实测第 2→3 页同步时，`已同步 · 第 3 / 12 页` 卡与回答自动出现在视野内 |
| 书库留白多、卡片无进度/当前标记 | **未在 0.1.0 处理**，记录为后续迭代（需要把当前书进度/active 标记传入 Library；不影响主流程） |

## 4. 尚未实测 / 明确边界

- **浅色主题**：界面 CSS 只使用 DSH 语义 token 与派生色（卫生测试只放行固定的五色高亮色板）；本次真实桌面验收仅在深色主题下进行，未切换浅色主题逐屏复核高对比度（PDF 深色外围 + 白底页面、PDF 工具栏/目录在浅色主题下也未实机走查）。
- **英文界面**：英文词典键与占位符完整性由单测覆盖，未在真实界面逐屏走查英文文案长度。
- **窄屏/移动宽度与触屏**：CSS 以 ResizeObserver + 容器查询做 <1100 / <860 退化，单测检查断点存在；未在真实窄窗口/触屏上逐项操作（浮窗在窄屏下保持打开的效果未窄屏实测；PDF 的拖拽平移只覆盖鼠标 pointer，不支持触屏手势）。
- **其他 DSH 平台**：仅 Windows DSH Desktop `0.3.0-rc.2` 实测；macOS/Linux/Web 未运行。Host 仅用 `node:path`/`os.homedir()` 等跨平台 API 与 DSH 服务。
- **富文本实机验收（2026-12-24 轮次）**：已在真实 DSH 桌面端完成 §2.1 列出的 **Markdown 正文** 深色主题验收；**EPUB 富文本（图片提取/显示、MathML）仅由自动化测试覆盖，未在真实 DSH 中单独导入 EPUB 实测**。真实桌面端未逐项走查：浅色主题观感、图片加载失败 alt、非法 TeX 回退、宽表格横纵滚动、跨块/原子节点拖选端点；`dom-selection.ts` 的真实 DOM Range 拖选仍无浏览器级自动测试。表格单元格内标记高亮的修复目前仅由 SSR 回归测试验证，尚未再次实机复验。
- **PDF 实机验收（2026-12-24 PDF 轮次，历史）**：已完成 §2.2 列出的 3 本真实 PDF 的流式导入/渲染/大纲展示（仅展示，未点击跳转）、当时的手动页面图片提问与同步发图，以及清理。**当前版本已改为 PDF 消息仅发送页码元数据、不发送页面图片或正文，本轮的页面图片路径不代表当前行为；2026-12-26 轮次未重新做真实桌面验收。** 历史未覆盖边界包括加密 PDF 真实界面拒绝、超大文件/极慢网络/请求取消/存储失败的实机操作、页面渲染失败与重试/坏文件导入 UI、卡片拖拽、缩放/旋转/拖拽平移按钮、PDF 大纲点击跳转、浅色主题、真实触屏、PDF 外链/表单/JS 禁用、PDF.js 真实 worker 与 fake-worker 回退检查、CMap/WASM 极端 PDF 的逐项验证。列表详见 §2.2。**以上未覆盖项不得写成“已实机验收”。**
- **PDF 依赖与模型能力**：当前 PDF 消息只发送页码等元数据，**不需要绑定会话的模型支持图片输入**；PDF 页面图片不在 Reader 消息/同步路径中生成或发送。PDF 页文本层只由 `reader_read_page` 按需调用 PDF.js legacy 的 `getTextContent` 提取（不做 OCR；扫描页返回空文本）；真实复杂排版/多栏/中文编码/扫描 PDF 的文本层提取质量本轮未做真实桌面复验。`pdfjs-dist` 作为 Host external 依赖，安装/解压发布包后必须能用 Node 解析 `pdfjs-dist/legacy/build/pdf.mjs`（README/CONTRIBUTING 已注明）；未在无 `node_modules` 的裸 DSH 安装环境单独复验。最终 tarball 未在本轮复验中生成（由主代理打包）。
- **PDF 资源与体积**：`dist/pdfjs/` 4471.9 KiB（worker 1242.1 KiB、168 CMaps 1138.3 KiB、14 字体 756.2 KiB、7 WASM/JS 1335.3 KiB），Client 1997.2 KiB / Host 2991.1 KiB；发布包预期随 `dist/` 携带这些资源，最终 tarball 大小以打包结果为准。升级 PDF.js 必须重新构建、校验并重跑第三方声明与真实 DSH 验证。
- **EPUB/Markdown 富文本边界**：EPUB 支持正文引用的 `<img>`、SVG `<image>`、`<picture>` 内 `<img>` 与 data URI 图片、MathML；不抓取 CSS 背景图、`srcset`、外部 URL，不渲染内联 SVG 矢量/Canvas，不保证 EPUB CSS/字体、固定版式 EPUB、漫画/扫描件、DRM 或复杂脚本（竖排/RTL）。Markdown 图片仅支持 `data:image/...`（外链/相对路径降级文本），任务列表、脚注与原始 HTML 不做富样式。单图超过 16 MB 或整书累计超过 64 MB 的图片跳过并保留 alt/题注。见 README 已知限制。
- **公式与客户端体积**：`temml@0.14.1` 内联进 Client；不保证 Temml 覆盖所有 TeX 宏，解析失败回退源码，不保证与印刷排版逐像素一致。
- **聊天/助手 Markdown**：仍由独立的轻量渲染器显示，不在书籍正文富文本范围内；聊天回复中的图片、公式、表格不会按书籍正文的富文本方式渲染；Reader 侧栏只显示已提交文本/工具行。
- **同步提示在 DSH 普通会话中的原始文本**：DSH 普通会话仍按普通用户消息展示自动同步的脚手架文本（EPUB/Markdown 为页码元数据 + 读取提示；PDF 为页码等元数据）；阅读器侧栏用紧凑同步卡与 `<details>` 收敛，DSH 普通会话的脚手架文本已标明自动来源但未压缩成附件/结构化消息。
- **浅色主题下的高亮色板**：五种标记色使用固定色板而非主题 token，深色主题已实机确认五色可辨；浅色主题的实际观感尚未逐屏验收（界面其余颜色仍只来自 DSH 语义 token）。
- **多 Reader 窗口/多用户并发**：同一 Host 进程内使用串行队列，多个窗口共享同一阅读状态；跨进程同时写不保证合并。
- **模型耗时/队列**：同步模式快速连续翻页会把多条页面元数据同步（EPUB/Markdown 还会各自触发页面读取工具）排入真实会话队列；测试了单次及失败场景，未做自动合并/节流。
- **旧会话中的历史系统提示**：此前版本已收到的阅读上下文保存在旧会话日志中，重载/升级时 DSH 会由 section 生命周期追加一次撤销提示；历史日志不会被改写，新会话不再收到系统提示注入。
- **测试痕迹**：PDF 轮次后 DSH 中仍保留临时会话“描述PDF第一页的论文标题”和验证期间误触新建的空白对话页；3 本测试 PDF 已删除，书库恢复 2 本原书，《共读的边界》恢复第 9 / 12 页；未保存/提交任何截图。
