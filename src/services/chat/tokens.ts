import { create } from 'zustand'
import { loadTokenCounts, saveTokenCounts } from './db.js'
import { exactTextTokens, isTokenizerReady, loadTokenizer } from './tokenizer.js'
import type { AssistantMessage, Message } from './types.js'

export const assistantText = (message: AssistantMessage): string =>
  message.blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')

export const plainText = (message: Message): string =>
  message.role === 'user' ? message.content : assistantText(message)

/**
 * 单个附件按多少 token 估（图片/文档走 Files API，服务端按图计价，这里取一个偏高的常数）。
 * 用等长占位符折算字符，这样它和正文走同一条估算路径、长度口径也一致。
 */
const FILE_TOKENS = 1500
/** heuristicTextTokens 里非中文字符约 3.6 字符/token */
const PLACEHOLDER_CHARS_PER_TOKEN = 3.6

/**
 * 估算的必须是「请求里实际会发出去的东西」，否则会出现「显示 93% 却被服务端判超限」。
 * 逐个字段对齐 reply.ts 的 toUserParam / toAssistantParam：
 * - 用户消息：正文 + 附件（图片/文档会真的随请求发出去）
 * - 回答：正文 + read_link 的调用参数 + 抓回来的网页正文；
 *   历史思考不回传（只有续写那条 prefix 带思考），所以不计。
 */
const estimateText = (message: Message): string => {
  if (message.role === 'user') {
    const placeholders =
      message.files.length > 0
        ? 'x'.repeat(Math.ceil(message.files.length * FILE_TOKENS * PLACEHOLDER_CHARS_PER_TOKEN))
        : ''
    return message.content + placeholders
  }
  return message.blocks
    .map((block) => {
      if (block.type === 'text') {
        return block.text
      }
      if (block.type === 'server_tool_use') {
        return JSON.stringify(block.input ?? {})
      }
      if (block.type === 'web_fetch_tool_result') {
        // 只有带签名的 read_link 结果会原样回传，服务端拿它把整页正文拼回上下文
        if (block.kind === 'read_link' && block.content && 'content' in block.content) {
          return JSON.stringify(block.content)
        }
        return ''
      }
      return ''
    })
    .join('\n')
}

/**
 * 字符 → token 的粗略换算（词表还没加载完、或这条消息还没算过时的兜底）。
 * 中文（含全角标点）约 1.7 字符/token，其余（英文、代码）约 3.6 字符/token。
 * 常数按官方 tokenizer 实测校准（见 tokenizer.ts）：中文约 1.82 字符/token、
 * 英文约 4.65、代码约 2.95，估算口径宁可略高估。
 */
const CJK = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/
const CJK_CHARS_PER_TOKEN = 1.7
const OTHER_CHARS_PER_TOKEN = 3.6
/** 每条消息的角色/分隔开销（OpenAI 兼容协议的经验值） */
const MESSAGE_OVERHEAD_TOKENS = 8

export const heuristicTextTokens = (text: string): number => {
  let cjk = 0
  for (const char of text) {
    if (CJK.test(char)) {
      cjk += 1
    }
  }
  const other = text.length - cjk
  return Math.ceil(cjk / CJK_CHARS_PER_TOKEN + other / OTHER_CHARS_PER_TOKEN)
}

/** 渲染路径上的 token 估算：永远只做字符换算，绝不在渲染时跑 BPE */
export const estimateTextTokens = (text: string): number => heuristicTextTokens(text)

/**
 * token 计数的口径版本：换 tokenizer、改计费规则（例如把思考块拆开算）都要改它，
 * 旧版本存下来的数字会被忽略并重算。
 */
export const TOKEN_COUNT_MODEL = 'deepseek-v4-2'

type CachedTokens = { length: number; tokens: number; exact: boolean }

/** 每条消息的 token 数缓存：内容长度没变就直接复用，避免每次渲染都重新算 */
const messageTokenCache = new WeakMap<Message, CachedTokens>()

/**
 * 库里存下来的精确计数（消息 id → 长度 + token 数）。
 * 启动时后台整表读进来，一个会话只要正文没变就完全不用再分词。
 */
const storedCounts = new Map<string, { length: number; tokens: number }>()

/** 后台补算进度：每完成一批 +1，界面订阅它把估算换成精确值 */
export const useExactProgress = create(() => ({ version: 0 }))

/** 待补算的消息 */
const pending = new Set<Message>()
let flushing = false
let lastNotify = 0

/** 待落库的计数：算好一批就攒起来，短时间内的多次改动合成一次写入 */
const unsaved = new Map<string, { length: number; tokens: number }>()
let saveTimer: ReturnType<typeof setTimeout> | undefined

const messageTextLength = (message: Message): number =>
  message.role === 'user'
    ? message.content.length
    : message.blocks.reduce(
        (sum, block) =>
          sum + (block.type === 'text' ? block.text.length : block.type === 'thinking' ? block.thinking.length : 0),
        0
      )

const notify = (force: boolean) => {
  const now = Date.now()
  if (!force && now - lastNotify < 120) {
    return
  }
  lastNotify = now
  useExactProgress.setState((state) => ({ version: state.version + 1 }))
}

const flushSaved = () => {
  saveTimer = undefined
  if (unsaved.size === 0) {
    return
  }
  const rows = [...unsaved.entries()].map(([id, count]) => ({ id, length: count.length, tokens: count.tokens, model: TOKEN_COUNT_MODEL }))
  unsaved.clear()
  void saveTokenCounts(rows).catch(() => {
    // 写不进去不影响本次会话的显示，下次启动这条消息重算一次即可
  })
}

const scheduleSave = (id: string, count: { length: number; tokens: number }) => {
  unsaved.set(id, count)
  if (saveTimer === undefined) {
    saveTimer = setTimeout(flushSaved, 800)
  }
}

const remember = (message: Message, length: number, tokens: number) => {
  messageTokenCache.set(message, { length, tokens, exact: true })
  const count = { length, tokens }
  storedCounts.set(message.id, count)
  scheduleSave(message.id, count)
}

/**
 * 启动时把库里的计数读进内存：读不到就全部按需重算，不影响使用。
 * 读完后通知界面刷新（估算 → 精确）。
 */
export const hydrateTokenCounts = async (): Promise<void> => {
  try {
    for (const row of await loadTokenCounts()) {
      if (row.model === TOKEN_COUNT_MODEL) {
        storedCounts.set(row.id, { length: row.length, tokens: row.tokens })
      }
    }
  } catch {
    // 读取失败：退回按需重算
  }
  notify(true)
}

/**
 * 每帧最多算 10ms，算完一批就攒进待保存队列并通知界面刷新。
 * 百万字符的会话在手机上一共要几百毫秒，被切成几十片后不再卡住滚动与点击。
 */
const flushExact = () => {
  const start = performance.now()
  let changed = false
  while (pending.size > 0 && performance.now() - start < 10) {
    const iterator = pending.values().next()
    if (iterator.done) {
      break
    }
    const message = iterator.value
    pending.delete(message)
    const length = messageTextLength(message)
    // 本地已经有这条消息的计数（例如刚重启、或另一处已经算过）就直接复用，不再分词
    const stored = storedCounts.get(message.id)
    if (stored && stored.length === length) {
      messageTokenCache.set(message, { length, tokens: stored.tokens, exact: true })
      continue
    }
    const text = estimateText(message)
    const exact = exactTextTokens(text)
    if (exact === null) {
      // 词表没就绪或单条过长：先按估算记下，下次启动再试；不标精确，避免反复入队
      messageTokenCache.set(message, {
        length,
        tokens: heuristicTextTokens(text) + MESSAGE_OVERHEAD_TOKENS,
        exact: false,
      })
      continue
    }
    remember(message, length, exact + MESSAGE_OVERHEAD_TOKENS)
    changed = true
  }
  if (changed) {
    notify(pending.size === 0)
  }
  if (pending.size > 0) {
    setTimeout(flushExact, 16)
  } else {
    flushing = false
  }
}

const scheduleExact = (message: Message) => {
  if (!isTokenizerReady()) {
    return
  }
  // 已有本地计数时不排队
  const stored = storedCounts.get(message.id)
  if (stored && stored.length === messageTextLength(message)) {
    return
  }
  // 正在生成的消息还在变长，等定稿再算，免得边打字边分词
  if (message.role === 'assistant' && (message.status === 'pending' || message.status === 'streaming')) {
    return
  }
  pending.add(message)
  if (flushing) {
    return
  }
  flushing = true
  setTimeout(flushExact, 0)
}

/**
 * 手动重算（设置 → 对话 → 重新计算上下文占比）：
 * 按官方分词把当前会话的消息重新算一遍并写回本地计数；每算 12ms 让出一次主线程，
 * 免得长会话点一下卡住界面。
 */
export const recalculateTokens = async (messages: Message[]): Promise<number> => {
  await loadTokenizer()
  const start = performance.now()
  let counted = 0
  for (const message of messages) {
    const length = messageTextLength(message)
    const exact = exactTextTokens(estimateText(message))
    if (exact !== null) {
      remember(message, length, exact + MESSAGE_OVERHEAD_TOKENS)
      counted += 1
    }
    if (performance.now() - start > 12) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }
  notify(true)
  return counted
}

/** 单条消息的 token 数（含固定开销）：库里有且正文没变就直接用，否则先估算再后台补算 */
export const messageTokens = (message: Message): number => {
  const length = messageTextLength(message)
  const stored = storedCounts.get(message.id)
  if (stored && stored.length === length) {
    const cached = messageTokenCache.get(message)
    if (!cached || cached.length !== length || !cached.exact) {
      messageTokenCache.set(message, { length, tokens: stored.tokens, exact: true })
    }
    return stored.tokens
  }
  const cached = messageTokenCache.get(message)
  if (cached && cached.length === length) {
    if (!cached.exact) {
      scheduleExact(message)
    }
    return cached.tokens
  }
  const tokens = heuristicTextTokens(estimateText(message)) + MESSAGE_OVERHEAD_TOKENS
  messageTokenCache.set(message, { length, tokens, exact: false })
  scheduleExact(message)
  return tokens
}

/** 估算一批消息的 token 总数（含每条的固定开销） */
export const estimateTokens = (messages: Message[]): number =>
  messages.reduce((sum, message) => sum + messageTokens(message), 0)

/** 官方 /models 声明：deepseek-flash 与 deepseek-v4-pro 均为 1M 上下文 */
export const CONTEXT_WINDOW = 1_048_576
/** 阈值比例：DSH 默认 0.8 */
export const DEFAULT_THRESHOLD_RATIO = 0.8
/** 最近内容保留比例：DSH 默认 0.16 */
export const DEFAULT_RETAIN_RATIO = 0.16
/**
 * 给模型输出预留的 token 数。上下文窗口是「输入 + 输出」共用的，
 * 算阈值时必须先扣掉这部分，否则会出现「该压缩了，但压完仍然塞不下输出」。
 * DeepSeek 输出上限一般 8k，这里取 16k 留余量。
 */
const RESERVED_COMPLETION_TOKENS = 16_384
/**
 * 额外安全余量（DSH 的 headroomTokens 默认 65536）。
 * 在阈值与真实上限之间留一段缓冲，避免 token 估算误差把请求顶到边界。
 * 小窗口模型下自动收缩到窗口的 10%，不会把预算吃光。
 */
const DEFAULT_HEADROOM_TOKENS = 65_536

/**
 * 计算压缩阈值与保留量，照 DSH compaction-basic 的三层预算：
 *   messageBudget  = 窗口 − 输出预留
 *   pressureBudget = messageBudget − headroom
 *   threshold      = min(窗口 × ratio, pressureBudget)
 * 取 min 是为了小窗口下也安全：headroom 可能大于窗口本身。
 */
export const resolveBudgets = (
  contextWindow: number,
  thresholdRatio = DEFAULT_THRESHOLD_RATIO,
  retainRatio = DEFAULT_RETAIN_RATIO
) => {
  const messageBudget = Math.max(1, contextWindow - RESERVED_COMPLETION_TOKENS)
  const headroom = Math.min(DEFAULT_HEADROOM_TOKENS, Math.floor(contextWindow * 0.1))
  const pressureBudget = Math.max(1, messageBudget - headroom)
  const thresholdTokens = Math.floor(Math.min(contextWindow * thresholdRatio, pressureBudget))
  const retainTokens = Math.floor(messageBudget * retainRatio)
  return {
    messageBudget,
    headroom,
    thresholdTokens,
    // 保留量必须小于阈值，否则一次压缩会把「该压缩的量」又原样留下
    retainTokens: Math.min(retainTokens, Math.max(0, thresholdTokens - 1)),
  }
}

/** 默认窗口下的阈值（供设置项默认值使用） */
export const DEFAULT_THRESHOLD_TOKENS = resolveBudgets(CONTEXT_WINDOW).thresholdTokens
