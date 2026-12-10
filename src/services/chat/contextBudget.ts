import { getVisibleMessages } from './branches.js'
import { CONTEXT_WINDOW, estimateTokens } from './tokens.js'

export { CONTEXT_WINDOW } from './tokens.js'
import type { ContextCompression, Session } from './types.js'

/** 请求里除消息之外还有系统提示词、工具与快照，留一点余量再判断是否超窗 */
const REQUEST_OVERHEAD_TOKENS = 4096

/** 试算用的临时状态：恢复/解压后还没写回会话时，先按这个算一遍 */
export type ContextOverrides = {
  excluded?: readonly string[]
  compressions?: readonly ContextCompression[]
}

/**
 * 本地估算这个会话真正会发出去的 token：扣掉压缩检查点、手动压缩块与被移出上下文的消息。
 * 请求侧（reply.ts）按同样的规则拼装，所以这里的数和实际请求规模是一致的。
 */
export const estimateContextTokens = (session: Session, overrides?: ContextOverrides): number => {
  const excluded = new Set(overrides?.excluded ?? session.excludedMessageIds ?? [])
  const visible = getVisibleMessages(session).filter((message) => !excluded.has(message.id))
  const compaction = session.compaction
  const cutoff = compaction ? visible.findIndex((message) => message.id === compaction.throughId) : -1
  const covered = new Set<string>()
  let summaryTokens = 0
  for (const block of overrides?.compressions ?? session.contextCompressions ?? []) {
    const start = visible.findIndex((message) => message.id === block.fromId)
    const end = visible.findIndex((message) => message.id === block.throughId)
    if (start < 0 || end < start) {
      continue
    }
    for (let index = start; index <= end; index += 1) {
      covered.add(visible[index].id)
    }
    summaryTokens += Math.ceil(block.summary.length / 2)
  }
  const rest = (cutoff >= 0 ? visible.slice(cutoff + 1) : visible).filter(
    (message) => !covered.has(message.id)
  )
  return (compaction && cutoff >= 0 ? Math.ceil(compaction.summary.length / 2) : 0) + summaryTokens + estimateTokens(rest)
}

export const contextWindow = CONTEXT_WINDOW

/** 加上额外这几条消息后是否会超出窗口（恢复、解压、发送前的统一判断） */
export const wouldOverflowContext = (
  session: Session,
  overrides?: ContextOverrides,
  extraTokens = 0
): boolean =>
  estimateContextTokens(session, overrides) + extraTokens + REQUEST_OVERHEAD_TOKENS > CONTEXT_WINDOW
