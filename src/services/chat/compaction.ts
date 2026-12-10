import { useSettings } from '../settings.js'
import { streamMessage } from '../api/client.js'
import type { ChatModel, CreateMessageRequest } from '../api/types.js'
import { getVisibleMessages } from './branches.js'
import { CONTEXT_WINDOW, estimateTextTokens, estimateTokens, plainText, resolveBudgets } from './tokens.js'
import type { ContextCompression, Message, Session } from './types.js'

export { CONTEXT_WINDOW, DEFAULT_THRESHOLD_TOKENS, resolveBudgets } from './tokens.js'

/**
 * 单次摘要请求的输入上限（token）。服务端对 deepseek-flash 的这类请求实测上限是 32768，
 * 超过会直接 400「user input too long」。这里按 24K 切段，给指令、系统提示词与工具定义留余量。
 */
const SUMMARY_CHUNK_TOKENS = 24_000

/** v4-pro 窗口更大，一次可以多送一些，避免长会话压成几十个串行请求 */
const SUMMARY_CHUNK_TOKENS_LARGE = 96_000

const chunkTokensFor = (model: ChatModel): number =>
  model === 'deepseek-v4-pro' ? SUMMARY_CHUNK_TOKENS_LARGE : SUMMARY_CHUNK_TOKENS

/** 服务端拒绝「输入太长」时，退到更小的分段再试一次 */
const isInputTooLong = (error: unknown): boolean => {
  const status = (error as { status?: number }).status
  const message = error instanceof Error ? error.message : String(error)
  return status === 400 && /too long|exceeds max/i.test(message)
}

/** 该会话实际用的模型：取最后一条带模型信息的回答，没有就用当前设置 */
const modelFor = (session: Session): ChatModel => {
  const messages = getVisibleMessages(session)
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role === 'assistant' && message.model) {
      return message.model
    }
  }
  return useSettings.getState().model
}

/** 摘要请求复用聊天用的服务端工具，保持与普通聊天请求同一种形状 */
const COMPACTION_TOOLS: CreateMessageRequest['tools'] = [
  { type: 'deepseek_read_url', name: 'deepseek_read_url' },
]

const renderTranscript = (messages: Message[], previousSummary: string | undefined, maxChars: number): string => {
  const rendered = messages.map((message) => {
    const who = message.role === 'user' ? '用户' : '助手'
    const files =
      message.role === 'user' && message.files.length > 0
        ? `（附件：${message.files.map((file) => file.name).join('、')}）`
        : ''
    return `${who}：${plainText(message)}${files}`
  })
  // 旧检查点要原样带上，预算里先扣掉它的长度，剩下的才给原文
  const budget = Math.max(0, maxChars - (previousSummary?.length ?? 0))
  const kept: string[] = []
  let size = 0
  // 从最新往旧累积，超预算时丢掉最旧的部分（最近的消息对续写最重要）
  for (let i = rendered.length - 1; i >= 0; i -= 1) {
    const block = rendered[i]
    if (size + block.length > budget && kept.length > 0) {
      break
    }
    kept.push(block)
    size += block.length
  }
  let text = kept.reverse().join('\n\n')
  if (text.length > budget) {
    text = text.slice(-budget)
  }
  if (!previousSummary) {
    return text
  }
  return `早前对话的检查点（旧）：\n${previousSummary}\n\n--- 以下是之后的新对话 ---\n\n${text}`
}

/** DSH compaction-basic 的检查点结构（中文版） */
const COMPACTION_INSTRUCTION = [
  '你现在是对话压缩引擎。把上面的对话压缩成结构化检查点，让另一个模型在不丢失关键上下文的情况下继续工作。',
  '',
  '严格按下面的 Markdown 结构输出，保留每个小节和顺序；用简短要点，不要写段落；空小节写「（无）」，不要省略小节。',
  '',
  '## 主要请求与意图',
  '- [用户最初与变化后的目标；关键措辞要原样引用]',
  '',
  '## 关键技术概念',
  '- [技术、框架、模式与约定]',
  '',
  '## 文件与代码',
  '- [精确路径：为何重要、关键改动或片段]',
  '',
  '## 错误与修复',
  '- [错误：如何解决，及相应用户反馈]',
  '',
  '## 待办',
  '- [明确要求但尚未完成的工作]',
  '',
  '## 当前工作',
  '- [检查点时刻正在进行的精确内容]',
  '',
  '## 下一步',
  '- [与最近请求直接一致的下一个动作，或「（无）」]',
  '',
  '## 关键上下文',
  '- [决定与理由、约束、用户偏好、未决问题、继续所需数据]',
  '',
  '长度：每个小节最多 3 条要点，整份检查点不超过 1200 字。',
  '',
  '规则：保留精确文件路径、命令、错误字符串、标识符、数值、函数签名与语法片段；忠实记录用户反馈与明确指令，尤其是纠正；不要提及本次摘要请求或上下文已被压缩；只输出检查点文本；不要调用任何工具。',
  '如果输入里已经有一份「旧检查点」，不要逐字照抄：保留仍然成立的事实、丢掉过时的内容，把它和之后的新对话合并成一份检查点。',
].join('\n')

/**
 * 分段摘要只要精简要点：多段压缩时每段还要再合并，逐段生成完整检查点纯属浪费。
 * 让每段输出短清单，合并阶段再按完整结构收敛。
 */
const BRIEF_INSTRUCTION = [
  '把上面的对话压成一份精简要点清单，供之后合并成完整检查点。',
  '每行一条，最多 12 条；每条不超过 40 个字。',
  '只保留：用户的要求与纠正（原话措辞）、关键结论、文件路径、命令、错误原文、未完成事项。',
  '不要分节标题、不要客套、不要提到这次摘要请求。只输出清单。',
].join('\n')

/** 并发跑一批异步任务（最多 limit 路），结果按原顺序返回 */
const mapLimit = async <T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T, index: number) => Promise<R>
): Promise<R[]> => {
  const results = new Array<R>(items.length)
  let cursor = 0
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      results[index] = await run(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker))
  return results
}

const summarizeText = async (transcript: string, model: ChatModel, brief = false): Promise<string> => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 180_000)
  try {
    const body: CreateMessageRequest = {
      // 跟着会话自己的模型走：写死 flash 时，超过 32K 输入会被服务端 400 驳回
      model,
      system: '你是对话压缩引擎，只输出检查点文本。',
      // 单条 user 消息：摘要指令接在对话正文之后，与普通聊天请求的角色顺序一致
      messages: [
        {
          role: 'user',
          content: transcript + '\n\n---\n\n' + (brief ? BRIEF_INSTRUCTION : COMPACTION_INSTRUCTION),
        },
      ],
      thinking: { type: 'disabled' },
      safety_check: { level: 'high' },
      tools: COMPACTION_TOOLS,
    }
    let summary = ''
    for await (const event of streamMessage('', body, controller.signal)) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        summary += event.delta.text
      }
    }
    return summary.trim()
  } finally {
    clearTimeout(timer)
  }
}

/** 按 token 把消息切成若干段，保证每段的原始内容不超单次请求上限 */
const chunkMessages = (messages: Message[], chunkTokens: number): Message[][] => {
  const chunks: Message[][] = []
  let current: Message[] = []
  let tokens = 0
  for (const message of messages) {
    const size = estimateTokens([message])
    if (current.length > 0 && tokens + size > chunkTokens) {
      chunks.push(current)
      current = []
      tokens = 0
    }
    current.push(message)
    tokens += size
  }
  if (current.length > 0) {
    chunks.push(current)
  }
  return chunks
}

/** 把多段摘要再合并成一份检查点；摘要之间放得下就一次合并，放不下就分层合并 */
const mergeSummaries = async (parts: string[], model: ChatModel, chunkTokens: number): Promise<string> => {
  let level = parts
  while (level.length > 1) {
    const next: string[] = []
    let batch: string[] = []
    let tokens = 0
    const flush = async () => {
      if (batch.length === 0) {
        return
      }
      const text = batch.map((part, index) => '【第 ' + (index + 1) + ' 段】\n' + part).join('\n\n')
      next.push(await summarizeText(text, model))
      batch = []
      tokens = 0
    }
    for (const part of level) {
      const size = estimateTextTokens(part)
      if (batch.length > 0 && tokens + size > chunkTokens) {
        await flush()
      }
      batch.push(part)
      tokens += size
    }
    await flush()
    if (next.length >= level.length && next.length > 1) {
      // 没有收敛（单段摘要本身就超过上限）：取最后一段收尾，避免无限循环
      return next[next.length - 1]
    }
    level = next
  }
  return level[0] ?? ''
}

/**
 * 摘要一段对话：内容不超过单次请求上限时一次搞定；超了就分段摘要再合并。
 * 这样超长会话（几十万 token）不会因为「一个请求塞太多」被服务端拒绝。
 */
const summarizeConversation = async (
  messages: Message[],
  model: ChatModel,
  previousSummary?: string,
  onProgress?: (done: number, total: number) => void
): Promise<string> => {
  const attempt = async (chunkTokens: number): Promise<string> => {
    // 中文实测约 1.8 字符/token，按 2.0 折算，避免把整段最旧的一条消息挤掉
    const maxChars = Math.max(4_000, Math.floor(chunkTokens * 2))
    const chunks = chunkMessages(messages, chunkTokens)
    if (chunks.length === 1) {
      onProgress?.(1, 1)
      return summarizeText(renderTranscript(messages, previousSummary, maxChars), model)
    }
    // 分段摘要并发跑（最多两路）：每段只要精简要点，串行跑完再合并会慢好几倍
    let finished = 0
    const parts = await mapLimit(chunks, 2, async (chunk, index) => {
      const summary = await summarizeText(
        renderTranscript(chunk, index === 0 ? previousSummary : undefined, maxChars),
        model,
        true
      )
      finished += 1
      onProgress?.(finished, chunks.length)
      return summary
    })
    return mergeSummaries(parts, model, chunkTokens)
  }
  try {
    return await attempt(chunkTokensFor(model))
  } catch (error) {
    // 服务端单次输入上限比预想更小时，换小段再试一次
    if (!isInputTooLong(error)) {
      throw error
    }
    return attempt(SUMMARY_CHUNK_TOKENS)
  }
}

/** 压缩所需的会话读写能力，由 store 注入，避免 store ↔ compaction 循环依赖 */
export type CompactionStore = {
  getSession: (id: string) => Session | undefined
  updateCompaction: (id: string, compaction: { summary: string; throughId: string; updatedAt: number }) => void
  /** 手动压缩某段消息后写回摘要块 */
  updateContextCompressions: (id: string, compressions: ContextCompression[]) => void
}

/** 压缩结果：失败时带上可以直接展示给用户的原因 */
export type CompactionResult = { ok: boolean; reason?: string }

/** 从末尾往前保留约 retainRatio 的 token，返回切点下标（保留这段之后的原文） */
const selectCutoffIndex = (messages: Message[], retainTokens: number): number => {
  let retained = 0
  let index = messages.length
  while (index > 0 && retained < retainTokens) {
    index -= 1
    retained += estimateTokens([messages[index]])
  }
  return Math.max(0, index - 1)
}

/** 把异常压成一句能展示的原因（HTTP 状态 + 服务端原文） */
const describeError = (error: unknown): string => {
  if (error instanceof Error && error.name === 'AbortError') {
    return '摘要请求超时（180 秒）'
  }
  const status = (error as { status?: number }).status
  const message = error instanceof Error ? error.message : String(error)
  const text = message.replace(/\s+/g, ' ').trim().slice(0, 160)
  return status ? `HTTP ${status}：${text}` : text || '未知错误'
}

/**
 * DSH compaction-basic 同款：接近上下文上限时，把旧区间压缩成结构化检查点。
 * - 阈值 = 上下文窗口 × 0.8（或设置里的 compactThresholdTokens），可用 force 跳过；
 * - 只处理当前分支的可见消息（与真正发出去的请求一致）；
 * - 保留最近约 16% token 的原文；
 * - 失败不再静默：返回原因，由调用方展示。
 */
export const compactSession = async (
  store: CompactionStore,
  sessionId: string,
  force = false
): Promise<CompactionResult> => {
  const settings = useSettings.getState()
  if (!settings.autoCompact && !force) {
    return { ok: false }
  }
  const session = store.getSession(sessionId)
  if (!session) {
    return { ok: false, reason: '会话还没加载' }
  }
  // 只压缩当前分支：session.messages 里可能还有切走的旧分支，发了也不会进请求；
  // 用户手动移出上下文的消息同样不参与压缩
  const excluded = new Set(session.excludedMessageIds ?? [])
  const messages = getVisibleMessages(session).filter((message) => !excluded.has(message.id))
  if (messages.length <= 2) {
    return { ok: false, reason: '消息太少，没有可压缩的区间' }
  }
  const budgets = resolveBudgets(CONTEXT_WINDOW)
  const threshold = settings.compactThresholdTokens || budgets.thresholdTokens
  const total = estimateTokens(messages)
  if (!force && total < threshold) {
    return { ok: false }
  }
  // 手动/超限压缩：保留最后一条原文即可，让大消息会话也能压出空间
  const cutoffIndex = force
    ? Math.max(0, messages.length - 2)
    : selectCutoffIndex(messages, budgets.retainTokens)
  if (cutoffIndex <= 0) {
    return { ok: false, reason: '消息太少，没有可压缩的区间' }
  }
  const cutoff = messages[cutoffIndex]
  if (!force && session.compaction?.throughId === cutoff.id) {
    return { ok: false }
  }
  // 上一次的检查点要一起送进去合并，否则多次压缩会把早前的结论丢掉
  const previousSummary =
    session.compaction && session.compaction.throughId !== cutoff.id ? session.compaction.summary : undefined
  const older = messages.slice(0, cutoffIndex + 1)
  const model = modelFor(session)
  try {
    const summary = await summarizeConversation(older, model, previousSummary)
    if (!summary) {
      return { ok: false, reason: '模型没有返回摘要内容' }
    }
    const latest = store.getSession(sessionId)
    if (!latest || !getVisibleMessages(latest).some((message) => message.id === cutoff.id)) {
      return { ok: false, reason: '压缩期间会话发生了变化' }
    }
    store.updateCompaction(sessionId, { summary, throughId: cutoff.id, updatedAt: Date.now() })
    return { ok: true }
  } catch (error) {
    const reason = describeError(error)
    // oxlint-disable-next-line no-console -- 压缩失败只在控制台留痕，界面另有 toast
    console.warn('[compaction] failed:', reason)
    return { ok: false, reason }
  }
}

/**
 * 手动压缩用户选中的一段消息：把选中的轮次（含成对的回答）压成一份检查点，
 * 之后请求时用摘要替换这一段。原文继续留在本地，可随时恢复。
 */
export const compressMessages = async (
  store: CompactionStore,
  sessionId: string,
  messageIds: readonly string[],
  onProgress?: (done: number, total: number) => void
): Promise<CompactionResult> => {
  const session = store.getSession(sessionId)
  if (!session) {
    return { ok: false, reason: '会话还没加载' }
  }
  const messages = getVisibleMessages(session)
  const indexOf = new Map(messages.map((message, index) => [message.id, index]))
  const selected = messageIds
    .map((id) => indexOf.get(id))
    .filter((index): index is number => typeof index === 'number')
  if (selected.length === 0) {
    return { ok: false, reason: '没有选中可以压缩的消息' }
  }
  // 把选择扩到整轮：提问和它的回答一起压缩，避免请求里出现落单的一半
  const rounds = messages.map((message, index) => {
    if (message.role === 'user' && messages[index + 1]?.role === 'assistant') {
      return [index, index + 1]
    }
    if (message.role === 'assistant' && messages[index - 1]?.role === 'user') {
      return [index - 1, index]
    }
    return [index, index]
  })
  const picked = new Set<number>()
  for (const index of selected) {
    for (const covered of rounds[index]) {
      picked.add(covered)
    }
  }
  // 只压「连着的」那几段：勾两条相隔很远的消息时，不能把中间的几百条一起吃掉
  const runs: number[][] = []
  for (const index of [...picked].sort((a, b) => a - b)) {
    const last = runs[runs.length - 1]
    if (last && index === last[last.length - 1] + 1) {
      last.push(index)
    } else {
      runs.push([index])
    }
  }
  const blocks = runs
    .map((run) => messages.slice(run[0], run[run.length - 1] + 1))
    .filter((block) => block.length > 0)
  if (blocks.length === 0) {
    return { ok: false, reason: '没有选中可以压缩的消息' }
  }
  const model = modelFor(session)
  try {
    const created: ContextCompression[] = []
    for (const [blockIndex, block] of blocks.entries()) {
      const report = onProgress
        ? (done: number, total: number) => onProgress(blockIndex * total + done, blocks.length * total)
        : undefined
      const summary = await summarizeConversation(block, model, undefined, report)
      if (!summary) {
        return { ok: false, reason: '模型没有返回摘要内容' }
      }
      created.push({
        id: 'ctx-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
        summary,
        fromId: block[0].id,
        throughId: block[block.length - 1].id,
        createdAt: Date.now(),
      })
    }
    const latest = store.getSession(sessionId)
    if (!latest || !getVisibleMessages(latest).some((message) => message.id === blocks[0][0].id)) {
      return { ok: false, reason: '压缩期间会话发生了变化' }
    }
    store.updateContextCompressions(sessionId, [
      ...(latest.contextCompressions ?? []),
      ...created,
    ])
    return { ok: true }
  } catch (error) {
    const reason = describeError(error)
    // oxlint-disable-next-line no-console -- 手动压缩失败的原因已随 toast 展示，这里留日志
    console.warn('[compaction] manual failed:', reason)
    return { ok: false, reason }
  }
}

/** 回合结束后自动触发（不阻塞） */
export const maybeCompact = async (store: CompactionStore, sessionId: string): Promise<void> => {
  const result = await compactSession(store, sessionId)
  if (!result.ok && result.reason) {
    // oxlint-disable-next-line no-console -- 自动压缩跳过属于正常路径，只记日志
    console.warn('[compaction] skipped:', result.reason)
  }
}
