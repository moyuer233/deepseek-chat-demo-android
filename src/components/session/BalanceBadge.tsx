import { useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { currencySymbol, fetchBalance, type Balance } from '../../services/deepseek/balance.js'
import { openSettings } from '../settings/settingsDialogState.js'
import styles from './BalanceBadge.module.css'

/** 会话头部余额：一个状态点 + 金额（赠送部分单独上色）。 */
export const BalanceBadge = () => {
  const t = useTranslate()
  const [balance, setBalance] = useState<Balance | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    let timer = 0
    const load = () => {
      if (document.visibilityState !== 'visible') {
        return
      }
      void fetchBalance()
        .then((data) => {
          if (cancelled) {
            return
          }
          setBalance(data)
          setFailed(false)
        })
        .catch(() => {
          if (!cancelled) {
            setFailed(true)
          }
        })
    }
    const start = () => {
      window.clearInterval(timer)
      load()
      timer = window.setInterval(load, 60_000)
    }
    start()
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        start()
      } else {
        window.clearInterval(timer)
      }
    }
    const onRefresh = () => start()
    window.addEventListener('deepseek-balance-refresh', onRefresh)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.removeEventListener('deepseek-balance-refresh', onRefresh)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])

  // 点余额直接进「账户」页，省掉再点一次设置
  const goAccount = () => openSettings('account', 'account')

  if (!balance) {
    return failed ? (
      <button
        type="button"
        className={styles.balance}
        title={t('balanceFailed')}
        aria-label={t('accountTab')}
        onClick={goAccount}
      >
        <span className={styles.dotError} />
        <span className={styles.value}>—</span>
      </button>
    ) : null
  }

  // 余额归零/账户不可用时点变红（与插件一致）
  const healthy = !failed && balance.available && balance.total > 0.005
  const symbol = currencySymbol(balance.currency)
  return (
    <button
      type="button"
      className={styles.balance}
      title={t('balanceTooltip')}
      aria-label={t('accountTab')}
      onClick={goAccount}
    >
      <span className={healthy ? styles.dotOk : styles.dotError} />
      <span className={styles.label}>{t('balanceLabel')}</span>
      <span className={styles.value}>{symbol}{balance.total.toFixed(2)}</span>
      {balance.granted > 0 ? (
        <span className={styles.bonus}>({t('balanceBonus')} {symbol}{balance.granted.toFixed(2)})</span>
      ) : null}
    </button>
  )
}
