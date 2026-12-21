import test from 'node:test'
import assert from 'node:assert/strict'
import {
  TITLE_PREFIX_CHAT,
  TITLE_PREFIX_SYNC,
  TITLE_PREFIX_USER,
  type ChatMessage,
} from '../../src/shared/contracts'
import {
  compactWhitespace,
  extractSyncPages,
  formatChapterEyebrow,
  modeCopyKeys,
  parseMessage,
  parseMessages,
  sessionDisplayTitle,
  sessionOptionLabel,
  shortSessionId,
  summarizeQuote,
  syncStatusCopy,
} from '../../src/client/messages'
import { zh, type ReaderKey } from '../../src/client/locales'

let seq = 0
function message(role: ChatMessage['role'], text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  seq += 1
  return { id: `m${seq}`, seq, role, text, time: 1_700_000_000_000 + seq, ...extra }
}

test('extractSyncPages reads page and total from the Host sync prompt', () => {
  assert.deepEqual(extractSyncPages(`${TITLE_PREFIX_SYNC}\n当前阅读位置：第 4 / 120 页`), { page: 4, total: 120 })
  assert.deepEqual(extractSyncPages('第12/340页'), { page: 12, total: 340 })
  assert.deepEqual(extractSyncPages('第  7 / 9  页'), { page: 7, total: 9 })
  assert.deepEqual(extractSyncPages('没有任何页码'), { page: null, total: null })
  assert.deepEqual(extractSyncPages(''), { page: null, total: null })
})

test('sync prompts become compact sync cards with page info and full raw text', () => {
  const raw = `${TITLE_PREFIX_SYNC}\n系统提示：用户翻到了第 4 / 120 页，请阅读本页并等待提问。`
  const parsed = parseMessage(message('user', raw))
  assert.equal(parsed.kind, 'sync')
  if (parsed.kind !== 'sync') return
  assert.equal(parsed.page, 4)
  assert.equal(parsed.total, 120)
  assert.equal(parsed.raw, raw)

  const noPages = parseMessage(message('user', `${TITLE_PREFIX_SYNC}\n请阅读本页`))
  assert.equal(noPages.kind, 'sync')
  if (noPages.kind === 'sync') {
    assert.equal(noPages.page, null)
    assert.equal(noPages.total, null)
  }
})

test('context-carrying user prompts show only the user body and keep the raw message', () => {
  const raw = `${TITLE_PREFIX_CHAT}\n书名：《页间》\n当前第 3 / 80 页\n第 1 章 · 起点\n\n${TITLE_PREFIX_USER}\n请解释这一页的核心概念。\n\n谢谢`
  const parsed = parseMessage(message('user', raw))
  assert.equal(parsed.kind, 'chat-user')
  if (parsed.kind !== 'chat-user') return
  assert.equal(parsed.text, '请解释这一页的核心概念。\n\n谢谢')
  assert.equal(parsed.raw, raw)
  assert.ok(!parsed.text.includes(TITLE_PREFIX_CHAT))
  assert.ok(!parsed.text.includes(TITLE_PREFIX_USER))
})

test('context prompts without a user marker fall back gracefully', () => {
  const withContextOnly = `${TITLE_PREFIX_CHAT}\n只有阅读上下文`
  const parsed = parseMessage(message('user', withContextOnly))
  assert.equal(parsed.kind, 'chat-user')
  if (parsed.kind === 'chat-user') assert.equal(parsed.text, '只有阅读上下文')

  const emptyUser = `${TITLE_PREFIX_CHAT}\n上下文\n${TITLE_PREFIX_USER}\n   \n`
  const fallback = parseMessage(message('user', emptyUser))
  assert.equal(fallback.kind, 'chat-user')
  if (fallback.kind === 'chat-user') {
    assert.ok(fallback.text.length > 0)
    assert.equal(fallback.raw, emptyUser)
  }
})

test('plain user messages, assistant messages, tools and system notices keep their shape', () => {
  const user = parseMessage(message('user', '  普通提问\n第二行  '))
  assert.deepEqual({ kind: user.kind, text: user.kind === 'user' ? user.text : '' }, { kind: 'user', text: '  普通提问\n第二行  ' })

  const assistant = parseMessage(message('assistant', '这是**纯文本**回答 <script>', { pending: true }))
  assert.equal(assistant.kind, 'assistant')
  if (assistant.kind === 'assistant') {
    assert.equal(assistant.text, '这是**纯文本**回答 <script>')
    assert.equal(assistant.pending, true)
  }
  const settled = parseMessage(message('assistant', '完成'))
  assert.equal(settled.kind === 'assistant' && settled.pending, false)

  const tool = parseMessage(message('tool', '读取完成\n返回 3 个结果', { toolName: 'reader_read', isError: false }))
  assert.equal(tool.kind, 'tool')
  if (tool.kind === 'tool') {
    assert.equal(tool.toolName, 'reader_read')
    assert.equal(tool.text, '读取完成\n返回 3 个结果')
    assert.equal(tool.isError, false)
  }
  const failedTool = parseMessage(message('tool', 'boom', { toolName: '', isError: true }))
  if (failedTool.kind === 'tool') {
    assert.equal(failedTool.toolName, 'tool')
    assert.equal(failedTool.isError, true)
  }
  const plainTool = parseMessage(message('tool', 'ok'))
  assert.equal(plainTool.kind === 'tool' && plainTool.isError, false)

  const system = parseMessage(message('system', '会话已归档'))
  assert.equal(system.kind, 'system')
  if (system.kind === 'system') assert.equal(system.text, '会话已归档')
})

test('new Host format: the user body comes first and the 【阅读上下文】 block follows it', () => {
  const raw = [
    '请用三点总结这一页，并解释「共读边界」。',
    '',
    `${TITLE_PREFIX_CHAT}`,
    '书名：《共读的边界》',
    '位置：第 3 / 80 页',
    '最近高亮：共读让阅读从独处变成对话',
    '请结合以上阅读上下文回答。',
  ].join('\n')
  const parsed = parseMessage(message('user', raw))
  assert.equal(parsed.kind, 'chat-user')
  if (parsed.kind !== 'chat-user') return
  assert.equal(parsed.text, '请用三点总结这一页，并解释「共读边界」。')
  assert.equal(parsed.raw, raw)
  assert.ok(!parsed.text.includes('书名：《共读的边界》'))
})

test('new Host format: a sync prompt may open with a natural-language line before the marker', () => {
  const raw = [
    '用户刚刚正常翻到了下一页，请先安静地阅读本页内容，等待用户提问。',
    `${TITLE_PREFIX_SYNC}`,
    '书名：《共读的边界》',
    '当前位置：第 7 / 9 页',
  ].join('\n')
  const parsed = parseMessage(message('user', raw))
  assert.equal(parsed.kind, 'sync')
  if (parsed.kind !== 'sync') return
  assert.equal(parsed.page, 7)
  assert.equal(parsed.total, 9)
  assert.equal(parsed.raw, raw)
})

test('legacy context envelopes beginning with 【阅读上下文】 keep working, including 【用户】 bodies', () => {
  const legacy = `${TITLE_PREFIX_CHAT}\n书名：《页间》\n第 1 章\n${TITLE_PREFIX_USER}\n旧格式的提问`
  const parsed = parseMessage(message('user', legacy))
  assert.equal(parsed.kind, 'chat-user')
  if (parsed.kind === 'chat-user') assert.equal(parsed.text, '旧格式的提问')
  const legacyNoUser = `${TITLE_PREFIX_CHAT}\n只有阅读上下文`
  const fallback = parseMessage(message('user', legacyNoUser))
  assert.equal(fallback.kind, 'chat-user')
  if (fallback.kind === 'chat-user') assert.equal(fallback.text, '只有阅读上下文')
})

test('a plain user message without any Host marker remains untouched', () => {
  const parsed = parseMessage(message('user', `帮我解释一下“${TITLE_PREFIX_USER.trim()}”这个概念`))
  assert.equal(parsed.kind, 'user')
  if (parsed.kind === 'user') assert.equal(parsed.text, `帮我解释一下“${TITLE_PREFIX_USER.trim()}”这个概念`)
})

test('parseMessages drops empty assistant placeholders and empty system lines but keeps everything else', () => {
  const raw: ChatMessage[] = [
    message('user', '问题'),
    message('assistant', '', { pending: true }),
    message('assistant', '   \n  ', { pending: false }),
    message('assistant', '正在生成', { pending: true }),
    message('tool', '', { toolName: 'reader_page' }),
    message('system', '   '),
    message('system', '提示'),
    message('user', `${TITLE_PREFIX_SYNC}\n第 1 / 2 页`),
    message('user', `${TITLE_PREFIX_CHAT}\nctx\n${TITLE_PREFIX_USER}\n问`),
    message('user', '普通'),
  ]
  const parsed = parseMessages(raw)
  assert.deepEqual(parsed.map(item => item.kind), ['user', 'assistant', 'tool', 'system', 'sync', 'chat-user', 'user'])
  assert.equal(parsed[1].kind === 'assistant' ? parsed[1].pending : null, true)
  assert.deepEqual(parsed.map(item => item.id), [raw[0].id, raw[3].id, raw[4].id, raw[6].id, raw[7].id, raw[8].id, raw[9].id])
  assert.deepEqual(parseMessages([]), [])
})

test('whitespace helpers keep previews single-line', () => {
  assert.equal(compactWhitespace('  a\n\n b\t c  '), 'a b c')
  assert.equal(compactWhitespace('   '), '')
  assert.equal(summarizeQuote('第一行\n第二行   第三行'), '第一行 第二行 第三行')
})

test('session titles and option labels stay single-line and expose running state', () => {
  assert.equal(sessionDisplayTitle('  会话\n标题  ', '回退'), '会话 标题')
  assert.equal(sessionDisplayTitle('   ', '回退'), '回退')
  assert.equal(sessionDisplayTitle(null, '回退'), '回退')
  assert.equal(sessionDisplayTitle(undefined, '回退'), '回退')

  assert.equal(sessionOptionLabel({ title: '共读《页间》', running: false }, ' · 运行中', '未命名会话'), '共读《页间》')
  assert.equal(sessionOptionLabel({ title: '共读《页间》', running: true }, ' · 运行中', '未命名会话'), '共读《页间》 · 运行中')
  assert.equal(sessionOptionLabel({ title: ' ', running: true }, ' · 运行中', '未命名会话'), '未命名会话 · 运行中')
  assert.equal(sessionOptionLabel({ title: 'Reading', running: true }, ' · running', 'Untitled'), 'Reading · running')
})

test('shortSessionId keeps short ids and abbreviates long ones', () => {
  assert.equal(shortSessionId(' sess-1234 '), 'sess-1234')
  assert.equal(shortSessionId('abcdefghij'), 'abcdefghij')
  assert.equal(shortSessionId('abcdefghijk'), 'abcdefgh…')
  assert.equal(shortSessionId('session-1234567890abcdef'), 'session-…')
  assert.equal(shortSessionId(''), '')
})

test('mode copy keys cover both reading modes', () => {
  assert.deepEqual(modeCopyKeys('silent'), { labelKey: 'chat.modeSilent', descriptionKey: 'chat.modeSilentDesc' })
  assert.deepEqual(modeCopyKeys('sync'), { labelKey: 'chat.modeSync', descriptionKey: 'chat.modeSyncDesc' })
})

function zhT(key: ReaderKey, params?: Record<string, unknown>): string {
  return params
    ? zh[key].replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match))
    : zh[key]
}

test('formatChapterEyebrow never duplicates self-numbered chapter titles', () => {
  for (const title of [
    '前言 · 为什么还要一起读',
    '第一章 起点',
    '第 2 章 新章',
    '第 十 二 章 远行',
    '序章：相遇',
    '序言',
    '后记',
    '附录 A',
    '尾声',
    'Chapter 3: The End',
    'chapter 4',
    'Prologue',
    'Epilogue: home',
    'Introduction',
    'Preface to the second edition',
    'Appendix B',
  ]) {
    assert.equal(formatChapterEyebrow(1, title, zhT), title, title)
  }
})

test('formatChapterEyebrow prefixes only plain titles and falls back to the chapter number', () => {
  assert.equal(formatChapterEyebrow(1, '为什么还要一起读', zhT), '第 1 章 · 为什么还要一起读')
  assert.equal(formatChapterEyebrow(3, '  Reading   together \n today ', zhT), '第 3 章 · Reading together today')
  assert.equal(formatChapterEyebrow(2, '', zhT), '第 2 章')
  assert.equal(formatChapterEyebrow(2, '   ', zhT), '第 2 章')
  assert.equal(formatChapterEyebrow(2, null, zhT), '第 2 章')
  assert.equal(formatChapterEyebrow(4, '序列化的艺术', zhT), '序列化的艺术')
})

test('syncStatusCopy formats sent and failed last-sync records for the status line', () => {
  assert.equal(syncStatusCopy(null), null)
  assert.deepEqual(syncStatusCopy({ pageIndex: 3, at: 1, status: 'sent' }), {
    key: 'chat.lastSyncSent', params: { page: 4 },
  })
  assert.deepEqual(syncStatusCopy({ pageIndex: 0, at: 1, status: 'failed' }), {
    key: 'chat.lastSyncFailed', params: { page: 1 },
  })
  assert.deepEqual(syncStatusCopy({ pageIndex: 9, at: 1, status: 'failed', message: '  network\n  down ' }), {
    key: 'chat.lastSyncFailedDetail', params: { page: 10, message: 'network down' },
  })
  assert.deepEqual(syncStatusCopy({ pageIndex: 9, at: 1, status: 'failed', message: '   ' }), {
    key: 'chat.lastSyncFailed', params: { page: 10 },
  })
})
