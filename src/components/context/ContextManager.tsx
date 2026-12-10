import clsx from 'clsx'
import { useMemo, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { getVisibleMessages } from '../../services/chat/branches.js'
import { compressMessages } from '../../services/chat/compaction.js'
import {
  getSession,
  restoreContext,
  restoreExcludedContext,
  setMessagesExcluded,
  updateCompaction,
  updateContextCompressions,
  useChatStore,
} from '../../services/chat/store.js'
import { estimateTokens, plainText } from '../../services/chat/tokens.js'
import type { Message } from '../../services/chat/types.js'
import { IconCheckOutline16, IconChevronLeftOutline20 } from '../base/icons.js'
import { showToast } from '../base/toastState.js'
import { closeContextManager, useContextManager } from './contextManagerState.js'
import styles from './ContextManager.module.css'

/** 上下文管理：勾选消息后可「删除」（移出上下文）或「压缩」（换成一份摘要），支持多选与选段。 */
export const ContextManager = () => {
  const t = useTranslate()
  const sessionId = useContextManager((state) => state.sessionId)
  const session = useChatStore((state) => (state.activeId ? state.sessionCache[state.activeId] : undefined))
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [anchorId, setAnchorId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // 筛选项：时间 / 单条 token 量 / 是否已压缩 / 是否已删除
  const [timeFilter, setTimeFilter] = useState<'all' | 'day' | 'week' | 'month'>('all')
  const [sizeFilter, setSizeFilter] = useState<'all' | 'small' | 'medium' | 'large'>('all')
  const [compressedFilter, setCompressedFilter] = useState<'all' | 'on' | 'off'>('all')
  const [excludedFilter, setExcludedFilter] = useState<'all' | 'on' | 'off'>('all')

  const messages = useMemo(() => (session ? getVisibleMessages(session) : []), [session])
  const indexOf = useMemo(() => new Map(messages.map((message, index) => [message.id, index])), [messages])
  const excludedIds = useMemo(() => new Set(session?.excludedMessageIds ?? []), [session])
  // 被摘要替换掉的消息：按 [fromId, throughId] 在可见分支里的区间算出来
  const compressedIds = useMemo(() => {
    const covered = new Set<string>()
    for (const block of session?.contextCompressions ?? []) {
      const start = indexOf.get(block.fromId)
      const end = indexOf.get(block.throughId)
      if (start === undefined || end === undefined || end < start) {
        continue
      }
      for (let index = start; index <= end; index += 1) {
        covered.add(messages[index].id)
      }
    }
    return covered
  }, [session, messages, indexOf])

  const filtersActive =
    timeFilter !== 'all' || sizeFilter !== 'all' || compressedFilter !== 'all' || excludedFilter !== 'all'
  // 列表按筛选条件收窄；全选与「起点/到这里」都只作用于筛选后的结果
  const shown = useMemo(() => {
    if (!filtersActive) {
      return messages
    }
    const now = Date.now()
    const day = 24 * 60 * 60 * 1000
    const span = timeFilter === 'day' ? day : timeFilter === 'week' ? 7 * day : 30 * day
    return messages.filter((message) => {
      if (timeFilter !== 'all' && now - message.createdAt > span) {
        return false
      }
      if (sizeFilter !== 'all') {
        const tokens = estimateTokens([message])
        if (sizeFilter === 'small' && tokens >= 1000) {
          return false
        }
        if (sizeFilter === 'medium' && (tokens < 1000 || tokens > 8000)) {
          return false
        }
        if (sizeFilter === 'large' && tokens <= 8000) {
          return false
        }
      }
      if (compressedFilter !== 'all' && compressedIds.has(message.id) !== (compressedFilter === 'on')) {
        return false
      }
      if (excludedFilter !== 'all' && excludedIds.has(message.id) !== (excludedFilter === 'on')) {
        return false
      }
      return true
    })
  }, [messages, filtersActive, timeFilter, sizeFilter, compressedFilter, excludedFilter, compressedIds, excludedIds])

  const resetFilters = () => {
    setTimeFilter('all')
    setSizeFilter('all')
    setCompressedFilter('all')
    setExcludedFilter('all')
  }

  if (!sessionId) {
    return null
  }

  const preview = (message: Message) => {
    const text = plainText(message).replace(/\s+/g, ' ').trim()
    return text ? text.slice(0, 140) : t('contextNoText')
  }

  const toggle = (id: string) => {
    setSelected((previous) => {
      const next = new Set(previous)
      if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
  }

  /** 第一次点某条是「起点」，第二次点另一条则把它和起点之间整段选中。 */
  const applyRange = (id: string) => {
    if (!anchorId) {
      setAnchorId(id)
      return
    }
    if (anchorId === id) {
      setAnchorId(null)
      return
    }
    const from = shown.findIndex((message) => message.id === anchorId)
    const to = shown.findIndex((message) => message.id === id)
    setAnchorId(null)
    if (from < 0 || to < 0) {
      return
    }
    const start = Math.min(from, to)
    const end = Math.max(from, to)
    setSelected((previous) => {
      const next = new Set(previous)
      for (let index = start; index <= end; index += 1) {
        next.add(shown[index].id)
      }
      return next
    })
  }

  const allSelected = shown.length > 0 && shown.every((message) => selected.has(message.id))

  const applyExclude = (excluded: boolean) => {
    if (!session || selected.size === 0) {
      return
    }
    setMessagesExcluded(session.id, [...selected], excluded)
    setSelected(new Set())
    setAnchorId(null)
  }

  /** 批量恢复：被删除的放回上下文、被压缩的解开还原原文（超窗时会被拒绝并提示） */
  const applyRestore = () => {
    if (!session || selected.size === 0) {
      return
    }
    if (!restoreContext(session.id, [...selected])) {
      return
    }
    setSelected(new Set())
    setAnchorId(null)
  }

  const applyCompress = async () => {
    if (!session || selected.size === 0 || busy) {
      return
    }
    setBusy(true)
    try {
      const result = await compressMessages(
        { getSession, updateCompaction, updateContextCompressions },
        session.id,
        [...selected]
      )
      if (!result.ok) {
        showToast({ type: 'error', key: 'contextCompressFailed', params: { detail: result.reason ?? '' } })
        return
      }
      // 压缩后的消息不再算「移出上下文」，避免同一段被两种状态各算一次
      setMessagesExcluded(session.id, [...selected], false)
      showToast(t('contextCompressDone'))
    } finally {
      setBusy(false)
      setSelected(new Set())
      setAnchorId(null)
    }
  }

  return (
    <div className={styles.overlay} role="dialog" aria-label={t('contextManager')}>
      <div className={styles.header}>
        <button type="button" className={styles.back} aria-label={t('back')} onClick={closeContextManager}>
          <IconChevronLeftOutline20 />
        </button>
        <div className={styles.title}>{t('contextManager')}</div>
        {session && (excludedIds.size > 0 || compressedIds.size > 0) ? (
          <button
            type="button"
            className={styles.toolbarButton}
            onClick={() => {
              if (restoreExcludedContext(session.id)) {
                setSelected(new Set())
              }
            }}
          >
            {t('contextAllRestore')}
          </button>
        ) : null}
      </div>
      <div className={styles.hint}>{t('contextManagerHint')}</div>
      {/* 筛选：时间 / 单条 token 量 / 是否已压缩 / 是否已删除 */}
      <div className={styles.filters}>
        <select
          className={styles.filter}
          aria-label={t('contextFilterTime')}
          value={timeFilter}
          onChange={(event) => setTimeFilter(event.target.value as 'all' | 'day' | 'week' | 'month')}
        >
          <option value="all">{t('contextFilterTime')}：{t('contextFilterAll')}</option>
          <option value="day">{t('contextFilter24h')}</option>
          <option value="week">{t('contextFilter7d')}</option>
          <option value="month">{t('contextFilter30d')}</option>
        </select>
        <select
          className={styles.filter}
          aria-label={t('contextFilterTokens')}
          value={sizeFilter}
          onChange={(event) => setSizeFilter(event.target.value as 'all' | 'small' | 'medium' | 'large')}
        >
          <option value="all">{t('contextFilterTokens')}：{t('contextFilterAll')}</option>
          <option value="small">{t('contextFilterSmall')}</option>
          <option value="medium">{t('contextFilterMedium')}</option>
          <option value="large">{t('contextFilterLarge')}</option>
        </select>
        <select
          className={styles.filter}
          aria-label={t('contextFilterCompressed')}
          value={compressedFilter}
          onChange={(event) => setCompressedFilter(event.target.value as 'all' | 'on' | 'off')}
        >
          <option value="all">{t('contextFilterCompressed')}：{t('contextFilterAll')}</option>
          <option value="on">{t('contextFilterCompressedOn')}</option>
          <option value="off">{t('contextFilterCompressedOff')}</option>
        </select>
        <select
          className={styles.filter}
          aria-label={t('contextFilterDeleted')}
          value={excludedFilter}
          onChange={(event) => setExcludedFilter(event.target.value as 'all' | 'on' | 'off')}
        >
          <option value="all">{t('contextFilterDeleted')}：{t('contextFilterAll')}</option>
          <option value="on">{t('contextFilterDeletedOn')}</option>
          <option value="off">{t('contextFilterDeletedOff')}</option>
        </select>
        {filtersActive ? (
          <button type="button" className={styles.filterReset} onClick={resetFilters}>
            {t('contextFilterReset')}
          </button>
        ) : null}
      </div>
      <div className={styles.toolbar}>
        <button type="button" className={styles.toolbarButton} onClick={() => setSelected(new Set())} disabled={selected.size === 0}>
          {t('contextClearSelection')}
        </button>
        <button
          type="button"
          className={styles.toolbarButton}
          onClick={() => setSelected(allSelected ? new Set() : new Set(shown.map((message) => message.id)))}
          disabled={shown.length === 0}
        >
          {t('contextSelectAll')}
        </button>
        {excludedIds.size > 0 ? (
          <span className={styles.count}>{t('contextExcludedCount', { count: excludedIds.size })}</span>
        ) : null}
        {compressedIds.size > 0 ? (
          <span className={styles.count}>{t('contextCompressedCount', { count: compressedIds.size })}</span>
        ) : null}
        {filtersActive ? (
          <span className={styles.count}>{t('contextFilterResult', { count: shown.length })}</span>
        ) : null}
      </div>
      {messages.length === 0 ? (
        <div className={styles.empty}>{t('contextEmpty')}</div>
      ) : shown.length === 0 ? (
        <div className={styles.empty}>{t('contextFilterEmpty')}</div>
      ) : (
        <ul className={styles.list}>
          {shown.map((message) => {
            const checked = selected.has(message.id)
            const excluded = excludedIds.has(message.id)
            const compressed = compressedIds.has(message.id)
            const isAnchor = anchorId === message.id
            return (
              <li
                key={message.id}
                className={clsx(
                  styles.row,
                  (excluded || compressed) && styles.rowExcluded,
                  checked && styles.rowChecked
                )}
              >
                <button
                  type="button"
                  className={clsx(styles.check, checked && styles.checkOn)}
                  aria-pressed={checked}
                  aria-label={t('contextSelect')}
                  onClick={() => toggle(message.id)}
                >
                  {checked ? <IconCheckOutline16 /> : null}
                </button>
                <div className={styles.text}>
                  <div className={styles.meta}>
                    <span>{message.role === 'user' ? t('contextRoleMe') : t('contextRoleModel')}</span>
                    {excluded ? <span className={styles.tag}>{t('contextExcluded')}</span> : null}
                    {compressed ? <span className={styles.tag}>{t('contextCompressed')}</span> : null}
                  </div>
                  <div className={styles.preview}>{preview(message)}</div>
                </div>
                <button type="button" className={styles.range} onClick={() => applyRange(message.id)}>
                  {isAnchor ? t('contextAnchorCancel') : anchorId ? t('contextRangeTo') : t('contextRangeFrom')}
                </button>
              </li>
            )
          })}
        </ul>
      )}
      <div className={styles.bar}>
        <span className={styles.count}>{t('contextSelectedCount', { count: selected.size })}</span>
        <button type="button" className={styles.secondary} onClick={applyRestore} disabled={selected.size === 0 || busy}>
          {t('contextRestoreSelected')}
        </button>
        <button type="button" className={styles.secondary} onClick={() => applyExclude(true)} disabled={selected.size === 0 || busy}>
          {t('contextDelete')}
        </button>
        <button type="button" className={styles.primary} onClick={applyCompress} disabled={selected.size === 0 || busy}>
          {busy ? t('contextCompressing') : t('contextCompress')}
        </button>
      </div>
    </div>
  )
}
