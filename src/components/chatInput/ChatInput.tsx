import clsx from 'clsx'
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  IconGlobeLanguageOutline14,
  IconMicOutline16,
  IconStopFill16,
  IconThinkOutline14,
} from '../base/icons.js'
import { setSearch, setThinking, useSettings } from '../../services/settings.js'
import { useIsMobile, useKeyboardVisible } from '../../app/viewport.js'
import { sendMessage, stopReply, useChatStore } from '../../services/chat/store.js'
import {
  addDraftFiles,
  EMPTY_DRAFT,
  getDraft,
  prepareDraftMessage,
  removeDraftAttachment,
  retryDraftAttachment,
  setDraftText,
  useDrafts,
} from '../../services/chat/drafts.js'
import { stopReadAloud } from '../../services/speech/readAloud.js'
import { IconButton } from '../base/IconButton.js'
import { AttachCameraIcon, AttachFileIcon, AttachGalleryIcon } from './AttachIcons.js'
import { ensureApiKey } from '../settings/settingsDialogState.js'
import { DragMask, useFileDrop } from './DragMask.js'
import { showToast } from '../base/toastState.js'
import { ACCEPT, useUploads } from '../../services/attachments.js'
import { DraftAttachments } from './DraftAttachments.js'
import { useVoiceInput } from './useVoiceInput.js'
import { VoiceButton } from './VoiceButton.js'
import { Spectrum } from './Spectrum.js'
import { StatusLine } from './StatusLine.js'
import { DshIcon } from './StatusIcons.js'
import { useTranslate } from '../../i18n/index.js'
import styles from './ChatInput.module.css'

/** 输入框：自适应高度的文本框 + 文件 + 深度思考与智能搜索开关 + 语音输入 + 发送 / 停止 */
export const ChatInput = memo(function ChatInput({ sessionId }: { sessionId: string | null }) {
  // 切换目标时释放录音、转写和 DOM 状态；文字与附件由草稿服务保留。
  return <Input key={sessionId === null ? 'new' : `session:${sessionId}`} sessionId={sessionId} />
})

const Input = ({ sessionId }: { sessionId: string | null }) => {
  const t = useTranslate()
  const draft = useDrafts((state) => state.drafts.get(sessionId) ?? EMPTY_DRAFT)
  const { text, attachments } = draft
  const setText = (value: string) => setDraftText(sessionId, value)
  const draftReady = useUploads((state) => prepareDraftMessage(draft, state.tasks) !== null)
  const streaming = useChatStore(
    (state) => sessionId !== null && Object.hasOwn(state.streaming, sessionId)
  )
  const thinking = useSettings((state) => state.thinking)
  const importingHistory = useChatStore((state) => state.importingHistory)
  const isMobile = useIsMobile()
  // 键盘弹出时收起输入框下方那一排，和官方一样只留输入框贴着键盘
  const keyboardVisible = useKeyboardVisible()
  const search = useSettings((state) => state.search)
  const hasCredential = useSettings((state) => Boolean(state.apiKey || state.accountToken))
  const fileInputRef = useRef<HTMLInputElement>(null)
  const imageInputRef = useRef<HTMLInputElement>(null)
  const cameraInputRef = useRef<HTMLInputElement>(null)
  const [voiceMode, setVoiceMode] = useState(false)
  const [voiceCancel, setVoiceCancel] = useState(false)
  const [autoSendPending, setAutoSendPending] = useState(false)
  const voiceStartY = useRef(0)
  const voiceCancelRef = useRef(false)
  const autoSendRef = useRef(false)
  const [attachMenu, setAttachMenu] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const togglesRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const toggles = togglesRef.current
    if (!toggles) {
      return
    }

    const updateLabels = () => {
      toggles.classList.remove(styles.collapsedToggles)
      toggles.classList.toggle(styles.collapsedToggles, toggles.scrollWidth > toggles.clientWidth)
    }

    updateLabels()
    const observer = new ResizeObserver(updateLabels)
    observer.observe(toggles)
    return () => observer.disconnect()
  }, [t])

  const acceptFiles = (files: File[]) => {
    if (files.length === 0 || useChatStore.getState().importingHistory || !ensureApiKey()) {
      return
    }
    const error = addDraftFiles(sessionId, files, useSettings.getState().apiKey ?? '')
    if (error) {
      showToast(error)
    }
  }
  const retryFile = useCallback(
    (id: string) => {
      if (!useChatStore.getState().importingHistory && ensureApiKey()) {
        retryDraftAttachment(sessionId, id, useSettings.getState().apiKey ?? '')
      }
    },
    [sessionId]
  )
  const removeFile = useCallback(
    (id: string) => {
      if (!useChatStore.getState().importingHistory) {
        removeDraftAttachment(sessionId, id)
      }
    },
    [sessionId]
  )
  const dragging = useFileDrop(acceptFiles)

  /** 转写结果插入到光标处，并把光标移到插入内容之后 */
  const voice = useVoiceInput((transcript) => {
    const textarea = textareaRef.current
    const current = getDraft(sessionId).text
    const focused = textarea !== null && document.activeElement === textarea
    const start = focused ? (textarea.selectionStart ?? current.length) : current.length
    const end = focused ? (textarea.selectionEnd ?? current.length) : current.length
    const next = current.slice(0, start) + transcript + current.slice(end)
    setText(next)
    if (autoSendRef.current) {
      autoSendRef.current = false
      // 转写完成后状态会切回 idle，由 effect 触发发送
      setAutoSendPending(true)
      return
    }
    requestAnimationFrame(() => {
      textarea?.focus({ preventScroll: true })
      textarea?.setSelectionRange(start + transcript.length, start + transcript.length)
    })
  })

  // 欢迎页导入后会话 ID 不变，不能依赖卸载取消语音；订阅开始事件也覆盖快速完成的导入。
  const cancelVoice = voice.cancel
  useEffect(
    () =>
      useChatStore.subscribe((state, previous) => {
        if (state.importingHistory && !previous.importingHistory) {
          cancelVoice()
        }
      }),
    [cancelVoice]
  )

  // 移动端录音时用频谱替代输入框内容
  const recording = voice.status === 'recording'

  // 排队、上传中或上传失败的附件都留在输入框，全部上传成功后才能发送
  const canSend = !importingHistory && !streaming && voice.status === 'idle' && draftReady

  const sendRef = useRef<() => void>(() => {})
  const send = () => {
    if (
      useChatStore.getState().importingHistory ||
      voice.status !== 'idle' ||
      !prepareDraftMessage(getDraft(sessionId), useUploads.getState().tasks)
    ) {
      return
    }
    // 文本与上传完成态由提交动作读取最新快照，不使用上一次渲染的草稿。
    if (!ensureApiKey() || !sendMessage(sessionId)) {
      return
    }
    stopReadAloud()
    if (isMobile) {
      textareaRef.current?.blur()
    } else {
      textareaRef.current?.focus()
    }
  }
  sendRef.current = send

  // 语音转写结果就绪且状态回到 idle 后自动发送，避免 120ms 定时器落在转写中途
  useEffect(() => {
    if (autoSendPending && voice.status === 'idle') {
      setAutoSendPending(false)
      sendRef.current()
    }
  }, [autoSendPending, voice.status])

  return (
    <>
    <div
      className={clsx(styles.wrapper, sessionId === null ? styles.home : styles.session, attachMenu && styles.menuOpen)}
      // 输入法弹出时点这一排按钮：浏览器默认会把焦点从输入框挪到按钮上，于是 textarea 失焦 →
      // 页面按「失焦」把整块 frame 恢复成全高（输入框往下跳一屏）+ 键盘收起，
      // 手指按下和抬起落在不同元素上，click 就丢了 —— 表现就是「点一下只把键盘收了」。
      // 这里把焦点留在输入框里，键盘不收、布局不动，click 正常。
      onMouseDown={(event) => {
        const target = event.target as HTMLElement
        if (!target.closest('textarea, input')) {
          event.preventDefault()
        }
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          textareaRef.current?.focus({ preventScroll: true })
        }
      }}
    >
      <DraftAttachments items={attachments} onRetry={retryFile} onRemove={removeFile} />
      <div className={styles.textareaWrapper}>
        {voiceMode && isMobile ? (
          <button
            type="button"
            className={styles.voiceBar}
            disabled={!voice.available || importingHistory || !hasCredential}
            onPointerDown={(event) => {
              event.currentTarget.setPointerCapture?.(event.pointerId)
              voiceStartY.current = event.clientY
              voiceCancelRef.current = false
              autoSendRef.current = false
              setVoiceCancel(false)
              if (voice.status === 'idle' && ensureApiKey()) {
                void voice.toggle()
              }
            }}
            onPointerMove={(event) => {
              if (voice.status !== 'recording') {
                return
              }
              const cancel = voiceStartY.current - event.clientY > 60
              if (cancel !== voiceCancelRef.current) {
                voiceCancelRef.current = cancel
                setVoiceCancel(cancel)
              }
            }}
            onPointerUp={() => {
              if (voice.status !== 'recording') {
                return
              }
              if (voiceCancelRef.current) {
                voiceCancelRef.current = false
                autoSendRef.current = false
                setVoiceCancel(false)
                voice.cancel()
                return
              }
              autoSendRef.current = true
              void voice.toggle()
            }}
            onPointerCancel={() => {
              if (voice.status === 'recording') {
                voice.cancel()
              }
            }}
            onLostPointerCapture={() => {
              if (voice.status === 'recording') {
                autoSendRef.current = false
                voice.cancel()
              }
            }}
          >
            {recording ? (
              <span className={styles.voiceRecording}>
                <Spectrum getAnalyser={voice.getAnalyser} />
                <span>{voiceCancel ? t('voiceReleaseCancel') : t('voiceReleaseToSend')}</span>
                <span className={styles.voiceHint}>{t('voiceSlideUpCancel')}</span>
              </span>
            ) : (
              t('voiceHoldToSpeak')
            )}
          </button>
        ) : null}
        <textarea
          ref={textareaRef}
          className={clsx(styles.textarea, (recording || (voiceMode && isMobile)) && isMobile && styles.textareaHidden)}
          placeholder={t('chatInputPlaceholderChat')}
          rows={2}
          // 移动端不自动聚焦，避免一打开就弹出键盘
          autoFocus={!isMobile}
          disabled={importingHistory}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onMouseDown={(event) => {
            // 首次点击时手动聚焦，避免 Safari 把整个页面滚到输入框位置。
            if (isMobile && event.button === 0 && document.activeElement !== event.currentTarget) {
              event.preventDefault()
              event.currentTarget.focus({ preventScroll: true })
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              send()
            }
          }}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData.files)
            if (files.length > 0) {
              event.preventDefault()
              acceptFiles(files)
            }
          }}
        />
        {recording && isMobile ? <Spectrum getAnalyser={voice.getAnalyser} /> : null}
        <div className={styles.mirror} aria-hidden>
          {`${text}\n`}
        </div>
      </div>
      <div className={styles.functionRow}>
        {/* 深度思考 / 智能搜索开关，tooltip 在按钮上方 */}
        <div ref={togglesRef} className={styles.toggles}>
          <button
            type="button"
            className={clsx(styles.toggle, thinking && styles.selected)}
            aria-label={t('thinkingSwitch')}
            aria-pressed={thinking}
            onClick={() => setThinking(!thinking)}
          >
            <IconThinkOutline14 />
            <span className={styles.toggleLabel}>{t('thinkingSwitch')}</span>
          </button>
          <button
            type="button"
            className={clsx(styles.toggle, search && styles.selected)}
            aria-label={t('search')}
            aria-pressed={search}
            onClick={() => setSearch(!search)}
          >
            <IconGlobeLanguageOutline14 />
            <span className={styles.toggleLabel}>{t('search')}</span>
          </button>
        </div>
        <div className={styles.right}>
          <IconButton
            size="m"
            tone="primary"
            icon={<DshIcon name={attachMenu ? 'close-outline' : 'plus-outline'} size={18} />}
            tooltip={t('uploadFile')}
            disabled={importingHistory}
            onClick={() => {
              if (!ensureApiKey()) {
                return
              }
              setAttachMenu((value) => !value)
            }}
          />
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            accept={ACCEPT}
            onChange={(event) => {
              acceptFiles(Array.from(event.target.files ?? []))
              event.target.value = ''
            }}
          />
          {isMobile ? (
            voiceMode ? (
              <IconButton
                size="m"
                tone="primary"
                icon={
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
                    <rect x="3" y="6" width="18" height="12" rx="2" />
                    <path d="M7 10h.01M11 10h.01M15 10h.01M7 14h10" strokeLinecap="round" />
                  </svg>
                }
                tooltip={t('chatInputPlaceholderChat')}
                onClick={() => {
                  if (recording) {
                    void voice.toggle()
                  }
                  setVoiceMode(false)
                }}
              />
            ) : text.length > 0 || streaming ? null : (
              <IconButton
                size="m"
                tone="primary"
                icon={<IconMicOutline16 />}
                tooltip={t('voiceInput')}
                onClick={() => {
                  if (ensureApiKey()) {
                    setVoiceMode(true)
                  }
                }}
              />
            )
          ) : (
            <VoiceButton
              status={voice.status}
              disabled={!voice.available || !hasCredential}
              seconds={voice.seconds}
              onClick={() => {
                if (voice.status !== 'idle' || ensureApiKey()) {
                  void voice.toggle()
                }
              }}
            />
          )}

          <input
            ref={cameraInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            hidden
            onChange={(event) => {
              acceptFiles(Array.from(event.target.files ?? []))
              event.target.value = ''
            }}
          />
          <input
            ref={imageInputRef}
            type="file"
            multiple
            accept="image/*"
            hidden
            onChange={(event) => {
              acceptFiles(Array.from(event.target.files ?? []))
              event.target.value = ''
            }}
          />

          {streaming && sessionId ? (
            <button
              type="button"
              className={styles.sendButton}
              aria-label={t('chatInputStopButtonTooltip')}
              onClick={() => {
                stopReadAloud()
                stopReply(sessionId)
              }}
            >
              <IconStopFill16 />
            </button>
          ) : canSend ? (
            <button
              type="button"
              className={clsx(styles.sendButton, !canSend && styles.disabled)}
              aria-label={t('send')}
              aria-disabled={!canSend}
              onClick={send}
            >
              <DshIcon name="paper-plane-outline" size={16} />
            </button>
          ) : null}
        </div>
      </div>
          {attachMenu ? (
            <div className={styles.attachSheet}>
              {[
                { key: 'camera', label: t('attachCamera'), icon: <AttachCameraIcon /> },
                { key: 'gallery', label: t('attachGallery'), icon: <AttachGalleryIcon /> },
                { key: 'file', label: t('attachFile'), icon: <AttachFileIcon /> },
              ].map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className={styles.attachCard}
                  onClick={() => {
                    setAttachMenu(false)
                    if (item.key === 'camera') {
                      cameraInputRef.current?.click()
                    } else if (item.key === 'gallery') {
                      imageInputRef.current?.click()
                    } else {
                      fileInputRef.current?.click()
                    }
                  }}
                >
                  {item.icon}
                  <span>{item.label}</span>
                </button>
              ))}
            </div>
          ) : null}

      {dragging ? <DragMask /> : null}
    </div>
    {keyboardVisible ? null : <StatusLine sessionId={sessionId} />}
    </>
  )
}
