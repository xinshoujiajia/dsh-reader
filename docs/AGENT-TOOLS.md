# Agent 阅读工具

这 10 个工具由 DSH Reader 的 Host 插件注册到 `ctx.tools`，对 DSH 中的 Agent 可见；它们与阅读器界面共享同一个 `ReaderService`。工具调用不会另开模型回合，也不会写入假的会话事件：工具调用及其结果由 DSH 正常记入调用它的那个真实会话。

**位置单位**：`chapterIndex` 从 0 开始，`pageIndex` 从 0 开始；`start` / `end` 是 `Chapter.text`（UTF-16 code unit）的字符偏移，区间为 `[start, end)`。所有 `bookId` 参数可省略，默认当前打开的书。

**有界输出**：长文本工具返回 `truncated` 和 `nextOffset`（或搜索的有限结果）；不要把一次工具结果当成整本书。`reader_get_state` 返回当前页全文（约一页内容）。

## reader_get_state

参数：无。

返回：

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

## reader_list_books

参数：无。

返回 `{ activeBookId, books: BookSummary[] }`。`BookSummary` 包含 `id,title,author?,format,sourceName,addedAt,chapterCount,pageCount,totalChars`。

## reader_get_toc

参数：`bookId?: string`。

返回 `{ bookId, title, toc: [{ id, title, level, chapterIndex, offset, pageIndex, anchor? }] }`。`level` 从 1 开始；点击/跳转时可直接用 `tocId` 调 `reader_goto`。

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

## reader_read_page

参数：`bookId?: string`，`pageIndex?: integer`（省略时使用当前页）。

返回 `{ snapshot, page: {...} }`；`page` 字段与 `reader_get_state.currentPage` 相同（包含 `startOffset/endOffset/text` 与所在章节范围）。`pageIndex` 越界时报 `page-invalid`。

## reader_get_context

参数：

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `bookId` | string | 否 | 默认当前书 |
| `chapterIndex` | integer | 是 | 引用所在章节 |
| `start` / `end` | integer | 是 | 半开字符范围，`0 <= start < end <= chapter.text.length` |
| `before` / `after` | integer | 否 | 前/后文长度，默认 220，范围 0–1200 |

返回 `{ bookId, chapterIndex, chapterTitle, pageIndex, start, end, quote, before, after, chapterFirstPage, chapterLastPage }`。这是理解“用户引用了一段位置”的首选工具；不需要也不应该让用户复制文本来定位。

## reader_search

参数：

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `query` | string | 是 | 字面量，大小写不敏感；不可为空 |
| `bookId` | string | 否 | 默认当前书 |
| `chapterIndex` | integer | 否 | 只搜指定章节 |
| `limit` | integer | 否 | 默认 10，最大 30 |

返回 `{ bookId, query, total?, matches: [{chapterIndex,chapterTitle,start,end,pageIndex,snippet}], truncated? }`。无匹配时 `matches: []`。可以用返回的 `start/end` 再调 `reader_get_context` 查看完整前后文。

## reader_goto

参数：`bookId?: string`，以及至少一个定位参数：

- `pageIndex?: integer`（优先级最高）
- `tocId?: string`
- `chapterIndex?: integer` + 可选 `offset?: integer`

若提供了不同于当前书的 `bookId`，会切换到那本书。成功返回 `{ snapshot, page }`，其中 `page` 结构同 `reader_read_page`。

**绝不触发同步消息**：这是一次跳转（类似点击目录/输入页码），即使当前是同步模式。无效定位返回清晰错误。

## reader_turn_page

参数：`direction: "next" | "prev"`。

在最后一页再 `next` 或在第一页再 `prev` 时页码保持不变，返回结果会说明已到边界；不报错。返回 `{ snapshot, page, moved }`。

**绝不触发同步消息**：同步模式只响应用户在界面里的正常下一页操作；Agent 翻页只改变共享阅读位置。

## reader_list_annotations

参数：`bookId?: string`。

返回 `{ activeBookId, pendingReferences: ReadingReference[], highlights: ReadingReference[] }`，可选按 `bookId` 过滤。`ReadingReference` 包含 `id,kind,bookId,chapterIndex,chapterTitle,pageIndex,start,end,quote,before,after,createdAt`。`pendingReferences` 是尚未发送的引用；`highlights` 是持久标记。

## 阅读上下文注入

除工具外，Host 在每次模型请求组装系统提示时加入一个精简的阅读上下文段落（只有存在活动书籍/阅读状态时），包括书名、页码/总页数、章节、进度、最近同步状态和待发送引用/高亮数量，提示 Agent 可使用这些工具。完整当前页与引用原文不重复塞进系统提示：它们随用户消息/同步消息提供，或由 Agent 按需用 `reader_read_page` / `reader_get_context` 获取。这样 Agent 不需要先“猜”你在读什么，也不会无故消耗大量上下文。

## 示例对话

- 用户（带引用位置）：`这里说的“注意力残留”是什么意思？`  
  Agent 看到引用及前后文，可进一步 `reader_get_context({chapterIndex, start, end, before:600, after:600})`，或 `reader_read_chapter` 读完整小节后解释。
- 用户：`帮我看看后面有没有呼应这个观点的地方。`  
  Agent 先 `reader_get_state` 知道当前页，再 `reader_search({query:"…"})` 在全书定位并用 `reader_goto` 把阅读器带到相关页。
- 同步模式：普通下一页触发一条自动消息（首行明确标注 `DSH Reader 自动同步 · 第 N / M 页`，第二行是 `[DSH Reader Sync] …` 标记与位置元数据，随后为本页文本），Agent 可以简短回应或提出一个问题；它不会因为目录跳转、页码跳转或上一页被唤醒。若不希望增加模型请求，请切回静默模式。
