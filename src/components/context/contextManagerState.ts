import { create } from 'zustand'

/** 上下文管理页：打开时记录要管理的会话，null 表示关闭。 */
export const useContextManager = create(() => ({
  sessionId: null as string | null,
}))

export const openContextManager = (sessionId: string) => useContextManager.setState({ sessionId })

export const closeContextManager = () => useContextManager.setState({ sessionId: null })
