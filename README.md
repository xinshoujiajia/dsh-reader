# 页间 · DSH Reader

> 在 DeepSeek Harness 里读书，也和你正在使用的 DSH 会话一起读。

DSH Reader 是一个开源的电子书阅读器，也是一个原生 DeepSeek Harness 插件。它在 DSH 主面板里提供三栏阅读空间：**左侧目录、中间正文、右侧 AI 共读**。右侧的对话不是另接一个聊天接口，而是绑定到一个真实的 DSH 会话——阅读器发出的消息、Agent 的回复、它调用的阅读工具，都写进这个会话的日志，也会出现在 DSH 的普通会话界面里。

支持 **EPUB（EPUB 2 NCX / EPUB 3 Nav）**、**Markdown** 与**固定版式 PDF**；EPUB/Markdown 正文支持内嵌图片、公式、表格、列表与行内排版。当前版本在 Windows + DSH Desktop `0.3.0-rc.2` 上开发与验证；客户端是纯 Web 技术，Host 只通过 DSH 服务交互，为后续适配 DSH 支持的其他平台保留了空间。

![DSH Reader 主界面：目录、正文与绑定真实 DSH 会话的 AI 共读侧边栏](assets/reader-main.png)

*真实运行截图（1920×1032，深色主题）：同步模式下，书页有位置标记高亮，右侧展示真实 DSH 会话里的工具调用与自动同步卡。PDF 阅读区为单页 canvas，没有供截图使用的 PDF 界面图。*

[English README](README.en.md) · [架构说明](docs/ARCHITECTURE.md) · [Agent 工具](docs/AGENT-TOOLS.md) · [参与贡献](docs/CONTRIBUTING.md) · [验证记录](docs/VERIFICATION.md)

## 为什么是“会话”，而不是 API

- **同一个 DSH 会话**：侧边栏顶部可以查看并切换 DSH 中真实存在的会话，也可以新建会话。Host 通过 `sessionController.prompt()` 把消息投入绑定会话的 Agent 收件箱，并通过该会话的真实日志渲染聊天记录。没有独立的模型密钥、没有旁路 LLM 调用。
- **阅读上下文随消息进入绑定会话**：阅读器不会向 DSH 系统提示注入阅读状态。只有在侧栏发消息时，当前书/页码等阅读元数据和待发送引用才随消息进入绑定会话；同步模式下正常翻页时，自动同步消息也只带这些元数据。EPUB/Markdown 的当前页正文不再重复塞进消息，Agent 按消息里的 `bookId` + `pageIndex` 调用 `reader_read_page` 按需读取。**PDF 同样只发送 `bookId`、`pageIndex`、书名、进度等页码元数据，不发送页面图片或正文**，也不再要求绑定模型支持图片输入。Agent 仍可调用 `reader_read_page({ bookId, pageIndex })` **按需读取 PDF 指定页的文本层**（PDF.js 文本抽取，不做 OCR；扫描页返回空文本与 `hasTextLayer:false`）；其他 PDF 工具提供页码/大纲/导航，不返回页面图片。
- **划词即位置（EPUB / Markdown）**：在正文里框选文字会出现浮窗：**复制**、**标记**、**引用**。“引用”不会把复制出来的文字当成上下文，而是把 `{bookId, chapterIndex, start, end}` 这样的位置范围送进侧边栏；发送时由 Host 重新从书里取出原文和前后文，再写进真实会话。这样 Agent 知道这句话确切来自哪里，也能继续读它前后文。PDF 固定在 canvas 上，不提供划词、标记、引用或文本搜索。
- **静默 / 同步两种模式**：
  - **静默**：模型只在你主动发消息时回复；翻页只更新阅读进度。
  - **同步**：当你**正常翻到下一页**（下一页按钮或下一页快捷键）时，Host 会把目标页的阅读元数据自动发送到绑定会话，让 Agent 跟着你读；EPUB/Markdown 发送 `bookId`、`pageIndex`、章节/进度等元数据并提示调用 `reader_read_page` 读取该页正文，PDF 只发送 `bookId`、`pageIndex`、书名、进度等页码元数据，不发送图片或正文。**跳转到指定页码、点击目录、打开书、Agent 跳转都不会触发**，上一页也不会触发。同步发送失败只记录失败，不回滚页码。

## 功能

- **书库**：通过文件选择或拖放导入 `.epub`、`.md`、`.markdown`、`.pdf`；书库网格、删除确认、当前阅读高亮；PDF 书显示 PDF 徽标与页数。
- **分页阅读（EPUB / Markdown）**：按段落与标点重排为约 840 字的页；块级图片、公式、表格作为原子块并以 `visualCost` 参与预算，同时保持 `Page.text === chapter.text.slice(startOffset, endOffset)`；目录跳转、指定页码跳转、键盘翻页、进度条；长段落按标点切分。
- **固定版式 PDF**：借助 `pdfjs-dist@6.5.438` 逐页在单个 `<canvas>` 上渲染，不重排、不做 OCR、渲染不依赖文本层。默认**适应宽度**，支持缩小/放大（25%–800%，1.25× 步进）、重置 100%、再次点击“适应宽度”、顺时针旋转 90°、放大后超出视口时鼠标拖拽平移；深色主题下工具栏与外围界面跟随 DSH，页面本身保持原始白底。左侧显示 PDF 内置大纲（嵌套层级、可定位的页码；空大纲/截断/未解析目标有明确提示）并支持页码跳转。**PDF 阅读界面不支持框选、高亮、引用或文本搜索**；Agent 可通过 `reader_read_page` 按需读取指定页的文本层。
- **PDF 导入与存储**：`.pdf` 以原始请求体流式 `POST` 到 Host，边收边写到临时文件，**不设产品层面的文件大小上限**，不经过 EPUB/Markdown 的 64 MB base64 RPC 上限；Host 只检查前 1024 字节内是否有 `%PDF-` 文件头，并让 PDF.js（Node legacy 构建）按需从临时文件读取元数据。导入成功后原始 PDF 原子移动到 `books/<bookId>.source.pdf`，Book JSON 只保存页数、标题/作者与有界大纲（最多 2000 项、10 层，条目/元数据文本有长度上限）；`chapters`、`pages`、`toc` 为空、`totalChars` 为 0。取消上传、非法/损坏文件会删除临时文件且不改动书库状态。**加密或受 DRM 保护的 PDF（包括只需所有者密码的 PDF）会被明确拒绝（`pdf-encrypted`）**。PDF 表单/XFA、JavaScript 与外部链接不执行、不跟随；不提供任何“打开外部链接”的入口。
- **目录**：EPUB 3 `nav`、EPUB 2 `NCX` 的嵌套层级解析；Markdown 按 H1/H2 分章并使用 H1–H3 组成目录；PDF 使用内置大纲，目录项在当前页附近高亮。
- **富文本正文（EPUB / Markdown）**：
  - **图片**：EPUB 提取正文实际引用的 PNG / JPEG / GIF / WebP / SVG（`<img>`、SVG `<image>`、`<picture>` 中的 `<img>` 与 `data:image/...`）；CSS 背景图、`srcset` 候选与外部 URL 不抓取。Markdown 仅提取 `data:image/...`；外链、相对路径与无效 data URI 降级为带链接样式的文本。单张超过 16 MB 或整书累计超过 64 MB 的图片跳过，并保留 alt/题注文本。
  - **公式**：Markdown 支持行内 `$...$` 与独立 `$$...$$`（代码围栏、行内代码、缩进代码中的 `$` 不解析，`\$` 转义）；EPUB 支持 MathML，优先以 `alttext` / TeX `annotation` 作为文本回退并剥离 annotation。客户端用 `temml@0.14.1` 将 TeX 转为 MathML，再按白名单生成 React 元素；解析失败回退源码 `<code>`。独立公式居中，超长可横向滚动。
  - **排版**：strong / emphasis / code / del / sup / sub 与非导航链接等行内 marks；有序、无序与嵌套列表的 marker/depth；`thead` / `tbody` 表格（横向与纵向滚动）；figure / figcaption、渲染尺寸与加载失败 alt 回退。旧版只含纯文本块的书籍仍可读取。
- **AI 共读侧边栏**：真实 DSH 会话选择/新建/打开；会话运行中状态；消息/工具调用记录；停止生成；模式切换与最近同步状态；引用区；建议提问。打开 PDF 时输入区提示“PDF：提问和同步只发送当前页码等阅读元数据，不附带页面图片或正文”。
- **PDF 元数据共读**：对 PDF 手动提问和自动同步都只发送 `bookId`、`pageIndex`、书名、总页数、进度等阅读元数据，不发送页面图片或正文；不再需要页面渲染成功，也不要求绑定模型支持图片输入。消息会提示 Agent 用 `reader_read_page({ bookId, pageIndex })` 按需读取该页文本层；工具不做 OCR、不返回页面图片，扫描页没有文本层时返回空文本并明确标记 `hasTextLayer:false`。
- **划词浮窗（EPUB / Markdown）**：复制、标记、引用到侧边栏；高亮与待发送引用写入本地状态，重启后仍保留。操作成功后浮窗**不会自动关闭**，可继续复制/标记/引用；点击外部、按 `Escape`、滚动或翻页时才收起。成功操作不弹底部提示，只有失败时才显示错误。PDF 下禁用选区、高亮与引用工具栏。
- **标记编辑（EPUB / Markdown）**：点击正文里已标记的句子会浮出小面板，可在 **黄 / 绿 / 蓝 / 粉 / 紫** 五种预设色之间切换，或直接**删除**该标记；改色成功后编辑面板保持打开，方便继续比较颜色；旧版本保存的无色标记会自动按黄色加载。不需要复杂取色器。
- **Agent 工具（10 个）**：`reader_get_state`、`reader_list_books`、`reader_get_toc`、`reader_read_chapter`、`reader_read_page`、`reader_get_context`、`reader_search`、`reader_goto`、`reader_turn_page`、`reader_list_annotations`。PDF 支持矩阵见 [docs/AGENT-TOOLS.md](docs/AGENT-TOOLS.md)。
- **明暗主题**：插件界面只使用 DSH 的语义化主题 token，自动跟随 DSH 明暗主题。
- **本地持久化**：书、PDF 原文件、图片资产、进度、模式、绑定会话、引用、高亮保存在 DSH 数据目录的 `reader/` 下；默认 `~/.dsh/reader`（Windows 为 `%USERPROFILE%\.dsh\reader`），可用环境变量 `DSH_READER_DATA_DIR` 覆盖。

## 安装

要求：DeepSeek Harness Desktop `0.3.0-rc.2` 或同系列 `0.3.x`（`engines.dsh: ^0.3.0-rc.2`），以及可用的 Node.js ≥ 22.18。插件包已经包含构建后的 `dist/`（含 `dist/pdfjs/`），安装时不需要在插件目录里运行构建；但 **Host 将 `pdfjs-dist@6.5.438` 保持为运行时外部依赖**（用于 Node 端元数据解析），因此插件目录（或包安装结果）中必须能解析 `pdfjs-dist/legacy/build/pdf.mjs`。从源码目录或从 tarball 解压安装时，请先执行一次 `pnpm install --prod`（或 `npm install --omit=dev`）。

### 方式 A：本地目录

1. 在仓库目录执行 `pnpm install`（至少安装生产依赖）；打开 DSH，在左侧进入 **插件** → **添加插件**，选择本仓库目录（或让 DSH 的插件管理器把 `install_bundle` 指向本目录）。
2. 在插件列表中找到 **页间 · DSH 共读**，确认其启用。
3. 安装后左侧导航会出现带图标的 **阅读** 入口；点击即可打开三栏阅读界面。
4. 建议在 DSH 中新建一个会话来测试，避免把测试页发到你正在工作的长会话里。侧边栏可以随时切换绑定。PDF 共读只发送页码元数据，不需要图片输入能力。

### 方式 B：发布包

发布流程通过 `pnpm pack:release`（或 `node scripts/pack-release.mjs`）生成 `release/dsh-reader-plugin-0.1.0.tgz`，内含 `dist/`（含 `dist/pdfjs/`）、元数据、图标与文档；tarball 会校验包含 PDF.js worker、CMaps、标准字体与 WASM 资源。解压后进入目录安装生产依赖（`pnpm install --prod` / `npm install --omit=dev`），再与方式 A 一样把该目录作为本地插件添加；也可以通过支持本地 tarball 的包管理器安装（依赖随包声明安装）。本轮 PDF 支持的最终发布包由交付流程重新生成，大小与 SHA-256 以打包输出和 `release/SHA256SUMS.txt` 为准；本仓库不把未最终验证的包大小写进文档。

> 发布包校验：同目录下的 `SHA256SUMS.txt` 给出了 tarball 的 SHA-256。本版本没有上架任何公开市场，请只安装来自你信任来源的包。

### 从源码构建

需要 Node.js ≥ 22.18（本仓库在 Node 24 上开发）与 pnpm（或 npm）。本机若没有全局 pnpm，可用 DSH 运行时自带的 pnpm：

```powershell
# 在仓库根目录
pnpm install
pnpm verify        # 构建 Host/Client + pdfjs 资源、类型检查、单元测试、包结构校验
pnpm pack:release  # 生成 release/dsh-reader-plugin-0.1.0.tgz（由发布流程执行）
```

没有全局 pnpm 时，可把 `DSH_READER_PNPM` 设为 `pnpm/bin/pnpm.mjs` 的绝对路径再运行 `node scripts/pack-release.mjs`。

构建产物：

- `dist/index.js`：Host 插件（ESM，除 `pdfjs-dist` 外的生产依赖已打包；`pdfjs-dist/legacy/build/pdf.mjs` 保持 external，运行时从已安装依赖解析）。
- `dist/client.js`：Client 模块，按 DSH 的 `window.__ModuleLoader__.load({id, factory})` 协议包装；React 由 DSH 页面通过 `require('react')` 提供；`temml@0.14.1` 与 `pdfjs-dist@6.5.438` 的浏览器构建（`build/pdf.mjs`，动态导入、懒加载）内联打包。
- `dist/pdfjs/`：PDF.js 运行所需的静态资源，由 Host 的 exact 路由提供：`worker.mjs`（1242.1 KiB）、168 个 CMaps（1138.3 KiB）、14 个标准字体（756.2 KiB）、7 个 WASM/JS 解码器（1335.3 KiB），合计 **4471.9 KiB**。

> 体积变化：`pdfjs-dist` 引入前 Client 约 786.0 KiB、Host 约 2936.7 KiB（富文本轮次基线）；PDF 轮次后 Client **1997.2 KiB**、Host **2991.1 KiB**，另加 `dist/pdfjs/` **4471.9 KiB**。包体增长主要来自 PDF.js 浏览器构建与静态资源；PDF.js 浏览器构建代码已内联在 `dist/client.js`（单文件 IIFE）中，但只有打开 PDF 时才会通过动态 `import()` 初始化执行，EPUB/Markdown 会话不会初始化 PDF.js。

## 使用说明

1. 点击左侧 **阅读**。首次打开是欢迎页，点击 **导入 EPUB / Markdown / PDF**，或把文件拖到欢迎页/书库里。PDF 导入时上传按钮可取消；`.pdf` 不设客户端与产品层大小上限。
2. 在中间阅读正文。EPUB/Markdown 的图片、公式、表格、列表与行内排版按块呈现；图片加载失败显示 alt，公式解析失败显示源码，宽表格与超长公式可在块内滚动查看。PDF 在单页 canvas 上显示当前页，可用工具栏 **− / 百分比（点击重置 100%）/ + / 适应宽度 / 旋转**；放大后可拖拽平移，旋转每次 90°。底部控制条可以翻页或输入页码跳转；左侧目录点击条目跳转。
3. 在 EPUB/Markdown 正文中拖动选择一段文字（或按住 Shift + 方向键），在浮窗里选择：
   - **复制**：复制到系统剪贴板，不产生引用；
   - **标记**：以位置范围保存持久高亮（默认黄色）；之后点击被标记的句子会浮出编辑面板，可切换五种预设色或删除标记；
   - **引用**：把位置范围加入右侧待发送引用区。
   - 三个操作完成后浮窗都保持打开，也不会自动把焦点移到侧栏输入框；要继续调整可直接点其他按钮。点击浮窗外部、按 `Escape`、滚动或翻页会关闭浮窗。点击已有标记改色后编辑面板同样保持打开；点「删除」后标记已不存在，编辑面板随之收起。
   - PDF 页面没有文本层，不出现选区/标记/引用浮窗，也没有 PDF 文本搜索或引用。
4. 在右侧 **AI 共读**：
   - 从下拉框选择一个已有 DSH 会话，或点 **新建会话**；打开下拉时列表会刷新；
   - 选择 **静默** 或 **同步**；
   - 写下问题按 Enter 发送（Shift+Enter 换行）；EPUB/Markdown 的待发送引用仍会连同解析出的原文与前后文进入这次真实 DSH 会话，当前页正文不再附带，而是附上 `bookId` / `pageIndex` 并提示 Agent 用 `reader_read_page` 读取；
   - 阅读 PDF 时，每次提问只附带当前页码、`pageIndex`、书名、进度等元数据，不附带页面图片或正文；消息发送不依赖页面图片渲染结果；
   - 需要回到 DSH 正常会话界面查看/继续同一段对话时，点 **在 DSH 中打开**。
5. 正常翻到下一页与跳转的区别：页脚 **下一页** 按钮和 `→` / `PageDown` / `Space` 是正常翻页；输入页码回车、点击目录、点击进度条、打开书是跳转。同步模式只为正常下一页触发自动消息；PDF 在翻页时只发送目标页的页码元数据，不发送图片或正文；发送失败只记录失败，不回滚页码。

### 默认示例与测试

仓库自带原创示例书：[fixtures/sample.md](fixtures/sample.md) 与 [fixtures/sample.epub](fixtures/sample.epub)，可以直接导入体验；它们用于单元测试和手工验收，内容为原创。仓库不附带受版权保护的 PDF 样书；PDF 验收使用用户本机文件（不复制进仓库，也不提交）。

### 已在真实 DSH 桌面端验证

以下流程已在 Windows DSH Desktop `0.3.0-rc.2` 的真实桌面会话中实际完成（不是模拟页面）：

- 在插件管理器中安装 Host 与 Client 模块（当时注册已认证的同源端点 `/api/reader.rpc` 与富文本图片资产路由 `/api/reader.asset`；PDF 轮次起共 5 条 exact 路由，见架构文档），左侧导航出现带原创图标的 **阅读** 入口；插件详情页正确显示标题、版本、描述、README 与启用状态。
- 用原生文件对话框一次导入 `sample.epub` 与 `sample.md`；书库显示 EPUB（12 页）与 Markdown（15 页 / 16 条目录），两本书均可打开、翻页、目录跳转与输入页码跳转。
- 划词浮窗：复制、标记、引用。引用只以章节/字符范围进入侧栏，待发送引用卡展示原文与 `字符 366–399`；标记是持久高亮（默认黄色，可改五色），引用是蓝色下划线；点击引用/标记后只有所选位置被标记。成功后浮窗与选区保持打开，无成功提示；失败时仍保留底部错误提示。
- 新建真实 DSH 会话：对话中要求 Agent 使用 `reader_search`，侧栏出现 `reader_search` / `reader_read_page` 工具行与引用页码的最终答案；按钮 **在 DSH 中打开** 切到同一会话的普通 DSH 视图，能看到同一条同步消息与回答。
- 静默/同步模式：同步模式下目录跳转、输入页码跳转都不产生消息；点击 **下一页** 后侧栏出现 `已同步 · 第 10 / 12 页` 同步卡并自动滚入视野，模式区下方显示 `上一页同步：第 10 页 · 已发送`，Agent 自动回复（最终构建也再次验证第 2→3 页同步与新文案；该轮同步消息仍附带本页正文，当前版本已改为发送页码元数据并由 Agent 调用 `reader_read_page`，见下方 2026-12-26 复验）。
- 重启/重载后书库、当前页、模式、绑定会话、高亮、引用与阅读位置恢复；切书后旧同步记录不再出现，高亮只显示当前书。
- 标记编辑（2026-12-23 更新）：在真实 DSH 中点击已标记句子，浮出含五色预设（黄、绿、蓝、粉、紫）和「删除」的面板；实测改色为蓝/紫后正文立即变色且**编辑面板保持打开**（可继续改色），点击「删除」后标记消失、编辑面板收起。标记色使用固定五色色板，避免随 DSH 主题 token 偏移成灰色或橙色；深色主题已实机确认五色可辨，浅色主题观感尚未逐屏验收。
- 轻量反馈（2026-12-23 更新）：移除了复制、标记、引用、改色、删除标记、新建会话、删除书、导入成功等成功类底部提示；失败的错误提示保留。复制/标记/引用后浮窗不自动关闭、不自动聚焦侧栏输入框；点击外部、`Escape`、滚动或翻页仍可收起。
- 系统提示注入移除（2026-12-23 更新）：Host 不再依赖或注册 `systemPrompt`，不再向任何会话的模型请求注入阅读上下文；已有会话若此前收到过阅读上下文，会由 DSH 按 section 生命周期追加一次撤销提示。阅读上下文只随发往绑定会话的用户消息或自动同步消息发送。
- 富文本正文（2026-12-24 更新，Markdown 实机验收）：重载插件后 `application: applied`，通过 DSH Reader 导入临时 Markdown 验收书并在深色主题下确认行内加粗/斜体/删除线/行内代码/链接文字与行内公式 `$E=mc^2$` 对齐；独立公式 `$$...$$` 居中（含第 3 页复杂长公式完整居中、不撑破页面）；Markdown data URI 图片经 `/api/reader.asset` 显示并带图注「排版示意图」；真实表格（表头/表体、边框、背景、行不拆）与有序/无序/嵌套列表正确；跨 inline runs 拖选出现浮窗，点「标记」后多个 `<mark>` 显示黄色高亮且可点击编辑。表格单元格内拖选并标记最初未显示高亮，已由 `MarkedText`/`renderRows` 修复并通过 SSR 回归测试，尚未再次实机复验。验证后已删除临时验收书，书库恢复 2 本原书，《共读的边界》恢复到第 9 / 12 页。
- **固定版式 PDF（2026-12-24 PDF 轮次，实机验收）**：重载插件后 `application: applied`，通过 DSH Reader 原生文件对话框流式导入用户本机 3 个 PDF 并成功复制全部原文件：2.9 MB / 13 页、无内置目录的文字版论文；57.7 MB / 82 页的 CamScanner 扫描版试题；2.2 MB / 345 页、148 个内置目录项的 Pad 版指南。论文标题页正常显示（默认适应宽度约 196%，单页 canvas，无选区/高亮工具栏）；扫描 PDF 第 1/2 页正常渲染；指南显示 PDF 标题/作者、345 页与 148 个目录项。**未在真实 UI 点击 PDF 大纲条目做跳转测试**（仅自动化与 headless 渲染验证），因此不声称大纲点击跳转已实机验收。
- **PDF 手动页面图片共读（2026-12-24，历史）**：在 Reader 中新建临时绑定会话，对论文第 1 页提问“请描述当前这一页的论文标题，并说明这是第几页。”，会话运行完成后回答“当前页是《12---王安然》的第 1 页（共 13 页）……论文标题是：基于超图双重注意力机制的多模态谣言检测模型”，证明页面图片真正到达视觉模型（不是 UI 截图，也不是 PDF 文本抽取）。**该轮发送页面图片；当前版本已改为仅发送页码元数据，不再发送图片。**
- **PDF 同步发图（2026-12-24，历史）**：切到同步后点下一页（论文第 1→2 页），出现“上一页同步：第 2 页 · 已发送”“已同步 · 第 2 / 13 页”，AI 回复第二页的方法/背景内容；扫描 PDF 第 1→2 页也出现“上一页同步：第 2 页 · 已发送”（未等待扫描页完整回复）。验证期间曾在 Reader 外误点 DSH 顶栏“新建会话”，产生一个空白 DSH 对话页，不影响 Reader 验证；清理后已删除 3 本临时 PDF，书库恢复 2 本原书（《共读的边界》《在页边思考》），原书《共读的边界》恢复到第 9/12 页，Reader 解除绑定并切回静默。新创建的临时 DSH 会话“描述PDF第一页的论文标题”仍保留（未删除）。截图前均隐藏 DSH 左侧边栏，未保存或提交任何截图。**该轮同步发送目标页图片；当前版本已改为仅发送页码元数据。**
- **PDF 尚未实机验证的边界（2026-12-24 历史轮次）**：当时不支持图片的绑定模型的真实 UI 提示路径（仅单测 mock）；加密 PDF 的导入拒绝（Host 单测用 RC4 夹具）；超大文件、极慢网络、页面渲染失败提示、卡片拖拽、缩放/旋转/拖拽平移在真实 DSH 中的逐项操作（缩放/旋转/翻页由 headless Edge smoke 覆盖，真实 DSH 只验证了导入、渲染、当时的手动发图/同步发图与 TOC 展示）；大纲点击跳转；浅色主题；真实触屏；PDF 外部链接/表单/JS 的禁用（未构造对应文件）；PDF.js worker 是否以真实 worker 而非 fake-worker 回退运行（未单独检查控制台/Network）。

富文本实机验收：已完成 **Markdown 正文** 的 2026-12-24 轮次真实 DSH Desktop 桌面端验收（见上）；**EPUB 富文本**（图片提取/显示、MathML）目前仅由自动化测试覆盖，尚未在真实 DSH 中单独导入 EPUB 实测；表格单元格内标记高亮的修复目前仅由 SSR 回归测试覆盖，尚未再次实机复验。

自动化验证（2026-12-24 PDF 轮次最终复验）：`node node_modules/typescript/bin/tsc --noEmit` 通过（0 错误）；`node scripts/build.mjs` 产物为 `dist/index.js` **2991.1 KiB**、`dist/client.js` **1997.2 KiB**、`dist/pdfjs/` **4471.9 KiB**（worker 1242.1 KiB、168 CMaps 1138.3 KiB、14 字体 756.2 KiB、7 WASM/JS 1335.3 KiB）；全量测试 **399 / 399 通过、0 失败**（41 suites；核心 158、Host 94、Client 147）；`node scripts/verify-package.mjs` 通过（含 `dist/pdfjs/` 资源检查）。`THIRD_PARTY_NOTICES.md` 已由 `node scripts/make-notices.mjs` 重新生成，覆盖 **24 个生产依赖**（130.5 KiB），含 `pdfjs-dist@6.5.438`（Apache-2.0）及其 CMap、标准字体（Foxit / Liberation）与 WASM 声明。测试覆盖解析与富文本契约、分页不变量与原子块预算、位置范围、检索、同步触发矩阵（含 PDF 页面图片同步）、真实 DSH API 形状的会话桥接与图片 content、PDF 流式导入/加密拒绝/元数据上限/临时文件清理、PDF 源文件 200/206/416/HEAD 与 PDF.js 资源白名单、页面图片校验与 `image-unsupported` 映射、PDF 工具矩阵、`MathNode` 白名单与回退、富文本 React 渲染、PDF 视图纯函数与 `PdfReader` 加载视图渲染、`pdf-sharing` 发送/同步规则、标记改色/删除与安全 Markdown 渲染。历史 2026-12-24 富文本轮次的自动化基线为 340 测试（核心 157、Host 72、Client 111）、Host 2936.7 KiB / Client 786.0 KiB；本轮数字已取代该基线。历史真实桌面端结果由上面的手工验收覆盖，完整记录与未覆盖边界见 [docs/VERIFICATION.md](docs/VERIFICATION.md)。

提示词元数据化复验（2026-12-26）：`tsc --noEmit` 通过（0 错误）；`node scripts/build.mjs` 生成 `dist/index.js` **3,066,406 bytes（约 2994.5 KiB）**、`dist/client.js` **2,038,202 bytes（约 1990.4 KiB）**，`dist/pdfjs/` 未变；全量测试 **391 / 391 通过、0 失败**（41 suites；核心 158、Host 95、Client 138）；`node scripts/verify-package.mjs` 通过。Host 测试覆盖：EPUB/Markdown 与 PDF 手动消息、自动同步消息**绝不内嵌当前页正文或 PDF 页面图片**，只带 `bookId`/`pageIndex`/书名/章节或进度等元数据与精确的 `reader_read_page({ bookId, pageIndex })` 调用；旧客户端发来的 `pageImage` 被忽略且不会被转发；PDF 同步不需要图片，发送失败仍不回滚页码；**PDF 的 `reader_read_page` 可按需抽取文本层**：有文本的页返回该页文本，空白/无文本层页返回 `text:""`、`hasTextLayer:false` 与提示，按显式 `bookId`/`pageIndex` 读取、不移动阅读位置、不触发消息；选中的引用仍附解析出的原文与前后文；消息发出后阅读器继续翻页时，按消息里的显式 `bookId`/`pageIndex` 仍能读到触发消息的那一页。本轮**未在真实 DSH 桌面端重新验收** Agent 按新提示调用工具/读取 PDF 页文本的完整链路，也**未运行 `pack-release.mjs`**。

交付前另做了一轮独立的只读 UX 评审，并据此修正了：未绑定会话时禁用“同步”并明确提示、解绑自动回到静默、切换书籍清除旧同步记录并只显示当前书高亮、同步消息首行明确标注“DSH Reader 自动同步”、删除无信息量的会话短码、书库弹层焦点移入/圈闭/还原且删除确认默认聚焦“取消”、过滤不可绑定的 subagent 会话。后续按使用反馈再次调整：成功操作不再弹底部提示（错误仍保留），复制/标记/引用/改色后浮窗保持打开且不自动抢焦点。

## Agent 工具

工具对当前 DSH 中任何 Agent 可见；它们操作的是同一个“当前阅读器”的阅读状态。所有工具先做参数校验，返回有界文本，长章节用 `offset` + `limit` 分页读取并报告 `nextOffset` 与截断状态。工具读取的 `page.text` / `chapter.text` 仍是**纯文本投影**：公式保留 TeX 源码或 MathML 的 `alttext`/TeX 文本，图片保留 alt/题注（缺省为 `[图片]`），表格把单元格以空格连接；工具不返回图片二进制或资产 URL，偏移、检索与引用范围继续按这套纯文本坐标工作。详细参数、返回字段和调用示例见 [docs/AGENT-TOOLS.md](docs/AGENT-TOOLS.md)。

**PDF 采用“消息只发元数据、页面文本按需读取”**：PDF 仍不做 OCR，也不因渲染/导入/发送消息而自动抽取文本；当 Agent 调用 `reader_read_page({ bookId, pageIndex })` 时，Host 用 PDF.js 读取该页文本层并返回有界纯文本（上限 20000 字符，`truncated` 标记截断）。扫描页或纯图像页无文本层时返回 `text:""`、`hasTextLayer:false` 与提示，不虚构内容。PDF 的手动/同步消息只包含页码等阅读元数据，不附带页面图片或正文。下表列出各工具对 PDF 的支持情况：

| 工具 | 用途 | PDF |
| --- | --- | --- |
| `reader_get_state` | 当前书、页码/总页数、章节、进度、模式、绑定会话、待发送引用/高亮，以及当前页全文 | 支持：`snapshot.pageCount` 来自 PDF 页数，`chapterTitle` 为 PDF 标题，`chapterIndex` 为 `null`；**不返回 `currentPage` 文本** |
| `reader_list_books` | 书库摘要与当前打开的书 | 支持：`format: "pdf"`、`pageCount`、`chapterCount: 0`、`totalChars: 0` |
| `reader_get_toc` | 目录结构（标题、层级、章节、字符偏移、页码） | 支持：PDF 内置大纲，id 为 `pdf-toc-N`、`chapterIndex: -1`、`offset: 0`，无法定位的目标 `pageIndex: -1` |
| `reader_read_chapter` | 按 `chapterIndex` 读取章节文本，支持 `offset` / `limit` 分页 | 返回 `pdf-no-text` |
| `reader_read_page` | 按 `pageIndex`（默认当前页）读取页面与章节/进度信息 | 支持按需读取该页文本层，返回 `format:"pdf"`、`text`、`totalChars`、`truncated`、`hasTextLayer`、`note?`；不做 OCR、不返回图片，无文本层时 `text:""` |
| `reader_get_context` | 解析文本位置范围，返回原文、前文、后文、所在页与章节 | 返回 `pdf-no-text` |
| `reader_search` | 全书或指定章节的字面量搜索，返回页码、字符范围与上下文摘要 | 返回 `pdf-no-text` |
| `reader_goto` | 按 `pageIndex` / `tocId` / `chapterIndex+offset` 跳转（不触发同步） | 支持 `pageIndex` 与 `tocId`；`chapterIndex`/`offset` 返回 `pdf-no-text`；不触发同步 |
| `reader_turn_page` | 模拟上一页/下一页翻页（不触发同步） | 支持；不触发同步，也不会自动发图 |
| `reader_list_annotations` | 列出高亮与待发送引用 | 对 PDF 返回空列表（PDF 没有文本引用/高亮） |

阅读器不会注入系统提示，也不会主动把阅读状态塞进无关会话；Agent 收到来自阅读器的消息时会看到随消息附带的当前页元数据（`bookId`、`pageIndex`、书名/章节、进度、字符范围）与待发送引用（PDF 不带引用）。当前页正文由 Agent 按需调用 `reader_read_page({ bookId, pageIndex })` 读取：EPUB/Markdown 返回页面文本，PDF 返回该页文本层（无文本层时明确返回空文本）。PDF 消息不附带图片或正文。在其他会话中可调用 `reader_get_state` 等工具按需查询当前阅读状态。工具是给 Agent 的“手脚”，让它能进一步查看目录、章节、前后文和搜索；对 PDF 则让 Agent 知道当前是哪一页、大纲有哪些条目、按需读取页文本层，并跳转到某一页，但不提供页面图片或 OCR。

## 数据、隐私与成本

- 书籍原始文件（含 `books/<bookId>.source.pdf`）、解析结果与 PDF 页面元数据只保存在本机 DSH 数据目录；插件不向任何第三方站点上传书内容，也不收集遥测。
- 发给模型的内容仅通过 DSH 自身的会话/模型通道完成：包括用户消息（含当前页元数据；选中的引用仍带原文与前后文）、自动同步的页码元数据、以及 Agent 调用 `reader_read_page` 等工具后返回的页面/章节正文（PDF 为按需抽取的指定页文本层，无 OCR）。是否联网、使用哪个模型，由 DSH 与绑定会话的模型设置决定。**PDF 消息只发送页码元数据，不发送页面图片或正文，也不要求模型支持图片输入。**
- **同步模式会增加模型请求**：用户正常翻到下一页就可能触发一轮对话。只在你愿意让 Agent 跟着阅读时开启；切换到静默可停止自动请求。PDF 同步每次只发送目标页的页码元数据。
- 禁用或卸载插件后，阅读入口与工具消失；本地 `reader/` 数据（包括 PDF 原文件）不会自动删除，重新启用后可继续阅读。需要清理时，在关闭插件后删除该目录即可。

## 已知限制（0.1.0）

- **EPUB 范围**：面向**可重排文本**的 EPUB；支持正文引用的 `<img>`、SVG `<image>`、`<picture>` 中的 `<img>` 与图片 data URI，但不解析 CSS 背景图、`srcset` 多候选、外部图片 URL、内联 SVG 矢量内容或 Canvas；不保证 EPUB CSS、自定义字体、固定版式、漫画/扫描件、受 DRM 保护的书或复杂脚本（如竖排/RTL）的呈现。MathML 只按白名单树渲染，超出白名单的结构会回退可读文本。
- **PDF 范围**：仅支持固定版式逐页阅读；**不做 OCR、不重排、阅读界面不提供文本层 DOM，因此不支持框选、复制文本、高亮、引用或文本搜索**。Agent 可通过 `reader_read_page` 按需读取指定页的 PDF.js 文本层；扫描页/纯图像页没有文本层时返回空文本与 `hasTextLayer:false`，不保证 OCR。不支持加密/受 DRM 保护的 PDF（含仅设所有者密码的 PDF）；PDF 表单/XFA、JavaScript 与外部链接不执行、不跟随。目录依赖 PDF 内置大纲：没有大纲时只显示页码提示，损坏或无法解析目标的大纲条目以 `—` 显示且不可跳转，超过 2000 项/10 层的部分被截断。渲染依赖浏览器 canvas、Web Worker 与 `dist/pdfjs/` 静态资源；不保证所有 PDF 都能正常显示（损坏、非标准或依赖 PDF.js 未支持特性的文件会显示本地化错误）。未在真实 DSH 中逐项验证超大文件与极慢网络、PDF 外部链接/表单/JS 禁用、worker 非 fake-worker 回退等边界，详见 [docs/VERIFICATION.md](docs/VERIFICATION.md)。
- **PDF 共读的元数据边界**：每次手动提问和正常下一页同步只发送书名、`bookId`、页码/`pageIndex`、总页数、进度等元数据，不发送页面图片或正文；因此不需要视觉模型，也不存在 PDF 图片外发路径。
- **图片边界（EPUB / Markdown）**：单张超过 16 MB 或整书累计超过 64 MB 的图片会被跳过并保留 alt/题注；图片请求失败显示 alt 文本。Markdown 只支持 `data:image/...` 图片，外链与相对路径不抓取，降级为文本链接样式。
- **公式边界**：Markdown 支持行内 `$...$` 与独立 `$$...$$`；代码围栏、行内代码、缩进代码与 `\$` 中的美元符不解析。Temml 不支持的 TeX 或缺失/异常的 MathML 会回退源码 `<code>`，不保证与印刷排版逐像素一致。
- **分页与排版**：EPUB/Markdown 分页是“按字数预算的内容页”，块级图片、公式、表格作为原子块以 `visualCost` 参与预算；不是印刷版式或严格等高的屏幕页；窗口缩放不重排页码，正文区域可纵向滚动。PDF 为单页固定版式，缩放/旋转不改变页码。
- **Markdown 范围**：按 H1/H2 分章，解析常见块级与行内结构；任务列表、脚注按普通文本处理，原始 HTML 块降级为纯文本（`<br>` 视作空格），不执行脚本/样式。聊天/助手回复仍由独立的轻量 Markdown 渲染器显示，不在本次书籍正文富文本范围内（不含书籍正文的图片/公式/表格富文本）。
- 聊天显示已提交的会话消息（用户/助手/工具调用）与运行中指示，不是逐 token 的流式渲染；实时流式输出仍可在 DSH 普通会话界面查看。
- 同步模式在 Agent 正忙时会把自动同步页排入该会话的队列；短时间快速连翻可能积累多条待处理消息。
- 会话列表与标题来自 DSH 的可见会话；空白会话的标题在 DSH 自动生成前可能显示为占位标题。
- **依赖与包体**：`pdfjs-dist@6.5.438`（Apache-2.0）使 Client 增至约 1997.2 KiB，并额外随发布包分发 `dist/pdfjs/` 约 4471.9 KiB 的 worker/CMaps/字体/WASM；Host 以 external 方式依赖 `pdfjs-dist` 的 Node legacy 构建。升级 PDF.js 时需重新构建、校验 `dist/pdfjs/` 并更新第三方声明。
- 当前只在 **Windows** 的 DSH Desktop 上做了真实界面验证；其他 DSH 平台的安装与界面尚未实测。2026-12-24 富文本轮次完成了 Markdown 正文的真实桌面端验收；EPUB 富文本仅自动化覆盖，未单独实机导入。PDF 轮次完成了 3 本真实 PDF 的导入/渲染/TOC 展示、手动发图与同步发图验收，未覆盖项见上。

## 项目结构

```text
src/
  shared/contracts.ts   三层共享的数据与 RPC 契约（无运行时依赖；含 PDF 元数据、PDF 路由常量与上限）
  core/                 纯 TypeScript 阅读引擎：EPUB/Markdown 解析、富文本、资产、分页、目录、检索、位置解析（不含 PDF）
  host/                 DSH Host 插件：RPC/资产/PDF.js 资源/PDF 上传/PDF 源文件路由、持久化、真实会话桥接、agent 工具、
                        PDF 元数据（pdf-meta.ts）、按需页文本（pdf-text.ts）、Range 解析（pdf-range.ts）
  client/               React 阅读器主面板、富文本渲染、划词浮窗与 AI 共读侧边栏；
                        PDF 视图（PdfReader.tsx）、PDF.js 门面（pdf.ts）
 tests/                  各层单元测试与集成测试（Node test + tsx；含 pdf/pdf-ai/pdf-ui/pdf-context 等）
fixtures/               原创示例 Markdown 与 EPUB（不含第三方 PDF）
scripts/                构建（含 dist/pdfjs 复制）、校验、夹具生成、第三方声明、打包脚本
locale/                 插件管理器展示元数据（zh/en，含 PDF 描述）
docs/                   架构、Agent 工具、贡献指南、验证记录
dist/                   构建产物：index.js、client.js、pdfjs/（worker、cmaps、standard_fonts、wasm）
```

## 许可证

[MIT](LICENSE)。图标与示例书均为本项目原创，随项目以 MIT 许可发布。第三方依赖与 PDF.js 静态资源的许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
