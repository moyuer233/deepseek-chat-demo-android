import { getVisibleMessages } from './branches.js'
import { CONTEXT_WINDOW, estimateTokens } from './tokens.js'

import type { ContextCompression, Message, Session } from './types.js'

/** 请求里除消息之外还有系统提示词、工具与快照，留一点余量再判断是否超窗 */
/**
 * 请求里除消息之外还有系统提示词、工具与快照。原来按 4K 估，实测在长会话里会低估
 * 到让估算 975K 的请求被服务端判超限（2026-12-11 真机 400），改成 32K。
 */
export const REQUEST_OVERHEAD_TOKENS = 32_768

/** 试算用的临时状态：恢复/解压后还没写回会话时，先按这个算一遍 */
export type ContextOverrides = {
  excluded?: readonly string[]
  compressions?: readonly ContextCompression[]
}

/** 摘要按字符数折算 token（中文约 2 字符 1 token） */
const summaryTokens = (summary: string): number => Math.ceil(summary.length / 2)

/**
 * 把可见消息折算成 token：被自动检查点与手动压缩块替换掉的原文不计入，只计摘要。
 * 请求侧（reply.ts）按同样的规则拼装，所以这个数和实际请求规模一致。
 */
const countContextTokens = (
  visible: readonly Message[],
  compaction: Session['compaction'],
  compressions: readonly ContextCompression[]
): number => {
  const cutoff = compaction
    ? visible.findIndex((message) => message.id === compaction.throughId)
    : -1
  const covered = new Set<string>()
  let compressed = 0
  for (const block of compressions) {
    const start = visible.findIndex((message) => message.id === block.fromId)
    const end = visible.findIndex((message) => message.id === block.throughId)
    if (start < 0 || end < start) {
      continue
    }
    for (let index = start; index <= end; index += 1) {
      covered.add(visible[index].id)
    }
    compressed += summaryTokens(block.summary)
  }
  const rest = (cutoff >= 0 ? visible.slice(cutoff + 1) : visible).filter(
    (message) => !covered.has(message.id)
  )
  return (
    (compaction && cutoff >= 0 ? summaryTokens(compaction.summary) : 0) +
    compressed +
    estimateTokens(rest)
  )
}

/** 这个会话真正会发出去的 token 估算（扣掉被移出上下文的消息与压缩块） */
export const estimateContextTokens = (session: Session, overrides?: ContextOverrides): number => {
  const excluded = new Set(overrides?.excluded ?? session.excludedMessageIds ?? [])
  const visible = getVisibleMessages(session).filter((message) => !excluded.has(message.id))
  return countContextTokens(
    visible,
    session.compaction,
    overrides?.compressions ?? session.contextCompressions ?? []
  )
}

/** 加上额外这几条消息后是否会超出窗口（恢复、解压、发送前的统一判断） */
export const wouldOverflowContext = (
  session: Session,
  overrides?: ContextOverrides,
  extraTokens = 0
): boolean =>
  estimateContextTokens(session, overrides) + extraTokens + REQUEST_OVERHEAD_TOKENS > CONTEXT_WINDOW
