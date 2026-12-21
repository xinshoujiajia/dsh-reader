# Reader · DSH co-reading

> Read in DeepSeek Harness — together with the DSH Session you already use.

DSH Reader is an open-source EPUB and Markdown reader distributed as a native DeepSeek Harness plugin. It adds a three-column reading space to the DSH main panel: **table of contents on the left, the book in the middle, and an AI co-reading sidebar on the right**. The sidebar is not a separate chat API: it is bound to a real DSH Session, so messages from the reader, the Agent's replies, and its reading-tool calls are written to that Session's own log and are visible in DSH's normal conversation view.

The current milestone targets **Windows with DSH Desktop `0.3.0-rc.2`**. The client is plain web technology and the Host only talks to DSH services through `ctx`, so the same architecture is intended to work on other DSH platforms; only Windows has been verified so far.

![DSH Reader main view: table of contents, book page, and an AI co-reading sidebar bound to a real DSH Session](assets/reader-main.png)

[中文 README](README.md) · [Architecture](docs/ARCHITECTURE.md) · [Agent tools](docs/AGENT-TOOLS.md) · [Contributing](docs/CONTRIBUTING.md)

## Highlights

- **A real DSH Session, not a side-channel API call.** Pick an existing Session or create a new one in the sidebar. The Host sends prompts through `sessionController.prompt()` and renders the Session's real log. No separate model key or bypass LLM call exists.
- **Reading awareness for the Agent.** Every model request receives a compact reading-context section (book, page, chapter, progress, pending quotes/highlights). Ten `reader_*` tools let the Agent inspect the library, TOC, current page, any chapter, selection context, run full-text search, and move the reading position.
- **Position-based quotes.** Selecting text in the book opens a small toolbar: **Copy**, **Highlight**, and **Quote**. Quote sends a position range (`bookId`, `chapterIndex`, `start`, `end`) to the sidebar; when you send the message, the Host resolves the exact passage plus surrounding context from the book into the Session. Copy is just a clipboard convenience.
- **Silent and Sync modes.** In Silent mode the model replies only when you send a message. In Sync mode an ordinary next-page turn also sends the current page to the bound Session. Jumping to a page number, following a TOC entry, opening a book, an Agent jump, or turning back never triggers Sync.

## Features

- Library with file-picker and drag-and-drop import for `.epub`, `.md`, and `.markdown`; delete confirmation; current-book highlight.
- Reflow pagination (~840 characters per page) split on paragraphs and punctuation; TOC, page-number jump, keyboard paging, progress bar.
- EPUB 3 `nav` and EPUB 2 `NCX` nested TOC parsing; Markdown chaptering by H1/H2 and a TOC from H1–H3.
- Session picker/create/open-in-DSH controls, running state, messages, tool-call rows, stop button, mode switch, last-sync status, pending quotes, suggested questions.
- Persistent local library, progress, mode, Session binding, quotes, and highlights under DSH's data directory (`~/.dsh/reader`, override with `DSH_READER_DATA_DIR`).
- DSH light/dark themes via semantic `--dsw-alias-*` tokens; bilingual Chinese/English UI.

## Install

Requires DSH Desktop `0.3.0-rc.2` or a compatible `0.3.x`. The built `dist/` is included in the repository, so no build step is needed to install.

1. Open DSH, go to **Plugins → Add plugin**, and select this repository directory (or point DSH's plugin manager `install_bundle` action at it).
2. Enable **Reader · DSH co-reading** in the plugin list.
3. A **Reader** entry with an original book-and-spark icon appears in the left navigation. Click it to open the three-column reader.
4. Pick or create a DSH Session in the sidebar. To try Sync mode safely, bind a fresh test Session.

For a distributable archive, build `release/dsh-reader-plugin-0.1.0.tgz` (with `pnpm pack:release`), unpack it, and add the unpacked directory as a local plugin. `release/SHA256SUMS.txt` records its digest.

### Build from source

Requires Node.js ≥ 22.18 (developed on Node 24) and pnpm or npm.

```powershell
pnpm install
pnpm verify        # build Host + Client, typecheck, unit tests, package checks
pnpm pack:release  # release/dsh-reader-plugin-0.1.0.tgz
```

If pnpm is not on `PATH`, set `DSH_READER_PNPM` to an absolute `pnpm/bin/pnpm.mjs` path and run `node scripts/pack-release.mjs`.

## Using the reader

1. Open **Reader**, import a `.epub` or `.md` file (or drag it onto the welcome/library view). Original sample books live in `fixtures/`.
2. Read in the center. Use the bottom controls, arrow keys, PageUp/PageDown, or Space; click the TOC on the left or type a page number to jump.
3. Select text to open the floating toolbar: Copy, Highlight, or Quote. Quotes appear above the sidebar composer as position-addressed excerpts.
4. In **AI co-reading**, bind a Session (refresh the list, select one, or create one). Choose Silent or Sync, then ask a question. Enter sends, Shift+Enter inserts a newline. **Open in DSH** navigates to the same Session in DSH's normal conversation panel.
5. In Sync mode, the next-page button / `→` / `PageDown` / `Space` send the new page; TOC links, typed page numbers, the progress bar, and opening a book are jumps and never send.

## Agent tools

| Tool | Purpose |
| --- | --- |
| `reader_get_state` | Current book, page/count, chapter, progress, mode, binding, quotes/highlights, and current-page text |
| `reader_list_books` | Library summaries and active book |
| `reader_get_toc` | TOC entries with level, chapter index, character offset, page index |
| `reader_read_chapter` | Read a chapter with `offset` / `limit` pagination and `nextOffset` |
| `reader_read_page` | Read a page (default: current) with chapter bounds and progress |
| `reader_get_context` | Resolve a position range into quote + before/after context and page |
| `reader_search` | Literal, case-insensitive full-text search with bounded matches |
| `reader_goto` | Jump by page, TOC id, or chapter + offset (never triggers Sync) |
| `reader_turn_page` | Previous/next page (never triggers Sync) |
| `reader_list_annotations` | Highlights and pending quotes |

See [docs/AGENT-TOOLS.md](docs/AGENT-TOOLS.md) for parameters and output fields.

## Verified in the real DSH desktop app

The Windows DSH Desktop `0.3.0-rc.2` run covered: installing the Host and Client bundle and seeing the original **Reader** entry and plugin detail page; importing both sample EPUB and Markdown files through the native picker; rendering both books with TOC/page navigation; Copy, Highlight, and position-based Quote in the floating toolbar; creating and binding a real DSH Session; the Agent calling `reader_search` and `reader_read_page` in that Session and replying in the sidebar; **Open in DSH** showing the same messages in DSH's normal conversation view; and Sync mode sending a page only on an ordinary next-page turn while TOC and typed-page jumps sent nothing. State, highlights, and bindings survived reloads, and switching books cleared the old sync status and scoped highlights to the active book.

Automated checks in `pnpm verify`: TypeScript typecheck, **278 tests** (117 core, 64 Host, 97 Client), and package/module-loading verification. An independent read-only UX review was also run before delivery; it led to truthful unbound-Sync behavior, auto-focusing the composer after Quote, clearer auto-sync labelling, dialog focus management, and filtering non-bindable subagent Sessions. See [docs/VERIFICATION.md](docs/VERIFICATION.md) for evidence and remaining verification limits.

## Privacy and cost

Books and reading state stay in the local DSH data directory. The plugin adds no third-party uploads or telemetry. Content sent to a model goes through DSH's own Session/model route. **Sync mode causes additional model requests** when you turn forward; switch to Silent to stop automatic turns. Disabling the plugin removes its UI, tools, and context injection, while local `reader/` data stays until you delete it.

## Known limitations (0.1.0)

- Reflowable text EPUB and Markdown are supported. Embedded images, fixed-layout/comic/scan EPUBs, DRM-protected books, EPUB CSS/fonts, and styled tables are not rendered.
- Pages are content pages by character budget, not print-equivalent or fixed-height screen pages; the reading area can scroll vertically.
- Markdown is split into chapters at H1/H2; only common block structures are represented as blocks. Task lists, footnotes, math, and raw HTML are not styled as rendered.
- Chat shows committed Session messages and a running indicator rather than token-by-token streaming; live streaming remains available in DSH's normal conversation view.
- Sync messages queue when the bound Agent is busy; fast repeated page turns can queue several turns.
- Verified on Windows only so far.

## License

[MIT](LICENSE). Original artwork and sample books are released with the project under MIT.
