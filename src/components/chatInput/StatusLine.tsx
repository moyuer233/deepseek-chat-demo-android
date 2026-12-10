import { useTranslate } from '../../i18n/index.js'
import { getSession, useChatStore } from '../../services/chat/store.js'
import { contextPressure, emptyUsage, formatTokens, sessionUsage } from '../../services/chat/usage.js'
import { useTokenizer } from '../../services/chat/tokenizer.js'
import { useExactProgress } from '../../services/chat/tokens.js'
import { DshIcon } from './StatusIcons.js'
import styles from './StatusLine.module.css'

/** 输入框下方的 DSH 风格状态行：模型 / 上下文占用 / tokens / 缓存命中 / 生成性能。 */
export const StatusLine = ({ sessionId }: { sessionId: string | null }) => {
  const t = useTranslate()
  // 词表加载完成后由估算切到精确分词；之后后台分批补算，数字逐步变准，订阅两者触发重算
  useTokenizer((state) => state.ready)
  useExactProgress((state) => state.version)
  const cachedSession = useChatStore((state) => (sessionId ? state.sessionCache[sessionId] : undefined))
  const session = cachedSession ?? (sessionId ? (getSession(sessionId) ?? null) : null)
  const usage = session ? sessionUsage(session) : emptyUsage()
  const pressure = contextPressure(session)
  const lastReply = session
    ? [...session.messages].reverse().find((message) => message.role === 'assistant')
    : undefined
  const model = lastReply && lastReply.role === 'assistant' ? (lastReply.model ?? 'deepseek-flash') : 'deepseek-flash'
  const hasMessages = Boolean(session && session.messages.length > 0)
  const hasUsage = usage.requests > 0
  const percent = Math.round(pressure.ratio * 100)
  // 新会话页（没有会话或一条消息都没有）不显示状态行，避免露出模型名和 0 用量
  if (!session || session.messages.length === 0) {
    return null
  }
  return (
    <div className={styles.statusLine} aria-live="polite">
      <span className={styles.model}>
        <DshIcon name="sparkle" size={14} />
        {model}
      </span>
      {hasMessages ? (
        <span>
          <DshIcon name="context-injection-outline" size={14} />
          {t('statusContext')} {formatTokens(pressure.tokens)} / {formatTokens(pressure.window)} ({percent}%)
        </span>
      ) : null}
      {hasUsage ? (
        <span>
          <DshIcon name="data-outline" size={14} />
          {formatTokens(usage.input + usage.cacheWrite + usage.cacheRead + usage.output)} tokens
        </span>
      ) : null}
    </div>
  )
}
