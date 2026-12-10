import clsx from 'clsx'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import { useTranslate } from '../../i18n/index.js'
import {
  buildMessageVersions,
  getVisibleMessages,
  type MessageVersions,
} from '../../services/chat/branches.js'
import {
  removeContextCompression,
  selectMessageVersion,
  setMessagesExcluded,
} from '../../services/chat/store.js'
import { useSettings } from '../../services/settings.js'
import type { Session } from '../../services/chat/types.js'
import { IconChevronDownOutline20 } from '../base/icons.js'
import { closeSearchPanel } from '../search/searchPanelState.js'
import { AssistantMessage } from './AssistantMessage.js'
import { ScrollToBottomContext } from './scrollContext.js'
import { UserMessage } from './UserMessage.js'
import type { ContextCompression, Message } from '../../services/chat/types.js'

/** 主会话列表的一行：单条消息，或一段被折叠的「已删除 / 已压缩」消息 */
type ChatRow =
  | { key: string; kind: 'message'; message: Message }
  | { key: string; kind: 'excluded'; messages: Message[] }
  | { key: string; kind: 'compressed'; messages: Message[]; block: ContextCompression }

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
/** 还没量过高度的消息按这个估；量到真值后会被替换 */
const ESTIMATED_ITEM_HEIGHT = 120
/** 视口上下各多挂这么多像素，滚动时不至于露出一片空白 */
const OVERSCAN_PX = 600
/** 首次渲染还不知道视口高度时，先挂最后这么多条（紧接着会滚到底并量出真值） */
const INITIAL_WINDOW = 12
/** 关掉虚拟滚动时只渲染最近这么多条，更早的用顶部按钮展开（1.2.1 的老方案） */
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
  // 虚拟滚动是可关的：关掉后走全量渲染（不测高、不绝对定位），长会话变慢但滚动位置绝对稳定
  const virtualScroll = useSettings((state) => state.virtualScroll)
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
  // 主会话里被删除 / 被压缩的段落默认折叠，点标题展开
  const [expandedBlocks, setExpandedBlocks] = useState<Set<string>>(() => new Set())
  const messages = getVisibleMessages(session)
  const [previousVersions, setPreviousVersions] = useState(() =>
    buildMessageVersions(session, new Map())
  )
  const versions = useMemo(
    () => buildMessageVersions(session, previousVersions),
    [session, previousVersions]
  )
  if (versions !== previousVersions) {
    setPreviousVersions(versions)
  }

  // ——— 虚拟滚动 ———
  // 官方用 Compose LazyColumn，只组合视口内的 item。这里同理：消息按实测高度绝对定位，
  // 只挂载视口 ± OVERSCAN_PX 之内的那些，其余用一块定高的占位撑住滚动条长度。
  // 之前「只渲染最近 25 条 + 显示更早」的临时方案因此可以去掉。
  const heightsRef = useRef(new Map<string, number>())
  const itemElsRef = useRef(new Map<string, HTMLElement>())
  const observerRef = useRef<ResizeObserver | null>(null)
  const anchorRef = useRef<{ id: string; top: number } | null>(null)
  const frameRef = useRef(0)
  const measureFrameRef = useRef(0)
  // 每条消息的 ref 回调缓存：每帧新建函数会让 React 先 detach 再 attach，
  // 造成 observer 反复断开重连，视觉上就是闪
  const refCache = useRef(new Map<string, (el: HTMLDivElement | null) => void>())
  const [measureVersion, setMeasureVersion] = useState(0)
  const [viewport, setViewport] = useState({ top: 0, height: 0 })
  // 关掉虚拟滚动时的可见窗口。用「会话 id 参与的状态」而不是 effect 重置：
  // effect 在 render 之后执行，切会话第一帧会拿上一个会话展开后的旧窗口去渲染，
  // 正好是本要避免的全量解析，随后又缩回一页（双倍解析 + 闪烁）。
  const [windowState, setWindowState] = useState({ sessionId: session.id, count: PAGE_SIZE })
  const windowCount = windowState.sessionId === session.id ? windowState.count : PAGE_SIZE
  const setWindowCount = (next: number | ((count: number) => number)) =>
    setWindowState((state) => {
      const base = state.sessionId === session.id ? state.count : PAGE_SIZE
      return { sessionId: session.id, count: typeof next === 'function' ? next(base) : next }
    })

  useEffect(
    () => () => {
      if (measureFrameRef.current) {
        cancelAnimationFrame(measureFrameRef.current)
        measureFrameRef.current = 0
      }
    },
    []
  )

  // 测量结果合并到下一帧再提交：ResizeObserver 一次会给出多条，
  // 每条都 setState 会在进入会话时连着重渲染，看起来就是文字疯狂闪烁。
  const queueMeasure = useCallback(() => {
    if (measureFrameRef.current) {
      return
    }
    measureFrameRef.current = requestAnimationFrame(() => {
      measureFrameRef.current = 0
      setMeasureVersion((version) => version + 1)
    })
  }, [])

  /** 量一条消息的真实高度，变了返回 true（0.5px 内抖动忽略，避免反复提交） */
  const measureItem = useCallback((el: HTMLElement) => {
    const id = el.dataset.mid
    if (!id) {
      return false
    }
    const height = el.getBoundingClientRect().height
    const previous = heightsRef.current.get(id)
    if (height <= 0 || (previous !== undefined && Math.abs(previous - height) < 0.5)) {
      return false
    }
    heightsRef.current.set(id, height)
    return true
  }, [])

  /** 记下视口顶部附近的那条消息，高度变化后用它把阅读位置钉住 */
  const captureAnchor = useCallback(() => {
    const scroll = scrollRef.current
    if (!scroll || stickyRef.current) {
      return null
    }
    const scrollTop = scroll.getBoundingClientRect().top
    let chosen: { id: string; top: number } | null = null
    for (const [id, el] of itemElsRef.current) {
      const top = el.getBoundingClientRect().top - scrollTop
      if (top + el.offsetHeight <= 0) {
        continue
      }
      if (!chosen || top < chosen.top) {
        chosen = { id, top }
      }
    }
    return chosen
  }, [])

  // 一个 ResizeObserver 管所有已挂载的消息：流式输出、图片加载、折叠展开都会改高度
  useLayoutEffect(() => {
    const observer = new ResizeObserver((entries) => {
      if (!anchorRef.current) {
        anchorRef.current = captureAnchor()
      }
      let changed = false
      for (const entry of entries) {
        if (measureItem(entry.target as HTMLElement)) {
          changed = true
        }
      }
      if (changed) {
        queueMeasure()
      }
    })
    observerRef.current = observer
    for (const el of itemElsRef.current.values()) {
      observer.observe(el)
    }
    return () => {
      observer.disconnect()
      observerRef.current = null
    }
  }, [captureAnchor, measureItem, queueMeasure])

  const getItemRef = (id: string) => {
    const cached = refCache.current.get(id)
    if (cached) {
      return cached
    }
    const callback = (el: HTMLDivElement | null) => {
      const previous = itemElsRef.current.get(id)
      if (previous && previous !== el) {
        observerRef.current?.unobserve(previous)
        itemElsRef.current.delete(id)
      }
      if (!el) {
        return
      }
      // 上翻时新挂载的消息都在视口上方：量准它们的高度会改变整列长度，
      // 不先钉住锚点就会看到内容整体窜动，甚至一下窜到会话顶部。
      if (!anchorRef.current) {
        anchorRef.current = captureAnchor()
      }
      itemElsRef.current.set(id, el)
      // 新挂载的消息先按估算高度定位，量到真值后整列会顺移——那就是滚动时的闪烁。
      // 所以在提交阶段同步量一次并立刻提交：React 会在绘制前重排，第一帧就是准的。
      // observe() 的回调要等这一帧布局算完才来，来不及。
      if (measureItem(el)) {
        setMeasureVersion((version) => version + 1)
      }
      observerRef.current?.observe(el)
    }
    refCache.current.set(id, callback)
    return callback
  }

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
  }, [session.id, messages.at(-1)?.id, scrollToBottom])

  useEffect(closeSearchPanel, [session.id, messages.at(-1)?.id])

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

  // 切会话后一律回到「跟随底部」，避免上一个会话的离开底部状态把按钮残留在新会话里。
  // 同时清掉测量缓存：消息 id 不会复用，留着只会随浏览过的会话一直涨内存。
  useLayoutEffect(() => {
    heightsRef.current.clear()
    refCache.current.clear()
    itemElsRef.current.clear()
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
    // 值没变就不要 setState：滚动时每帧都新建对象会让整棵树重渲染
    const syncViewport = () =>
      setViewport((prev) =>
        prev.top === el.scrollTop && prev.height === el.clientHeight
          ? prev
          : { top: el.scrollTop, height: el.clientHeight }
      )
    syncViewport()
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
      // 每次滚动都刷新锚点：量高补偿必须以「刚刚滚动到哪儿」为准。
      // 只在挂载回调里抓一次的话，锚点可能指向已经卸载的消息，补偿直接落空，
      // 表现就是往上翻时内容整段上窜。
      anchorRef.current = nearBottom ? null : captureAnchor()
      if (!frameRef.current) {
        frameRef.current = requestAnimationFrame(() => {
          frameRef.current = 0
          syncViewport()
        })
      }
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    // 键盘弹出 / 窗口尺寸变化时 clientHeight 会变，但不会触发 scroll
    const resizeObserver = new ResizeObserver(syncViewport)
    resizeObserver.observe(el)
    return () => {
      el.removeEventListener('scroll', onScroll)
      resizeObserver.disconnect()
      if (frameRef.current) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = 0
      }
    }
  }, [captureAnchor, isMobile, scrollToBottom])

  // 高度量准之后：跟随时保持贴底，否则把锚点那条消息钉回原来的位置
  useLayoutEffect(() => {
    if (measureVersion === 0) {
      return
    }
    if (stickyRef.current) {
      anchorRef.current = null
      scrollToBottom()
      return
    }
    const anchor = anchorRef.current
    anchorRef.current = null
    const scroll = scrollRef.current
    if (!anchor || !scroll) {
      return
    }
    const el = itemElsRef.current.get(anchor.id)
    if (!el) {
      return
    }
    const top = el.getBoundingClientRect().top - scroll.getBoundingClientRect().top
    // 补偿幅度不超过一屏：锚点异常时最多挪一屏，不会一下窜到会话顶部
    const limit = scroll.clientHeight
    const delta = top - anchor.top
    scroll.scrollTop += Math.max(-limit, Math.min(limit, delta))
  }, [measureVersion, scrollToBottom])

  // 连续被删除的消息、或被同一段摘要压掉的消息，各自折叠成一行；
  // 这样主会话里只有「已删除」和「已压缩」两块，而不是逐条灰字。
  const excludedIds = new Set(session.excludedMessageIds ?? [])
  const messageIndex = new Map(messages.map((message, index) => [message.id, index]))
  const compressionByMessageId = new Map<string, ContextCompression>()
  for (const block of session.contextCompressions ?? []) {
    const from = messageIndex.get(block.fromId)
    const through = messageIndex.get(block.throughId)
    if (from === undefined || through === undefined || through < from) {
      continue
    }
    for (let index = from; index <= through; index += 1) {
      compressionByMessageId.set(messages[index].id, block)
    }
  }
  const rows: ChatRow[] = []
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (excludedIds.has(message.id)) {
      const group = [message]
      while (index + 1 < messages.length && excludedIds.has(messages[index + 1].id)) {
        index += 1
        group.push(messages[index])
      }
      // key 取组末条：从管理页恢复组内第一条时，块不会因为首条变化而被当成新块自动折叠
      rows.push({ key: 'excluded:' + group[group.length - 1].id, kind: 'excluded', messages: group })
      continue
    }
    const block = compressionByMessageId.get(message.id)
    if (block) {
      const group = [message]
      while (
        index + 1 < messages.length &&
        compressionByMessageId.get(messages[index + 1].id)?.id === block.id
      ) {
        index += 1
        group.push(messages[index])
      }
      rows.push({ key: 'compressed:' + block.id, kind: 'compressed', messages: group, block })
      continue
    }
    rows.push({ key: message.id, kind: 'message', message })
  }

  // 每行的累计偏移。未量到真值的按 ESTIMATED_ITEM_HEIGHT 估，
  // 量到后会触发 measureVersion 变化重新算。
  const offsets = new Array<number>(rows.length + 1)
  let offsetY = 0
  for (let i = 0; i < rows.length; i += 1) {
    offsets[i] = offsetY
    offsetY += heightsRef.current.get(rows[i].key) ?? ESTIMATED_ITEM_HEIGHT
  }
  offsets[rows.length] = offsetY
  const totalHeight = offsetY

  let sliceStart = 0
  let sliceEnd = rows.length
  if (viewport.height > 0) {
    const windowTop = viewport.top - OVERSCAN_PX
    const windowBottom = viewport.top + viewport.height + OVERSCAN_PX
    while (sliceStart < rows.length && offsets[sliceStart + 1] <= windowTop) {
      sliceStart += 1
    }
    sliceEnd = sliceStart
    while (sliceEnd < rows.length && offsets[sliceEnd] < windowBottom) {
      sliceEnd += 1
    }
  } else {
    sliceStart = Math.max(0, rows.length - INITIAL_WINDOW)
  }

  const lastIndex = messages.length - 1
  const uploadRetryId = getUploadRetryId(messages, streaming)
  // 关掉虚拟滚动时的可见窗口：从末尾往前取 windowCount 行，开头补一个「显示更早」按钮
  const visibleCount = Math.min(rows.length, windowCount)
  const startIndex = rows.length - visibleCount
  const hiddenCount = startIndex
  const shownRows = startIndex > 0 ? rows.slice(startIndex) : rows
  const renderBubble = (message: Message) => {
    const index = messageIndex.get(message.id) ?? 0
    return message.role === 'user' ? (
        <UserMessage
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
          sessionId={session.id}
          message={message}
          isLast={index === lastIndex}
          streaming={streaming && index === lastIndex}
          busy={streaming}
          versions={versions.get(message.id) ?? EMPTY_VERSIONS}
          onSelectVersion={selectVersion}
        />
      )
  }

  const toggleBlock = (key: string) => {
    setExpandedBlocks((previous) => {
      const next = new Set(previous)
      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
      }
      return next
    })
  }

  /** 主会话里的一段折叠块：删除的只显示原文，压缩的在原文下方接一份摘要 */
  const renderRow = (row: ChatRow) => {
    if (row.kind === 'message') {
      return renderBubble(row.message)
    }
    const expanded = expandedBlocks.has(row.key)
    const compressed = row.kind === 'compressed'
    const restore = () => {
      if (row.kind === 'compressed') {
        removeContextCompression(session.id, row.block.id)
      } else {
        setMessagesExcluded(session.id, row.messages.map((message) => message.id), false)
      }
    }
    return (
      <div className={styles.block}>
        <button
          type="button"
          className={styles.blockHead}
          aria-expanded={expanded}
          onClick={() => toggleBlock(row.key)}
        >
          <span className={styles.blockText}>
            <span className={styles.blockTitle}>
              {t(compressed ? 'contextBlockCompressed' : 'contextBlockExcluded', {
                count: row.messages.length,
              })}
            </span>
            <span className={styles.blockHint}>
              {t(compressed ? 'contextBlockHintCompressed' : 'contextBlockHintExcluded')}
            </span>
          </span>
          <span className={clsx(styles.blockChevron, expanded && styles.blockChevronOpen)}>
            <IconChevronDownOutline20 />
          </span>
        </button>
        {expanded ? (
          <div className={styles.blockBody}>
            {row.messages.map((message) => (
              <div key={message.id} className={styles.blockMessage}>
                {renderBubble(message)}
              </div>
            ))}
            {row.kind === 'compressed' ? (
              <div className={styles.blockSummary}>
                <div className={styles.blockSummaryTitle}>{t('contextBlockSummary')}</div>
                <div className={styles.blockSummaryText}>{row.block.summary}</div>
              </div>
            ) : null}
          </div>
        ) : null}
        <button type="button" className={styles.blockAction} onClick={restore}>
          {t(compressed ? 'contextBlockRestoreCompressed' : 'contextBlockRestoreExcluded')}
        </button>
      </div>
    )
  }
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
            {virtualScroll ? (
              <div className={styles.virtualSpacer} style={{ height: totalHeight }}>
                {rows.slice(sliceStart, sliceEnd).map((row, offset) => {
                  const index = sliceStart + offset
                  return (
                    <div
                      key={row.key}
                      ref={getItemRef(row.key)}
                      data-mid={row.key}
                      className={styles.virtualItem}
                      style={{ top: offsets[index] }}
                    >
                      {renderRow(row)}
                    </div>
                  )
                })}
              </div>
            ) : (
              <>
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
                      // 同步渲染的高度能立刻算准；图片/图表是异步增高的，再等一帧补一次
                      requestAnimationFrame(() => {
                        restore()
                        requestAnimationFrame(restore)
                      })
                    }}
                  >
                    {t('loadEarlierMessages', { count: Math.min(hiddenCount, PAGE_SIZE) })}
                  </button>
                ) : null}
                {shownRows.map((row) => (
                  <div key={row.key}>{renderRow(row)}</div>
                ))}
              </>
            )}
          </div>
        </div>
        </div>
        <button
          type="button"
          className={clsx(
            styles.jumpBottom,
            !atBottom && styles.jumpBottomVisible,
            // 光环只在生成中才转（用户观察到的官方行为）
            streaming && styles.jumpBottomGenerating
          )}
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
