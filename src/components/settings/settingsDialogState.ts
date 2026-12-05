import { create } from 'zustand'
import { useSettings } from '../../services/settings.js'
import { showToast } from '../base/toastState.js'

/** 设置弹窗的分组：通用设置 / 数据管理 / 账户 */
export type SettingsSection = 'general' | 'data' | 'account'

/** 移动端设置页的分页：主列表 / 账户 / 数据 / 对话 */
export type SettingsPage = 'main' | 'account' | 'data' | 'chat'

/** 设置弹窗：侧边栏底部、没有 API Key 时的操作与 401 提示都可以打开；
 *  section 为桌面弹窗打开时选中的分组，page 为移动端原生设置页打开时停在哪一页。 */
export const useSettingsDialog = create(() => ({
  open: false,
  section: 'general' as SettingsSection,
  page: 'main' as SettingsPage,
}))

export const openSettings = (section: SettingsSection, page: SettingsPage = 'main') =>
  useSettingsDialog.setState({ open: true, section, page })

export const closeSettings = () => useSettingsDialog.setState({ open: false })

/** 是否已有可用凭据（账号授权或 API Key）；不再自动跳转设置，只做提示 */
export const ensureApiKey = () => {
  if (useSettings.getState().apiKey || useSettings.getState().accountToken) {
    return true
  }
  showToast({ key: 'loginRequiredHint' })
  return false
}
