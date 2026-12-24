# Agent 阅读工具

这 10 个工具由 DSH Reader 的 Host 插件注册到 `ctx.tools`，对 DSH 中的 Agent 可见；它们与阅读器界面共享同一个 `ReaderService`。工具调用不会另开模型回合，也不会写入假的会话事件：工具调用及其结果由 DSH 正常记入调用它的那个真实会话。

## PDF 支持矩阵

PDF 是**固定版式**文档：阅读器不重排、不做 OCR、不依赖文本层，也**不提供任何 PDF 文本抽取**。下面这些工具对 PDF 只提供页码、大纲与导航元数据，不会提取页面文字，也没有读取/附带页面图片的工具参数。PDF 的 AI 共读发生在阅读器侧栏：客户端从 PDF 文档离屏渲染当前页（或同步时的目标页）为 JPEG 图片，随真实会话的用户/同步消息发送（见文末“阅读上下文如何进入会话”）。Agent 若需要“看” PDF 页面内容，应由用户在阅读器中发送消息附上图片，或由用户完成页面图片分享；不要期待 `reader_read_page` 返回 PDF 文本。

| 工具 | PDF 是否支持 | PDF 行为 |
| --- | --- | --- |
| `reader_get_state` | 支持 | 返回 `snapshot`（`pageCount` 来自 `Book.pdf.pageCount`，`chapterTitle` 为 PDF 书名/标题，`chapterIndex` 为 `null`）；**不返回 `currentPage`**（PDF 没有页面文本）。 |
| `reader_list_books` | 支持 | 正常返回；PDF 摘要 `format: "pdf"`、`chapterCount: 0`、`pageCount: pdf.pageCount`、`totalChars: 0`。 |
| `reader_get_toc` | 支持（大纲） | `toc` 来自 `Book.pdf.outline`：`id: "pdf-toc-N"`（N 从 1 开始）、`title`、`level`（从 1 开始）、`chapterIndex: -1`、`offset: 0`、`pageIndex`（0 开始；无法解析到页的目标为 `-1`）。截断信息由 `outlineTruncated` 表达在 Book 中，TOC 仍返回已提取部分。 |
| `reader_goto` | 支持（仅页码/TOC） | `pageIndex` 与 `tocId`（接受 `reader_get_toc` 返回的 `pdf-toc-N`）可用；`tocId` 不存在或目标 `pageIndex: -1` 时报 `location-invalid`；PDF 上使用 `chapterIndex`/`offset` 报 `pdf-no-text`；越界页码报 `page-invalid`。返回的 `page` 是 PDF 页元数据（`format: "pdf"`、`bookId`、`bookTitle`、`pageIndex`、`pageCount`、`progress`），**不含 `text`/章节字段**。 |
| `reader_turn_page` | 支持 | 在 PDF 页间前后移动；首/尾页边界返回 `moved: false` 与说明；`page` 为 PDF 页元数据。**绝不触发同步，也不生成/发送页面图片。** |
| `reader_read_page` | 不支持文本 | 返回错误码 `pdf-no-text`，消息为“PDF 为固定版式页面，不提供文本读取或搜索，请通过页面图片共读。” |
| `reader_read_chapter` | 不支持文本 | 返回 `pdf-no-text`（PDF 的 `chapters` 为空，`chapterIndex` 无意义）。 |
| `reader_search` | 不支持 | 返回 `pdf-no-text`；阅读器不做 PDF 文本抽取、OCR 或全文索引。 |
| `reader_get_context` | 不支持文本 | 返回 `pdf-no-text`（PDF 没有 `Chapter.text` 位置范围）。 |
| `reader_list_annotations` | 空 | 当活动书（或显式 `bookId`）是 PDF 时，`pendingReferences` 与 `highlights` 恒为 `[]`；PDF 界面不提供划词/高亮/引用。 |

补充规则：

- 工具导航（`reader_goto`、`reader_turn_page`、`reader_read_page` 等只读操作）**绝不触发同步消息或页面图片发送**；同步只响应用户在阅读器界面正常点击/按键翻到下一页。
- 工具**不返回二进制、base64、data URL 或页面图片**，也没有让 Agent 主动向会话发图片的参数；`pageImage` 只存在于客户端到 Host 的 `sendMessage`/`page` RPC 契约中，由 `ReaderApp` 的 PDF 发送流程生成。
- 对 PDF 调用文本工具不会退化为“返回空文本”或“尝试解析 PDF 字节”，而是明确以 `pdf-no-text` 失败，避免 Agent/模型误以为拿到了 PDF 内容。
- 旧 EPUB/Markdown 书籍的所有既有文本工具行为不变。

## 文本投影与富文本边界（EPUB / Markdown）

`page.text`、`chapter.text`、`reader_get_context` 的 `quote` 与 `reader_search` 的 `snippet` 等字段始终是**纯文本投影**，也是 `offset` / `start` / `end` 的坐标基准。书籍正文的富文本只增加结构与展示，不改变这层约定：

- **文本块**：`ChapterBlock.inline` 中文本 run、行内公式原子与行内图片原子的 `text` 拼接严格等于 `block.text`；工具读取的仍是 `Chapter.text` 和 `Page.text`。
- **公式**：Markdown 行内公式在投影中保留一对 `$`（如 `$x^2$`），独立公式保留公式体；EPUB MathML 保留 `alttext`、TeX `annotation` 或可读文本作为回退投影（截断到 4000 字符）。
- **图片**：保留 alt；没有 alt 时使用 title，再缺省为 `[图片]`；块级图片的题注就是这个文本投影。
- **表格**：`table.rows` 的单元格按行以单个空格连接为 `block.text`；列表保留条目文本，标记与嵌套深度只作为展示元数据，不改变偏移。
- **不返回二进制**：工具不返回图片字节、data URI 或 `/api/reader.asset` 资产 URL；`reader_get_state`、`reader_read_page`、`reader_read_chapter`、`reader_search`、`reader_get_context` 的分页、偏移与截断语义与旧书完全一致。PDF 书籍不适用本节——它们没有文本投影。

**位置单位**：`chapterIndex` 从 0 开始，`pageIndex` 从 0 开始；`start` / `end` 是 `Chapter.text`（UTF-16 code unit）的字符偏移，区间为 `[start, end)`。所有 `bookId` 参数可省略，默认当前打开的书。（PDF 的 `chapterIndex` 恒为 `-1`，没有 `offset` 语义。）

**有界输出**：长文本工具返回 `truncated` 和 `nextOffset`（或搜索的有限结果）；不要把一次工具结果当成整本书。`reader_get_state` 对 EPUB/Markdown 返回当前页全文（约一页内容），对 PDF 只返回 `snapshot`。

## reader_get_state

参数：无。

EPUB/Markdown 返回：

```json
{
  "snapshot": {
    "revision": 12, "activeBookId": "…", "pageIndex": 3, "pageCount": 86,
    "chapterIndex": 0, "chapterTitle": "…", "progress": 0.0465,
    "mode": "silent", "sessionId": "session-…",
    "pendingReferences": [], "highlights": [], "lastSync": null
  },
  "currentPage": {
    "bookId": "…", "bookTitle": "…", "pageIndex": 3, "pageCount": 86,
    "chapterIndex": 0, "chapterTitle": "…", "chapterPageIndex": 0,
    "chapterFirstPage": 0, "chapterLastPage": 12,
    "startOffset": 3110, "endOffset": 4210, "progress": 0.0465,
    "text": "当前页正文…"
  }
}
```

没有打开书时 `currentPage` 省略。`snapshot` 中的 `books` 是书库摘要列表。

PDF 活动书返回同样的 `snapshot`（`pageCount` 为 PDF 页数，`chapterTitle` 为 PDF 书名，`chapterIndex` 为 `null`），**不包含 `currentPage`**；`pendingReferences`/`highlights` 不会包含其他书的文本标注。想知道 PDF 当前显示的是哪一页，读取 `snapshot.pageIndex`（0 开始）/`snapshot.pageCount`。

## reader_list_books

参数：无。

返回 `{ activeBookId, books: BookSummary[] }`。`BookSummary` 包含 `id,title,author?,format,sourceName,addedAt,chapterCount,pageCount,totalChars`。PDF 书 `format: "pdf"`、`chapterCount: 0`、`totalChars: 0`，`pageCount` 是 PDF 页数；`author` 来自 PDF 元数据（缺失时省略）。

## reader_get_toc

参数：`bookId?: string`。

返回 `{ bookId, title, toc: [{ id, title, level, chapterIndex, offset, pageIndex, anchor? }] }`。`level` 从 1 开始；点击/跳转时可直接用 `tocId` 调 `reader_goto`。

PDF 书返回内置大纲的映射：`id` 为 `pdf-toc-N`，`chapterIndex: -1`，`offset: 0`，`pageIndex` 为目标页（0 开始；无法解析时为 `-1`）；没有 `anchor`。PDF 没有大纲时 `toc: []`。调用 `reader_goto({tocId: "pdf-toc-2"})` 可跳到对应页；目标为 `-1` 的条目会以 `location-invalid` 失败（不要猜测页码，改用 `pageIndex` 或告知用户该大纲项不可定位）。

## reader_read_chapter

参数：

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `bookId` | string | 否 | 默认当前书 |
| `chapterIndex` | integer | 是 | 章节索引，从 0 开始；无效时报错并说明可用范围 |
| `offset` | integer | 否 | 章节纯文本起始字符偏移，默认 0 |
| `limit` | integer | 否 | 本次最多返回字符数，默认 6000，最大 20000 |

返回：

```json
{
  "bookId": "…", "chapterIndex": 2, "chapterTitle": "…",
  "offset": 0, "start": 0, "end": 6000, "totalChars": 9132,
  "text": "…", "truncated": true, "nextOffset": 6000,
  "chapterFirstPage": 21, "chapterLastPage": 29
}
```

要继续读，调用 `reader_read_chapter({chapterIndex:2, offset: nextOffset})`。

**PDF**：总是返回 `pdf-no-text` 错误；PDF 没有章节或文本。

## reader_read_page

参数：`bookId?: string`，`pageIndex?: integer`（省略时使用当前页）。

返回 `{ snapshot, page: {...} }`；`page` 字段与 `reader_get_state.currentPage` 相同（包含 `startOffset/endOffset/text` 与所在章节范围）。`pageIndex` 越界时报 `page-invalid`。

**PDF**：总是返回 `pdf-no-text` 错误，即使 `pageIndex` 合法；PDF 页面文本不可读取。页面内容只能由阅读器作为图片随消息分享。

## reader_get_context

参数：

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `bookId` | string | 否 | 默认当前书 |
| `chapterIndex` | integer | 是 | 引用所在章节 |
| `start` / `end` | integer | 是 | 半开字符范围，`0 <= start < end <= chapter.text.length` |
| `before` / `after` | integer | 否 | 前/后文长度，默认 220，范围 0–1200 |

返回 `{ bookId, chapterIndex, chapterTitle, pageIndex, start, end, quote, before, after, chapterFirstPage, chapterLastPage }`。这是理解“用户引用了一段位置”的首选工具；不需要也不应该让用户复制文本来定位。

**PDF**：总是返回 `pdf-no-text`；PDF 没有文本引用、高亮或字符范围。在 PDF 阅读中用户也不能创建待发送引用。

## reader_search

参数：

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `query` | string | 是 | 字面量，大小写不敏感；不可为空 |
| `bookId` | string | 否 | 默认当前书 |
| `chapterIndex` | integer | 否 | 只搜指定章节 |
| `limit` | integer | 否 | 默认 10，最大 30 |

返回 `{ bookId, query, total?, matches: [{chapterIndex,chapterTitle,start,end,pageIndex,snippet}], truncated? }`。无匹配时 `matches: []`。可以用返回的 `start/end` 再调 `reader_get_context` 查看完整前后文。

**PDF**：总是返回 `pdf-no-text`；阅读器不做 OCR、不读文本层、不建全文索引。不存在 PDF 文本搜索的降级结果。

## reader_goto

参数：`bookId?: string`，以及至少一个定位参数：

- `pageIndex?: integer`（优先级最高）
- `tocId?: string`
- `chapterIndex?: integer` + 可选 `offset?: integer`

若提供了不同于当前书的 `bookId`，会切换到那本书。成功返回 `{ snapshot, page }`，其中 `page` 结构同 `reader_read_page`。

**绝不触发同步消息**：这是一次跳转（类似点击目录/输入页码），即使当前是同步模式。无效定位返回清晰错误。

**PDF**：只支持 `pageIndex` 与 `tocId`。`pageIndex` 越界报 `page-invalid`；`tocId` 接受 `reader_get_toc` 的 `pdf-toc-N`，不存在或目标页为 `-1` 报 `location-invalid`；传入 `chapterIndex`/`offset` 报 `pdf-no-text`。成功时 `page` 为 PDF 页元数据（`format: "pdf"`、`pageIndex`、`pageCount`、`progress`，无 `text`）。即使当前是同步模式，跳到下一页也只是一个 `jump`，不会发送页面图片。

## reader_turn_page

参数：`direction: "next" | "prev"`。

在最后一页再 `next` 或在第一页再 `prev` 时页码保持不变，返回结果会说明已到边界；不报错。返回 `{ snapshot, page, moved }`。

**绝不触发同步消息**：同步模式只响应用户在界面里的正常下一页操作；Agent 翻页只改变共享阅读位置。

**PDF**：支持，行为相同；`page` 为 PDF 页元数据。Agent 翻页**不会**渲染或发送目标页图片，也不会产生 `lastSync` 记录；只有用户在界面正常点“下一页”才会发图。

## reader_list_annotations

参数：`bookId?: string`。

返回 `{ activeBookId, pendingReferences: ReadingReference[], highlights: ReadingReference[] }`，可选按 `bookId` 过滤。`ReadingReference` 包含 `id,kind,bookId,chapterIndex,chapterTitle,pageIndex,start,end,quote,before,after,createdAt`；高亮另有 `color`（`yellow`/`green`/`blue`/`pink`/`purple`，旧数据默认 `yellow`），引用没有 `color`。`pendingReferences` 是尚未发送的引用；`highlights` 是持久标记；改色/删除在阅读器界面完成（点击已标记的句子）。

**PDF**：当活动书（或显式 `bookId`）为 PDF 时，两个列表都返回空数组，不把其他书上的文本标注当作 PDF 的标注。PDF 不产生引用或高亮。

## 阅读上下文如何进入会话

Host **不会向 DSH 系统提示注入阅读上下文**。阅读状态只通过以下两种方式随消息进入绑定会话：

1. 从阅读器侧栏发送消息时，EPUB/Markdown 的当前页文本、位置信息和待发送引用随用户消息一起发送；PDF 则发送当前页的**离屏渲染图片**（`pageImage`，默认 2000 px 长边、JPEG 0.88）与只含书名/页码的说明，**不发送页面文本**，也不带引用。
2. 同步模式正常翻到下一页时，EPUB/Markdown 的当前页文本随自动同步消息发送；PDF 发送**目标页的页面图片**与自动同步标记（无正文文本）。若 PDF 缺图、渲染失败或绑定模型不支持图片，Host 记录 `lastSync.status = "failed"` 与原因，页码保留，不发送纯文本。

在其他会话或上下文中，Agent 可按需调用 `reader_get_state`、`reader_list_books`、`reader_get_toc` 等工具查询共享阅读状态（PDF 还能用 `reader_goto`/`reader_turn_page` 导航）。工具对当前 DSH 中任何 Agent 可见，但不会把阅读状态写进它们自己的系统提示中。**工具没有读取 PDF 文本或页面图片的能力**；PDF 文本从不被抽取，PDF 图片只由阅读器客户端在用户消息/同步消息中附带。

## 示例对话

- 用户（带引用位置）：`这里说的“注意力残留”是什么意思？`  
  Agent 看到引用及前后文，可进一步 `reader_get_context({chapterIndex, start, end, before:600, after:600})`，或 `reader_read_chapter` 读完整小节后解释。
- 用户：`帮我看看后面有没有呼应这个观点的地方。`  
  Agent 先 `reader_get_state` 知道当前页，再 `reader_search({query:"…"})` 在全书定位并用 `reader_goto` 把阅读器带到相关页。
- 用户正在读 PDF，问的是页面上的一张流程图：用户消息已经附带该页 JPEG 图片（`content` 第二项），Agent 直接看图片回答；**不要**调用 `reader_read_page`/`reader_search` 期待拿到 PDF 文字；如需换页可 `reader_get_toc` + `reader_goto({tocId})` 或 `reader_turn_page`，再用 `reader_get_state` 确认 `pageIndex`。若当前模型不支持图片，DSH 会拒绝该消息，用户会看到切换支持图片模型的提示。
- 同步模式：普通下一页触发一条自动消息（EPUB/Markdown 首行明确标注 `DSH Reader 自动同步 · 第 N / M 页`，第二行是 `[DSH Reader Sync] …` 标记与位置元数据，随后为本页文本；PDF 的标记行为 `[DSH Reader Sync] 第 N / M 页 · 书名：《…》 · PDF`，正文位置只有附带页面图片的说明，图片本身是消息的 `image` content part），Agent 可以简短回应或提出一个问题；它不会因为目录跳转、页码跳转、Agent 翻页或上一页被唤醒。若不希望增加模型请求，请切回静默模式。
