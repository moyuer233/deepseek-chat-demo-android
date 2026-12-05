import { useState } from 'react'
import { IconMenuOutline20, IconNewChatOutline20 } from '../base/icons.js'
import { useTranslate } from '../../i18n/index.js'
import { newChat, runManualCompaction, useChatStore } from '../../services/chat/store.js'
import { IconButton } from '../base/IconButton.js'
import { ConfirmDialog } from '../base/ConfirmDialog.js'
import { DshIcon } from '../chatInput/StatusIcons.js'
import { BalanceBadge } from './BalanceBadge.js'
import { openMobileSider } from '../sider/mobileSiderState.js'
import { showToast } from '../base/toastState.js'
import styles from './MobileHeader.module.css'

/** 移动端顶栏：左侧菜单打开侧边栏；会话页再显示标题与开启新对话 */
export const MobileHeader = ({ title }: { title?: string }) => {
  const t = useTranslate()
  const activeId = useChatStore((state) => state.activeId)
  const [compactOpen, setCompactOpen] = useState(false)
  const [compactBusy, setCompactBusy] = useState(false)
  const compact = () => {
    if (!activeId) {
      setCompactOpen(false)
      return
    }
    setCompactBusy(true)
    void runManualCompaction(activeId)
      .then((ok) => {
        showToast(ok ? t('compactDone') : t('compactFailed'))
      })
      .finally(() => {
        setCompactBusy(false)
        setCompactOpen(false)
      })
  }
  return (
    <>
      <div className={styles.header}>
        <IconButton
          size="xl"
          tone="primary"
          icon={<IconMenuOutline20 />}
          aria-label={t('expandSiderbarButton')}
          onClick={openMobileSider}
        />
        {title === undefined ? (
          <BalanceBadge />
        ) : (
          <>
            <div className={styles.title}>{title}</div>
            <BalanceBadge />
            <IconButton
              size="xl"
              tone="primary"
              aria-label={t('compactNow')}
              icon={
                // 直接用 20 的坐标系画满整格；原来 36 格里图形只占一半，渲染成 20px 就显得小。
                // 1.6 的线宽在 20px 下与相邻实心图标的笔画粗细相当。
                <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M4 4h12" />
                  <path d="M7 8.2 10 11.2l3-3" />
                  <path d="M6.5 16h7" />
                </svg>
              }
              onClick={() => setCompactOpen(true)}
            />
            <IconButton
              size="xl"
              tone="primary"
              icon={<IconNewChatOutline20 />}
              aria-label={t('newChat')}
              onClick={newChat}
            />
          </>
        )}
      </div>
      {compactOpen ? (
        <ConfirmDialog
          title={t('compactTitle')}
          lead={t('compactLead')}
          points={[t('compactPointSummary'), t('compactPointRecent'), t('compactPointLocal')]}
          icon={<DshIcon name="compact-outline" size={18} />}
          confirmText={t('compactAction')}
          busy={compactBusy}
          onConfirm={compact}
          onClose={() => setCompactOpen(false)}
        />
      ) : null}
    </>
  )
}
