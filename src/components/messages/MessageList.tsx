import clsx from 'clsx'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import { useTranslate } from '../../i18n/index.js'
import {
  buildMessageVersions,
  getVisibleMessages,
  type MessageVersions,
} from '../../services/chat/branches.js'
import { selectMessageVersion } from '../../services/chat/store.js'
import type { Session } from '../../services/chat/types.js'
import { IconChevronDownOutline20 } from '../base/icons.js'
import { closeSearchPanel } from '../search/searchPanelState.js'
import { AssistantMessage } from './AssistantMessage.js'
import { ScrollToBottomContext } from './scrollContext.js'
import { UserMessage } from './UserMessage.js'
import type { Message } from '../../services/chat/types.js'

/**
 * 会话共用可重试的附件上传失败入口，覆盖当前提问与历史消息中的附件。
 * 点击后按失败的回答重新补传附件并请求。
 */
const getUploadRetryId = (messages: Message[], streaming: boolean) => {
  const last = messages.at(-1)
  return !streaming &&
    last?.role === 'assistant' &&
    last.status === 'error' &&
    last.error?.kind === 'upload' &&
    last.error.retryable
    ? last.id
    : null
}
import styles from './MessageList.module.css'

/** 距底部小于该值时视为在底部，流式内容增长时跟随 */
const STICKY_THRESHOLD = 40
const EMPTY_VERSIONS: MessageVersions = { ids: [], index: -1 }
/** 首屏只渲染最近这么多条；更早的消息按「显示更早」逐批展开，避免长会话一次解析上百条 Markdown */
const PAGE_SIZE = 25

export const MessageList = ({
  session,
  streaming,
  composer,
  dock,
}: {
  session: Session
  streaming: boolean
  /** 悬浮层：输入框。浮在消息列表上，消息可滚到它下面 */
  composer: React.ReactNode
  /** 固定层：底部占位的一行（如「回答由 AI 生成」提示），不悬浮、不盖消息 */
  dock?: React.ReactNode
}) => {
  const isMobile = useIsMobile()
  const t = useTranslate()
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const stickyRef = useRef(true)
  const scrollTopRef = useRef(0)
  const restoreScrollRef = useRef<{ messageId: string; top: number } | null>(null)
  // 输入框是悬浮在消息列表之上的（官方 ChatFloatingToolViewV2 的做法），它的高度决定
  // 三件事：列表底部要留多少空白、按钮浮在多高、渐变遮罩从哪里开始。用 ResizeObserver 实测，
  // 因为多行输入、状态行显隐、键盘弹出时这个高度都会变。
  const footerRef = useRef<HTMLDivElement>(null)
  const dockRef = useRef<HTMLDivElement>(null)
  const [composerHeight, setComposerHeight] = useState(0)
  const [dockHeight, setDockHeight] = useState(0)
  // 是否停在底部。离开底部才显示「转至底部」——官方 2.10.1 的显示条件同样是「不在底部」
  // （vr1.java:2020 附近：(正在滚动 || 滚动偏移 > 0) && 滚动比例 > 0）
  const [atBottom, setAtBottom] = useState(true)
  const messages = getVisibleMessages(session)
  const [previousVersions, setPreviousVersions] = useState(() =>
    buildMessageVersions(session, new Map())
  )
  // 首屏渲染的可见窗口大小。用「会话 id 参与的状态」而不是 effect 重置：
  // effect 在 render 之后执行，切会话第一帧会拿上一个会话展开后的旧窗口去渲染，
  // 正好是本要避免的全量解析，随后又缩回一页（双倍解析 + 闪烁）。
  const [windowState, setWindowState] = useState({ sessionId: session.id, count: PAGE_SIZE })
  const windowCount = windowState.sessionId === session.id ? windowState.count : PAGE_SIZE
  const setWindowCount = (next: number | ((count: number) => number)) =>
    setWindowState((state) => {
      const base = state.sessionId === session.id ? state.count : PAGE_SIZE
      return { sessionId: session.id, count: typeof next === 'function' ? next(base) : next }
    })
  const versions = useMemo(
    () => buildMessageVersions(session, previousVersions),
    [session, previousVersions]
  )
  if (versions !== previousVersions) {
    setPreviousVersions(versions)
  }
  const lastMessageId = messages.at(-1)?.id
  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (el && stickyRef.current) {
      el.scrollTop = el.scrollHeight
      scrollTopRef.current = el.scrollTop
    }
  }, [])

  // 点按钮是明确的「我要到底部」意图，与自动跟随不同，这里不看 stickyRef。
  // 平滑滚动期间 scrollTop 单调增大，onScroll 里的跟随判断不会把 sticky 又置回 false。
  const jumpToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    stickyRef.current = true
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [])

  // 内容、键盘和输入框高度变化时，继续遵循当前跟随状态。
  useLayoutEffect(() => {
    const content = contentRef.current
    const scroll = scrollRef.current
    if (!content || !scroll) {
      return
    }
    const observer = new ResizeObserver(scrollToBottom)
    observer.observe(content)
    observer.observe(scroll)
    return () => observer.disconnect()
  }, [isMobile, scrollToBottom])

  // 切换版本后将选择器留在原位置，避免回答长短变化导致操作区跳出视口。
  useLayoutEffect(() => {
    const anchor = restoreScrollRef.current
    const scroll = scrollRef.current
    if (anchor && scroll) {
      const switcher = scroll.querySelector<HTMLElement>(
        `[data-message-version="${CSS.escape(anchor.messageId)}"]`
      )
      if (switcher) {
        scroll.scrollTop += switcher.getBoundingClientRect().top - anchor.top
      }
      restoreScrollRef.current = null
      return
    }
    stickyRef.current = true
    scrollToBottom()
  }, [session.id, lastMessageId, scrollToBottom])

  useEffect(closeSearchPanel, [session.id, lastMessageId])

  useLayoutEffect(() => {
    const el = footerRef.current
    if (!el) {
      return
    }
    const measure = () => setComposerHeight(el.offsetHeight)
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    measure()
    return () => observer.disconnect()
  }, [])

  // 底部固定行（提示文案）的高度：悬浮层要避开它，否则输入框会压在这行字上
  useLayoutEffect(() => {
    const el = dockRef.current
    if (!el) {
      setDockHeight(0)
      return
    }
    const measure = () => setDockHeight(el.offsetHeight)
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    measure()
    return () => observer.disconnect()
  }, [dock])

  // 切会话后一律回到「跟随底部」，避免上一个会话的离开底部状态把按钮残留在新会话里
  useLayoutEffect(() => {
    setAtBottom(true)
  }, [session.id])

  const selectVersion = useCallback(
    (messageId: string, anchorTop: number) => {
      if (streaming) {
        return
      }
      restoreScrollRef.current = { messageId, top: anchorTop }
      stickyRef.current = false
      closeSearchPanel()
      selectMessageVersion(session.id, messageId)
    },
    [session.id, streaming]
  )

  // 跨移动端断点时切换滚动层，并保持输入框及当前阅读位置。
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    if (stickyRef.current) {
      scrollToBottom()
    } else {
      el.scrollTop = scrollTopRef.current
    }
    const onScroll = () => {
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < STICKY_THRESHOLD
      // 仅在用户向上滚动时停止跟随底部，布局或内容增高时保持跟随状态。
      if (nearBottom) {
        stickyRef.current = true
      } else if (el.scrollTop < scrollTopRef.current) {
        stickyRef.current = false
      }
      scrollTopRef.current = el.scrollTop
      setAtBottom(nearBottom)
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [isMobile, scrollToBottom])

  const lastIndex = messages.length - 1
  const uploadRetryId = getUploadRetryId(messages, streaming)
  // 可见窗口：从末尾往前取 visibleCount 条，开头补一个「显示更早」按钮
  const visibleCount = Math.min(messages.length, windowCount)
  const startIndex = messages.length - visibleCount
  const hiddenCount = startIndex
  const shown = startIndex > 0 ? messages.slice(startIndex) : messages
  return (
    <ScrollToBottomContext.Provider value={scrollToBottom}>
      {/* 官方是「悬浮」结构：消息列表占满整高，输入框浮在它上面（消息可以滚到输入框
          下方被渐变盖住），「转至底部」按钮也浮在输入框上方。--composer-height 是实测的
          输入框高度，列表底部留白、按钮高度、遮罩位置都用它算。 */}
      <div
        className={styles.stage}
        style={
          {
            '--composer-height': composerHeight + 'px',
            '--dock-height': dockHeight + 'px',
          } as React.CSSProperties
        }
      >
        {/* 滚动区单独包一层，作为「转至底部」按钮的定位父级：
            否则按钮会相对整个 stage（含输入框）定位，压到发送按钮上 */}
        <div className={styles.scrollArea}>
        <div ref={isMobile ? undefined : scrollRef} className={styles.container}>
        <div ref={isMobile ? scrollRef : undefined} className={styles.scroll}>
          <div ref={contentRef} className={styles.column}>
            {hiddenCount > 0 ? (
              <button
                type="button"
                className={styles.loadEarlier}
                onClick={() => {
                  // 记录当前高度，展开后把视口保持在原来的那条消息上
                  const el = scrollRef.current
                  const before = el?.scrollHeight ?? 0
                  const beforeTop = el?.scrollTop ?? 0
                  setWindowCount((count) => count + PAGE_SIZE)
                  const restore = () => {
                    if (!el) {
                      return
                    }
                    el.scrollTop = beforeTop + (el.scrollHeight - before)
                  }
                  // 同步渲染的高度能立刻算准；图片/图表是异步增高的，
                  // 再等一帧补一次，避免视口漂移
                  requestAnimationFrame(() => {
                    restore()
                    requestAnimationFrame(restore)
                  })
                }}
              >
                {t('loadEarlierMessages', { count: Math.min(hiddenCount, PAGE_SIZE) })}
              </button>
            ) : null}
            {shown.map((message, offset) => {
              const index = startIndex + offset
              return message.role === 'user' ? (
                <UserMessage
                  key={message.id}
                  sessionId={session.id}
                  message={message}
                  retryUploadId={uploadRetryId}
                  isFirst={index === 0}
                  isLast={index === lastIndex || index === lastIndex - 1}
                  busy={streaming}
                  versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                  onSelectVersion={selectVersion}
                />
              ) : (
                <AssistantMessage
                  key={message.id}
                  sessionId={session.id}
                  message={message}
                  isLast={index === lastIndex}
                  streaming={streaming && index === lastIndex}
                  busy={streaming}
                  versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                  onSelectVersion={selectVersion}
                />
              )
            })}
          </div>
        </div>
        </div>
        <button
          type="button"
          className={clsx(styles.jumpBottom, !atBottom && styles.jumpBottomVisible)}
          aria-label={t('goToBottom')}
          title={t('goToBottom')}
          onClick={jumpToBottom}
        >
          <IconChevronDownOutline20 />
        </button>
        </div>
        <div ref={footerRef} className={styles.footerSlot}>
          {composer}
        </div>
        <div ref={dockRef} className={styles.dockSlot}>
          {dock}
        </div>
      </div>
    </ScrollToBottomContext.Provider>
  )
}
