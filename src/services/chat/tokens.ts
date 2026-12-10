import { exactTextTokens } from './tokenizer.js'
import type { AssistantMessage, Message } from './types.js'

export const assistantText = (message: AssistantMessage): string =>
  message.blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')

export const plainText = (message: Message): string =>
  message.role === 'user' ? message.content : assistantText(message)

/** 估算上下文时把思考块也算进去（思考会随请求回传给模型） */
const estimateText = (message: Message): string => {
  if (message.role === 'user') {
    return message.content
  }
  return message.blocks
    .map((block) => (block.type === 'text' ? block.text : block.type === 'thinking' ? block.thinking : ''))
    .join('\n')
}

/**
 * 字符 → token 的粗略换算（tokenizer 词表还没加载完或文本过长时的兜底）。
 * 中文（含全角标点）约 1.7 字符/token，其余（英文、代码）约 3.6 字符/token。
 * 这两组常数按官方 tokenizer 实测校准过（官方词表见 tokenizer.ts）：
 * 中文正文约 1.82 字符/token、英文约 4.65、代码约 2.95，估算口径宁可略高估。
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

/** 一段文本的 token 数：词表就绪后用官方 tokenizer 精确算，否则退回字符估算 */
export const estimateTextTokens = (text: string): number => exactTextTokens(text) ?? heuristicTextTokens(text)

/** 每条消息的 token 数缓存：内容长度没变就直接复用，避免每次渲染都重新分词 */
const messageTokenCache = new WeakMap<Message, { length: number; tokens: number }>()

const messageTextLength = (message: Message): number =>
  message.role === 'user'
    ? message.content.length
    : message.blocks.reduce(
        (sum, block) =>
          sum + (block.type === 'text' ? block.text.length : block.type === 'thinking' ? block.thinking.length : 0),
        0
      )

/** 单条消息的 token 数（含固定开销） */
export const messageTokens = (message: Message): number => {
  const length = messageTextLength(message)
  const cached = messageTokenCache.get(message)
  if (cached && cached.length === length) {
    return cached.tokens
  }
  const tokens = estimateTextTokens(estimateText(message)) + MESSAGE_OVERHEAD_TOKENS
  messageTokenCache.set(message, { length, tokens })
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
