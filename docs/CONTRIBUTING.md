# 参与贡献

感谢你愿意改进 DSH Reader！这是一个 MIT 许可的开源项目，欢迎 issue、文档、测试、跨平台验证与新功能。

## 开发环境

- Node.js ≥ 22.18（开发用 24）；
- pnpm 或 npm；
- Windows 上的 DeepSeek Harness Desktop `0.3.0-rc.2` 用于真实集成测试。

```powershell
pnpm install
pnpm verify
```

`pnpm verify` 依次执行：esbuild 构建 Host/Client 并复制 PDF.js 资源到 `dist/pdfjs/` → TypeScript 类型检查 → 全部单元测试 → 包结构与模块加载校验。

只跑某一层：

```powershell
pnpm build
pnpm test:core
pnpm test:host
pnpm test:client
```

富文本、资产与 PDF 相关的聚焦测试（提交前至少跑一次）：

```powershell
node node_modules/tsx/dist/cli.mjs --test tests/core/rich.test.ts tests/core/markdown.test.ts tests/core/epub.test.ts tests/host/assets.test.ts tests/host/pdf.test.ts tests/host/pdf-ai.test.ts tests/client/rich.test.ts tests/client/pdf.test.ts tests/client/pdf-ui.test.ts tests/client/pdf-sharing.test.ts tests/client/selection.test.ts
```

交付前最终验证按以下顺序执行（不要运行 `pack-release.mjs`，打包由发布流程/主代理单独负责）：

```powershell
node node_modules/typescript/bin/tsc --noEmit
node scripts/build.mjs
node node_modules/tsx/dist/cli.mjs --test "tests/**/*.test.ts"
node scripts/verify-package.mjs
```

依赖变化后还要运行 `node scripts/make-notices.mjs` 重新生成 `THIRD_PARTY_NOTICES.md`，并把实际测试数量、`node scripts/build.mjs` 输出的 Host/Client/`dist/pdfjs` 大小同步到验证文档与 README。**不要写死未最终打包验证的 tarball 大小**。

## 目录所有权建议

- `src/shared/contracts.ts` 是跨层契约：改动前先想清楚是否真的必要；改动后同步核心、Host、Client、测试与文档。PDF 相关类型（`PdfMetadata`、`PdfOutlineEntry`、`PdfPageImage`）、上限（`PDF_LIMITS`、`READER_LIMITS.maxPageImageBytes`/`maxPageImageNameChars`）与路由常量（`READER_PDF_PATH`、`READER_PDFJS_PATH`、`READER_IMPORT_PDF_PATH`）都在这里。
- `src/core` 保持纯 TypeScript：不要引入 DOM、Electron、DSH 或网络依赖；位置范围以 `Chapter.text` 的 UTF-16 偏移为准。固定版式 PDF 不经 `src/core` 解析，不要为了 PDF 在 core 中引入 PDF.js 或 DOM 依赖。
- `src/host` 不直接 import `@deepseek-ai/*` 运行时包；通过 `ctx`（`sessionController`、`tools`、`connection.fetch`）访问 DSH。真实 API 形状集中在 `session-bridge.ts`。
- `src/client` 只 external `react`；不要 import DSH 内部客户端 UI 包，不要修改其它插件 DOM。颜色只用 `--dsw-alias-*` / `--dsw-specific-*` token 及其 `color-mix` 派生。PDF 页面本身用白底 canvas，不能用 `dangerouslySetInnerHTML` 或把 PDF 文本/HTML 注入 DOM（`tests/client/hygiene.test.ts` 允许 `pdfjs-dist` 的静态/动态导入，但仍禁止 `innerHTML`/`dangerouslySetInnerHTML`）。

## 富文本与图片资产契约

- **两种文本不变量**：`ChapterBlock.inline` 非空时，各项 `text` 的拼接必须严格等于 `block.text`；所有页继续满足 `Page.text === chapter.text.slice(startOffset, endOffset)`。解析新块或调整空白折叠后，要同时断言这两条不变量（见 `tests/core/rich.test.ts` 与 `tests/core/markdown.test.ts`）。
- **资产不进 Book JSON**：`Book.assets` 只存 `BookAsset` 元数据（`id`/`mediaType`/`bytes`/尺寸/可选 sha256）；二进制只通过 `ExtractedAsset.data` 交给 Host `store.putAssets` 写到 `books/<bookId>.assets/<assetId>`。不要把 base64/data URI 或字节数组塞进 `Book`、`BookSummary` 或 RPC 返回；`deleteBook` 与失败的导入必须清理资产目录/未提交文件。
- **不抓取远程图片**：核心解析不得发起任何网络请求。EPUB 只提取正文实际引用的归档内受支持图片（`<img>`、SVG `<image>`、`<picture>` 内的 `<img>`、图片 data URI）；Markdown 只接受 `data:image/...`。CSS 背景图、`srcset` 候选、外部 URL、相对路径都不抓取，不能解析的图片降级为 alt 或文本链接样式。单张超过 16 MB 或整书累计超过 64 MB 时跳过并保留 alt/题注，不要改成抛错中断导入。
- **图片路由安全**：`GET/HEAD /api/reader.asset?bookId=&assetId=` 只能把查询值当作不透明 id，经 `isValidBookId`/`isValidAssetId` 校验并由 `ReaderService.getAsset` 查询；不得把查询值或任意请求路径直接传给文件系统 API。只返回白名单图片 MIME（`image/png`、`image/jpeg`、`image/gif`、`image/webp`、`image/svg+xml`），未知/畸形/穿越/非图片一律 404。所有响应带 `X-Content-Type-Options: nosniff` 与 `Content-Security-Policy: sandbox; default-src 'none'`；成功带 `Cache-Control: private, max-age=31536000, immutable`，错误带 `no-store`；`HEAD` 无 body，其他方法 405。改动时同步扩展 `tests/host/assets.test.ts` 与 `tests/host/index.test.ts`。
- **公式与 Temml**：客户端通过 `temml@0.14.1`（MIT，已打进 `dist/client.js`，不要改为 external）把 TeX 转成 MathML；只允许用 Temml 的内部树构建接口并以 `trust:false` 运行，再按 `MathNode.tsx` 的白名单递归生成 React 元素，禁止 `dangerouslySetInnerHTML` 或拼接 HTML 字符串。任何解析/转换失败必须回退到源码 `<code>`；新增 MathML 标签/属性/样式键前先评估安全影响并补白名单测试。EPUB 的 MathML 在核心由 `sanitizeMathDom` 清洗（剥离 annotation/annotation-xml），客户端再过滤一次。
- **选区与偏移**：`RichText.tsx` 的每个文本叶子与原子节点（行内/块级公式、图片）必须带正确的 `data-chapter-start/end`（绝对 chapter 偏移）；`dom-selection.ts` 依赖这些属性把 DOM Range 映射回 chapter 坐标。没有这些属性的旧块/旧 DOM 必须继续走纯文本切片回退。新增块类型或改变分页原子块时，要补 `tests/client/rich.test.ts` 与选区映射测试；表格单元格只有在能与 `block.text` 精确对齐时才贴偏移。
- **依赖、体积与声明**：`temml@0.14.1`（MIT）与 `pdfjs-dist@6.5.438`（Apache-2.0）是 production dependency。PDF 轮次构建为 `dist/index.js` **2991.1 KiB**、`dist/client.js` **1997.2 KiB**（含 Temml 与懒加载内联的 PDF.js 浏览器构建）、`dist/pdfjs/` **4471.9 KiB**（worker 1242.1 KiB、168 CMaps 1138.3 KiB、14 字体 756.2 KiB、7 WASM/JS 1335.3 KiB）；富文本轮次的历史基线为 Host 2936.7 KiB / Client 786.0 KiB。`THIRD_PARTY_NOTICES.md` 必须由 `node scripts/make-notices.mjs` 重新生成（当前覆盖 **24 个生产依赖**、130.5 KiB，含 `pdfjs-dist 6.5.438` 及其 CMap/标准字体/WASM 声明），不要手写许可证文本。`react` 仍是 Client 唯一运行时 `require`。
- **聊天渲染器不在范围内**：书籍正文的 rich 解析/渲染在 `src/core` 与 `RichText.tsx`/`ReaderPage.tsx`/`MathNode.tsx`；聊天/助手回复仍使用独立的 `src/client/markdown.ts` + `MarkdownText.tsx` 轻量安全渲染器。不要把两者混用或扩大约束到未要求的聊天富文本。

## 固定版式 PDF 契约与约束

- **只做固定版式阅读**：PDF 不重排、不 OCR、不依赖/构建文本层，不支持选区、复制文本、高亮、引用或文本搜索；**不要为 PDF 添加文本抽取并交给模型/工具的路径**。PDF 的 `Book` 必须保持 `format: 'pdf'`、`chapters: []`、`pages: []`、`toc: []`、`totalChars: 0`，只有 `pdf: { pageCount, outline, outlineTruncated? }`；PDF 字节绝不进 Book JSON/`state.json`/RPC 返回，只存 `books/<bookId>.source.pdf`。
- **依赖与构建**：
  - `pdfjs-dist` 固定在 `package.json`/lockfile 中（当前 `6.5.438`，Apache-2.0），不得放宽为任意版本或改换 CDN。
  - Host 构建将 `pdfjs-dist` 与 `pdfjs-dist/*` 保持 **external**（`scripts/build.mjs`），Node 端只 dynamic import `pdfjs-dist/legacy/build/pdf.mjs`；不要把浏览器 build（`build/pdf.mjs`）打进 Host，也不要将 legacy build 打进 Client。
  - Client 以动态 `import('pdfjs-dist/build/pdf.mjs')` 懒加载并把 `GlobalWorkerOptions.workerSrc` 指向 `/api/reader.pdfjs?path=worker.mjs`；PDF.js 浏览器构建可内联进 `dist/client.js`，但 **worker、CMaps、standard fonts、WASM 不打包进 client**，必须由 `scripts/build.mjs` 从 `node_modules/pdfjs-dist` 复制到 `dist/pdfjs/`（`worker.mjs`、`cmaps/*.bcmap`、`standard_fonts/*.(pfb|ttf|otf|ttc)`、`wasm/*.(wasm|js)`）。任一目录为空/缺失构建应失败；`verify-package.mjs` 与 `pack-release.mjs` 都要继续校验这些资源存在。
  - 升级 `pdfjs-dist` 时：更新依赖与锁文件 → 重新构建 → `verify-package` → `make-notices` → 在真实 DSH 中重验页面渲染（含扫描页/CMap/标准字体/BigInt WASM 解码等路径）、页面图片共读与同步、worker 加载路径；不要只凭单测升级。
- **Worker 与 CSP/安全边界**：
  - worker 与所有 PDF.js 静态资源必须同源、经 Host exact 路由提供；不要用 `blob:`/`data:` URL 或内联脚本启动 worker，否则容易被宿主 CSP 或 `verify-package` 的静态检查/真实 DSH 环境破坏。`cache-control` 必须是 `private, no-cache`（URL 稳定，不能 immutable 导致旧 worker 配新 API）。
  - `GET/HEAD /api/reader.pdfjs?path=` 是 **exact query 路由**：DSH `connection.fetch` 只匹配精确 pathname，**不能**把资源写成 `/api/reader.pdfjs/worker.mjs` 这样的路径前缀，也不要试图通过 `?path=../…` 或子目录逃离 `dist/pdfjs`。只允许 `worker.mjs`、`cmaps/`、`standard_fonts/`、`wasm/` 下的单段白名单文件名（见 `isAllowedPdfjsPath`）；任何新增资源类型先扩展白名单、MIME 映射和测试。
  - 继续对所有响应发送 `X-Content-Type-Options: nosniff`；JS/WASM 的 MIME（`text/javascript; charset=utf-8` / `application/wasm`）必须正确，否则模块 worker 或 `WebAssembly.instantiateStreaming` 会失败。PDF.js 资源路由不套用图片资产的 `sandbox` CSP（worker 需要执行 JS），但也不得返回用户可控的 HTML 或把 PDF 字节当文档/脚本返回；PDF 源文件路由固定 `Content-Type: application/pdf` + `nosniff`，浏览器以 Range fetch 读取字节而非在 DSH 页面内导航打开。
  - PDF.js 以 `enableXfa: false` 运行；PDF 表单/XFA、JavaScript、外部链接不执行、不跟随。不要添加打开 PDF 内嵌链接、提交表单、把页面渲染成可交互 DOM 的功能；保持 canvas 渲染、无文本层。若调整 `isEvalSupported` 等选项，需评估宿主 CSP 与安全影响并在真实 DSH 验证。
  - 不要在日志/错误响应中暴露本地文件路径；PDF.js 的错误消息只能作为受控诊断文本。
- **流式上传与无大小上限**：`POST /api/reader.import-pdf?filename=` 的 `ReaderFetchRoute` 必须保持 `requestBody: 'streaming'`；client 直接把 `File` 作为 `fetch` body（`importPdfFile`），不得改回 base64 RPC 或加客户端大小检查。Host `importPdf` 必须逐块写入 `books/.import-*.pdf.tmp`（带背压，不缓冲整文件），只在前 1024 字节内检查 `%PDF-`；**不要为 PDF 引入产品层文件大小上限**（旧的 64 MiB `maxImportBytes` 只属于 EPUB/Markdown base64 RPC）。无论成功、解析失败、加密、流错误还是请求 abort，都必须删除临时文件/未提交 Book 且不改变 `state.json`；成功时先原子移动到 `source.pdf` 再写小 Book JSON 与状态。`filename` 查询参数只取 basename 且必须 `.pdf`；上传体积用流式读取，不能用 `Content-Length` 拒绝。
- **元数据解析（`pdf-meta.ts`）**：只调用 `getMetadata`/`getOutline`/`getPermissions`/`getPageIndex` 等元数据 API；通过 `PDFDataRangeTransport` 从临时文件按需读（不要把整个上传再作为 Uint8Array 传入）；不渲染、不加载 XFA、不启用脚本、不提供密码。`PasswordException` 或 `getPermissions() !== null`（含仅所有者密码）都必须映射为 `pdf-encrypted`，其他解析失败为 `pdf-invalid`。大纲遵守 `PDF_LIMITS`（2000 项/10 层/标题 300 字符/书名 500/作者 300），不可解析目标 `pageIndex: -1`，损坏大纲不应阻止打开；`finally` 中销毁 loading task、abort transport 并关闭文件句柄。
- **PDF 源文件路由（`pdf-range.ts` / `routes.ts`）**：`GET/HEAD /api/reader.pdf?bookId=` 只服务 `state.books` 中登记且 `format === 'pdf'` 的 id（`isValidBookId` 校验），打开 `books/<bookId>.source.pdf`；不得将 `bookId` 直接拼路径。Range 解析只支持单范围 `bytes=start-end` / `bytes=start-` / `bytes=-n`：无 Range 返回整文件 200，`HEAD` 同头无 body，整文件/范围都从磁盘流式返回（不把整文件读进内存）；206 带 `Content-Range`/`Content-Length`；多范围、非 bytes、畸形或不可满足 Range 返回 416 `Content-Range: bytes */<size>` 与 `Accept-Ranges: bytes`（不是 400/200）；未知/非 PDF/缺失文件 404，非 GET/HEAD 405 + `Allow: GET, HEAD`，其它 I/O 错误 500 且不泄漏路径。扩展时同步 `tests/host/pdf.test.ts`。
- **`pageImage` 契约（Host 是信任边界）**：`PdfPageImage = { mediaType: 'image/jpeg' | 'image/png', data: string, name?: string, width?: number, height?: number }`，`data` 为不带 `data:` 前缀的裸 base64。Host 必须用 `validatePdfPageImage` 校验：去空白后合法 base64、解码估算 ≤ `READER_LIMITS.maxPageImageBytes`（**16 MiB**）、媒体类型仅 JPEG/PNG、`name` 非空 ≤ **120** 字符且不得为路径或含 `\`/`/`/`:`/控制字符、可选 `width`/`height` 为 1–100000 的整数；错误抛 `invalid-image`，不得发送任何降级内容。客户端分享默认由 `src/client/pdf-sharing.ts` 提供 **2000 px 长边、JPEG 质量 0.88**（`PDF_PAGE_IMAGE_MAX_LONG_EDGE`/`PDF_PAGE_IMAGE_QUALITY`）；`src/client/pdf.ts` 的通用离屏渲染默认是 1600 px、质量 0.86（`PDF_DEFAULT_IMAGE_MAX_LONG_EDGE`/`PDF_DEFAULT_IMAGE_QUALITY`），测试与文档里不要混淆。离屏 canvas 从 PDF 文档重新渲染（不是 UI 截图），有 32,000,000 像素预算与 8192 长边上限；页面切换/换书时渲染结果必须作废。
- **PDF 手动提问**：`ReaderApp.handleSend` 必须用 `buildPdfQuestionRequest` 渲染**当前页**并只发送 `{text, pageImage}`（无 `referenceIds`、无页面文本）；渲染未就绪/失败时返回 `false`、保留输入文字并提示，**绝不退化为纯文本**。Host `sendMessage` 对 PDF 必须要求 `pageImage`（缺图 `pdf-image-required`），忽略待发送引用与 `referenceIds`，用 `buildPdfChatPrompt`（只含书名/页码与“附带页面图片、不发送正文文本”说明）调用 `bridge.sendPrompt(sessionId, prompt, pageImage)`；发送失败不消费引用，`image-unsupported`/`attachment-invalid` 原样透出错误码，其他映射 `send-failed`。
- **PDF 同步**：只允许 `format==='pdf' && mode==='sync' && sessionId!=null && reason==='next' && target===old+1 && 0<=target<pageCount` 时由客户端在翻页前渲染**目标页**并把 `pageImage` 附到 `page` RPC（`shouldRenderPdfSyncPageImage`/`buildPdfSyncPageRequest`）；上一页、跳转、目录、打开书、Agent `reader_turn_page`、未绑定、静默模式都不渲染/不发图。图片渲染失败时仍发不带 `pageImage` 的普通 `page` 请求（页码照常前进）；Host 的同步分支先持久化新页码，再校验/发送 `buildPdfSyncPrompt` + 图片；缺图/校验失败/发送失败记录 `lastSync = {pageIndex, at, status:'failed', message(≤500 字符)}` 且**不回滚页码、不发送纯文本**，成功记录 `status:'sent'`。EPUB/Markdown 忽略误传的 `pageImage`，行为不变。`reader_turn_page` 永远不发图。
- **模型能力与错误映射**：`SessionBridge.sendPrompt(sessionId, text, image?)` 的 DSH `content` 顺序固定为 `[{type:'text', text}, {type:'image', mediaType, data, name?}]`；`data` 是裸 base64。图片相关 prompt 失败时，消息/原因/错误码含 `MODEL_DOES_NOT_SUPPORT_IMAGES` 或英文/中文“模型不支持图片”模式 → `SessionPromptError('image-unsupported', IMAGE_UNSUPPORTED_MESSAGE)`（消息“当前绑定会话的模型不支持图片输入，请先在 DSH 中切换到支持图片的模型。”）；否则含 `session/attachment-invalid`/`attachment-invalid` → `attachment-invalid` 并保留原详情；其他错误原样保留。手动 RPC 返回 `image-unsupported`/`attachment-invalid`，同步写入 `lastSync.message`。不要只按单一英文文案匹配；不要静默吞掉错误或改写为纯文本。
- **Agent 工具约束**：`reader_get_state`/`reader_list_books`/`reader_get_toc`/`reader_goto`/`reader_turn_page` 支持 PDF；`reader_read_page`/`reader_read_chapter`/`reader_search`/`reader_get_context` 对 PDF 必须抛 `pdf-no-text`；`reader_list_annotations` 对 PDF 返回空数组；`reader_goto` 仅 `pageIndex`/`tocId`（`chapterIndex`/`offset` 抛 `pdf-no-text`，未解析大纲 `location-invalid`）；工具不返回图片/base64/资产 URL，也没有 PDF 文本抽取或发图接口。所有工具导航绝不触发同步。改动前先读 `docs/AGENT-TOOLS.md` 并补 `tests/host/pdf-ai.test.ts`。
- **禁止提交真实 PDF/截图/个人数据**：测试夹具用代码生成的极小 PDF 或合成字节（`tests/host/pdf-helpers.ts` 等），不要提交来自用户的论文/试题/扫描件、`books/*.source.pdf`、`~/.dsh/reader` 数据、会话日志或含个人信息的截图；截图前必须隐藏 DSH 左侧边栏（工作区列表、手机号等）。验收真实 PDF 只在本机临时导入，完成后删除并恢复书库。

## 真实 DSH 验证要求（PDF 改动）

自动化通过后，涉及 PDF 的改动仍需在真实 Windows DSH Desktop 中安装或重载当前构建，并至少完成：

1. 重载插件后确认 `application: applied`；用原生文件对话框导入至少一本**文字版** PDF 与一本**大文件/扫描版** PDF（例如 >50 MB），确认流式上传、书库徽标、页数、标题/作者与内置大纲（如有）正确显示，原文件复制到 `books/<bookId>.source.pdf`。
2. 打开 PDF：确认默认适应宽度、单页 canvas；检查缩放/重置/适应宽度/旋转与拖拽平移（至少手动试关键按钮）；确认没有选区/高亮/引用工具栏或文本搜索。
3. 在 Reader 中新建临时绑定会话、绑定支持图片输入的模型，对某一页发送要求描述该页可见内容的问题，确认回答证明**页面图片**到达视觉模型（不是文本抽取/UI 截图）；再切到同步模式正常点下一页，确认 `上一页同步：第 N 页 · 已发送`/`已同步` 出现并收到基于目标页的回答。扫描/大 PDF 至少验证渲染与同步发送状态。
4. 验证清理：删除临时 PDF，确认书库/原书页码恢复，解除绑定并切回静默；如实记录仍未验证的边界（模型不支持图片的真实 UI 提示、加密 PDF 真实界面拒绝、大纲点击跳转、渲染失败、浅色主题、触屏、PDF 表单/外链/JS 禁用、worker 非 fake-worker 等），**未验证的不要写成已验证**；截图隐藏左侧边栏且不保存/提交含个人信息的截图。
5. 在 `docs/VERIFICATION.md` 记录真实结果、证据与未覆盖边界；验证完成前不要写“已实机验收”。

## 提交前检查清单

1. `pnpm verify` 通过（或按上述顺序运行 tsc/build/test/verify-package，并运行 `make-notices` 如依赖变化）。
2. 新增/改变行为有对应测试；涉及真实 DSH 会话/路由/工具/PDF 的改动，在 Windows DSH Desktop 中实际安装并验证。
3. 涉及富文本/图片/公式/选区的改动，自动化通过后仍需在真实 Windows DSH Desktop 中安装或重载当前构建，使用真实 EPUB 与 Markdown 验收：EPUB 图片正常显示且超限/失败回退 alt；Markdown data URI 图片显示、外链降级文本；行内/独立公式渲染、非法 TeX 回退源码；表格横纵滚动、列表层级、行内 marks；跨块及原子节点拖选后的复制/标记/引用偏移正确；旧书（无 `inline`/无 `assets`）打开与翻页正常。**验证完成前不要在 `docs/VERIFICATION.md` 中写成“已实机验收”。** 2026-12-24 富文本轮次已完成 Markdown 正文的真实 DSH 桌面端验收（见 `docs/VERIFICATION.md` §2.1）；EPUB 富文本仅自动化覆盖，表格单元格内标记修复仅 SSR 回归覆盖，后续改动仍应在真实 DSH 中补验未覆盖项。PDF 轮次的实机验收范围与边界见 `docs/VERIFICATION.md` §2.2。
4. 不提交 `node_modules/`、`release/`、本机绝对路径、`~/.dsh` 下的数据、真实 PDF/书籍/账号内容或截图。`dist/` 的提交策略遵循发布流程（构建产物由 `node scripts/build.mjs` 重新生成，`dist/pdfjs/` 是运行所需资源，需随包/安装目录提供）。
5. 涉及 UI 的改动，检查明暗主题、窄窗口、键盘操作与文案本地化。
6. 不输出幻觉功能：更新 `README`/`README.en.md`、`docs/AGENT-TOOLS.md`、`docs/ARCHITECTURE.md` 与 `CHANGELOG.md` 中受影响的描述与限制；依赖变化后更新 `THIRD_PARTY_NOTICES.md` 与 `locale/*.json`。

## 调试真实插件

- 修改源码后运行 `pnpm build`；如果已在 DSH 中安装本地目录，可在 DSH 插件管理器对本插件行重新启用/重载（或重启 DSH Desktop）让新的 `dist/` 生效。PDF 相关改动还要确认 `dist/pdfjs/` 已由构建脚本刷新，插件目录能解析 `node_modules/pdfjs-dist/legacy/build/pdf.mjs`。
- 查看 DSH 开发者工具或 Host 日志：`connection.fetch` 路由、`tools.register` 在插件激活失败时会报告原因；优先检查 `package.json` 的 exports、`cordis.patch.yml` 名称、Host bundle 导出（`inject` / `apply`）与 Client 工厂返回的 plugin 形状。PDF 问题优先检查 `/api/reader.import-pdf` 响应、`/api/reader.pdf?bookId=` 的 Range 响应与 `/api/reader.pdfjs?path=worker.mjs` 是否 200、MIME 是否正确、worker 是否真正加载（控制台无 fake worker 回退警告）。
- 不要手工改写 DSH profile 的 `package.json` 或 `cordis.patch.yml`；通过 DSH 的插件管理机制安装/启停。
- 真实 DSH 源码可通过 DSH 的 `app.asar` 用 read 工具直接阅读；`scripts/peek-dsh.mjs` 是辅助查阅脚本。

## 设计新功能时的边界

- **位置优先**：引用、标记、同步上下文都应以书内稳定位置为基础，而不是依赖复制文本或屏幕像素。
- **会话意识**：任何“AI 对话”都必须落到真实 DSH 会话；不要引入旁路模型调用或私有聊天存储冒充会话。
- **省上下文**：工具与随消息发送的阅读上下文默认简洁、有界、可续读；避免把整章/全书自动塞进每次请求，也不向 DSH 系统提示注入阅读状态。PDF 页面图片是固定版式的必要媒介，但默认已限制为 2000 px JPEG，且只在用户提问/正常下一页同步时发送。
- **同步节制**：只有用户正常翻下一页才触发自动同步；其它导航（及 Agent 工具）不触发。新增触发入口时请补同步矩阵测试（含 PDF 无图/失败不降级纯文本）。
- **跨平台**：Host 用 `node:path`、`os.homedir()`、环境变量等跨平台 API；不要写 Windows 盘符或 shell 命令。UI 不假设固定像素窗口。

## 报告问题

请附：DSH 版本、操作系统、复现步骤、预期/实际行为、浏览器或 Host 日志中的错误（去掉个人路径/会话内容/书籍内容）。安全或隐私问题请避免在公开 issue 里附带真实书稿、PDF 页面图片或会话内容。
