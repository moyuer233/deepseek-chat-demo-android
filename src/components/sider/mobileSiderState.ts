import { create } from 'zustand'
import { useContextManager } from '../context/contextManagerState.js'

/** 移动端侧边栏抽屉：菜单按钮/左缘滑动打开，点遮罩、切换会话或开启新对话后关闭。 */
export const useMobileSider = create(() => ({ open: false, drag: 0 }))

/** 上下文管理是独立页面：它打开时不允许滑出侧边栏，也不跟随滑动位移 */
const contextPageOpen = () => useContextManager.getState().sessionId !== null

export const openMobileSider = () => {
  if (contextPageOpen()) {
    return
  }
  useMobileSider.setState({ open: true, drag: 0 })
}

export const closeMobileSider = () => useMobileSider.setState({ open: false, drag: 0 })

/** 手指拖动进度 0..1（原生壳通过 window.__siderDrag 调用）。 */
export const setSiderDrag = (drag: number) => {
  if (contextPageOpen()) {
    useMobileSider.setState({ drag: 0 })
    return
  }
  useMobileSider.setState({ drag })
}
