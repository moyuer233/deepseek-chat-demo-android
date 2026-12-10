import { REQUEST_OVERHEAD_TOKENS, estimateContextTokens } from './contextBudget.js'
import { CONTEXT_WINDOW, estimateTokens } from './tokens.js'
import { getVisibleMessages } from './branches.js'
import type { AssistantMessage, Session } from './types.js'

/** DeepSeek 官方价（CNY / 百万 token），2026-08-17 起；高峰价为基准 */
const PRICE = { input: 2, cacheRead: 0.04, output: 8 }
const OFF_PEAK_MULTIPLIER = 0.5

/** 北京时间工作日 09:00-12:00、14:00-18:00 为高峰，其余半价 */
export const isPeakTime = (time: number): boolean => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    weekday: 'short',
    hour: '2-digit',
    hour12: false,
    hourCycle: 'h23',
  }).formatToParts(new Date(time))
  const weekday = parts.find((part) => part.type === 'weekday')?.value ?? ''
  const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? '0')
  if (weekday === 'Sat' || weekday === 'Sun') {
    return false
  }
  return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18)
}

export type UsageStats = {
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  peakCost: number
  offPeakCost: number
  totalCost: number
  requests: number
}

export const emptyUsage = (): UsageStats => ({
  input: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
  peakCost: 0,
  offPeakCost: 0,
  totalCost: 0,
  requests: 0,
})

export const sessionUsage = (session: Session): UsageStats => {
  const stats = emptyUsage()
  for (const message of session.messages) {
    if (message.role !== 'assistant' || !message.usage) {
      continue
    }
    const usage = message.usage
    const cost =
      ((usage.input_tokens + usage.cache_creation_input_tokens) * PRICE.input +
        usage.cache_read_input_tokens * PRICE.cacheRead +
        usage.output_tokens * PRICE.output) /
      1_000_000
    stats.input += usage.input_tokens
    stats.cacheRead += usage.cache_read_input_tokens
    stats.cacheWrite += usage.cache_creation_input_tokens
    stats.output += usage.output_tokens
    stats.requests += 1
    if (isPeakTime(message.createdAt)) {
      stats.peakCost += cost
    } else {
      stats.offPeakCost += cost * OFF_PEAK_MULTIPLIER
    }
  }
  stats.totalCost = stats.peakCost + stats.offPeakCost
  return stats
}

/**
 * 上下文占用：取两个口径的较大值，保证「显示满了」和「发不出去」始终同时出现。
 *
 * - API 口径：最近一次请求的规模，按官方 token 用量口径＝提示词（未缓存输入 + 缓存读取 + 缓存写入）
 *   ＋那次回复自己生成的 token（官方算法里输出也计入用量），再补上之后新增、还没进过请求的消息；
 *   它包含图片、工具与历史思考；
 * - 本地口径：和发送前的超限判断完全同一套（含压缩摘要、剔除移出上下文的消息 + 请求余量），
 *   字符换算刻意偏高估，所以在接近上限时会略高于 API 实测。
 *
 * 只显示 API 口径的话，会出现「发送已被拦下、状态行却还写着 92%」（1.3.1 修复）。
 * 但压缩或删除发生在上一次请求之后时，API 口径还停在旧规模，压完数字不降会让人以为没生效；
 * 所以只要存在压缩块或被移出上下文的消息，就按本地口径显示（用户 2026-12-11 选定）。
 */
export const contextPressure = (session: Session | null) => {
  let apiTokens = 0
  const excluded = new Set(session?.excludedMessageIds ?? [])
  const visible = session
    ? getVisibleMessages(session).filter((message) => !excluded.has(message.id))
    : []
  const lastUsage: AssistantMessage | undefined = [...visible]
    .reverse()
    .find((message): message is AssistantMessage => message.role === 'assistant' && Boolean(message.usage))
  if (lastUsage?.usage) {
    const usage = lastUsage.usage
    apiTokens =
      usage.input_tokens +
      usage.cache_read_input_tokens +
      usage.cache_creation_input_tokens +
      // 这一轮回答本身也会成为下一轮上下文的一部分（官方用量 = 缓存命中 + 未命中 + 输出）
      usage.output_tokens
    // 这条回答之后又新增、还没进过请求的消息
    const usageIndex = visible.lastIndexOf(lastUsage)
    if (usageIndex >= 0) {
      apiTokens += estimateTokens(visible.slice(usageIndex + 1))
    }
  }
  const localTokens = session ? estimateContextTokens(session) + REQUEST_OVERHEAD_TOKENS : 0
  const structureChanged = Boolean(
    session &&
      (session.compaction ||
        (session.contextCompressions?.length ?? 0) > 0 ||
        (session.excludedMessageIds?.length ?? 0) > 0)
  )
  // 不封顶：只要超过窗口就如实显示（例如 1.3M / 1M），否则压掉一段后数值仍被夹在 1M，
  // 界面上永远看到「1M / 1M (100%)」，压缩和移除上下文看起来完全没生效。
  const tokens = structureChanged ? localTokens : Math.max(apiTokens, localTokens)
  return { tokens, window: CONTEXT_WINDOW, ratio: tokens / CONTEXT_WINDOW }
}

export const formatTokens = (value: number): string => {
  // 别把 1.01M 和 1.05M 都写成「1M」——分母是 1.05M 时，两位小数才不会出现「1M / 1M (96%)」
  // 这种自相矛盾的显示。
  const trim = (scaled: number, digits: number) => {
    const text = scaled.toFixed(digits)
    return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text
  }
  if (value >= 1_000_000) {
    return trim(value / 1_000_000, 2) + 'M'
  }
  if (value >= 1_000) {
    return trim(value / 1_000, 1) + 'K'
  }
  return String(value)
}

export const formatMoney = (value: number): string => {
  if (value === 0) {
    return '¥0'
  }
  return value >= 1 ? '¥' + value.toFixed(2) : '¥' + value.toFixed(4)
}
