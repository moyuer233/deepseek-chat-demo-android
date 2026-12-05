import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react'

/** 窄于 768px 按移动端布局 */
const query = window.matchMedia('not all and (min-width: 768px)')

const subscribe = (onChange: () => void) => {
  query.addEventListener('change', onChange)
  return () => query.removeEventListener('change', onChange)
}

export const useIsMobile = () => useSyncExternalStore(subscribe, () => query.matches)

const preventPageScroll = (event: TouchEvent) => {
  if (event.touches.length !== 1) {
    return
  }
  for (
    let element = event.target instanceof Element ? event.target : null;
    element && element !== document.body;
    element = element.parentElement
  ) {
    const style = getComputedStyle(element)
    const scrollsY =
      /auto|scroll/.test(style.overflowY) && element.scrollHeight > element.clientHeight
    const scrollsX =
      /auto|scroll/.test(style.overflowX) && element.scrollWidth > element.clientWidth
    if (scrollsY || scrollsX) {
      return
    }
  }
  event.preventDefault()
}

/** 阻止移动端整页滚动，保留内部可滚动区域的滚动和双指缩放。 */
export const usePreventPageScroll = (enabled: boolean) => {
  useEffect(() => {
    if (!enabled) {
      return
    }
    document.addEventListener('touchmove', preventPageScroll, { passive: false })
    return () => document.removeEventListener('touchmove', preventPageScroll)
  }, [enabled])
}

/** 软键盘可见的最小视口收缩量（px）；小于它多半是地址栏伸缩，不算键盘。 */
const KEYBOARD_MIN_INSET = 150

let keyboardBase = 0
let keyboardWidth = -1
let keyboardOpen = false
const keyboardListeners = new Set<() => void>()

const measureKeyboard = () => {
  const viewport = window.visualViewport
  const height = viewport?.height ?? window.innerHeight
  const width = viewport?.width ?? window.innerWidth
  // 宽度变了（横竖屏、分屏、折叠）说明高度变化是布局变化而不是键盘，重取基准
  if (width !== keyboardWidth) {
    keyboardWidth = width
    keyboardBase = height
  }
  const typing = document.activeElement?.matches('textarea, input:not([type="file"])') === true
  // 没在输入时，当前高度就是基准，顺带吸收旋转与地址栏伸缩带来的变化。
  if (typing) {
    keyboardBase = Math.max(keyboardBase, height)
  } else {
    keyboardBase = height
  }
  // ponytail: 只比较高度差，外接键盘或悬浮键盘不会触发；要更准得问原生壳要 IME insets。
  const next = typing && keyboardBase - height > KEYBOARD_MIN_INSET
  if (next === keyboardOpen) {
    return
  }
  keyboardOpen = next
  for (const listener of keyboardListeners) {
    listener()
  }
}

const subscribeKeyboard = (onChange: () => void) => {
  if (keyboardListeners.size === 0) {
    const viewport = window.visualViewport
    keyboardBase = viewport?.height ?? window.innerHeight
    viewport?.addEventListener('resize', measureKeyboard)
    viewport?.addEventListener('scroll', measureKeyboard)
    window.addEventListener('resize', measureKeyboard)
    document.addEventListener('focusin', measureKeyboard)
    document.addEventListener('focusout', measureKeyboard)
    measureKeyboard()
  }
  keyboardListeners.add(onChange)
  return () => {
    keyboardListeners.delete(onChange)
    if (keyboardListeners.size > 0) {
      return
    }
    const viewport = window.visualViewport
    viewport?.removeEventListener('resize', measureKeyboard)
    viewport?.removeEventListener('scroll', measureKeyboard)
    window.removeEventListener('resize', measureKeyboard)
    document.removeEventListener('focusin', measureKeyboard)
    document.removeEventListener('focusout', measureKeyboard)
  }
}

/** 软键盘是否正占据屏幕底部；输入框聚焦但键盘未弹出（外接键盘）时为 false。 */
export const useKeyboardVisible = () => useSyncExternalStore(subscribeKeyboard, () => keyboardOpen)

/** 移动端页面跟随视觉视口，键盘弹出后顶栏和输入框仍留在可见区域。 */
export const useMobileViewport = (enabled: boolean) => {
  const frameRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const frame = frameRef.current
    if (!enabled || !frame) {
      return
    }
    const viewport = window.visualViewport
    const inputSelector = 'textarea, input:not([type="file"])'
    let animationFrame = 0
    const reset = () => {
      frame.style.removeProperty('--app-viewport-height')
      frame.style.removeProperty('--app-viewport-top')
    }
    const update = () => {
      // 双指缩放由浏览器处理，保持当前布局尺寸。
      if (viewport && viewport.scale !== 1) {
        return
      }
      // 失焦后恢复 CSS 的全高布局，不等浏览器收键盘后的 resize；
      // 但刚失焦那一拍先别动，避免把正在点的按钮挪走。
      if (!blurPending && !document.activeElement?.matches(inputSelector)) {
        reset()
        return
      }
      frame.style.setProperty(
        '--app-viewport-height',
        `${viewport?.height ?? window.innerHeight}px`
      )
      frame.style.setProperty('--app-viewport-top', `${viewport?.offsetTop ?? 0}px`)
    }
    const scheduleFrame = () => {
      cancelAnimationFrame(animationFrame)
      animationFrame = requestAnimationFrame(update)
    }
    const schedule = () => {
      // 先同步跟上键盘动画，下一帧再校准 Safari 延迟更新的视口读数。
      update()
      scheduleFrame()
    }
    const onFocusIn = () => {
      if (document.activeElement?.matches(inputSelector)) {
        schedule()
      }
    }
    // 点输入框里的按钮会让 textarea 先失焦。立刻复位等于把输入框往下挪一屏，
    // 手指抬起时元素已经换位，click 就落空了。等一拍：真的点到别处才恢复全高。
    let blurTimer = 0
    let blurPending = false
    const onFocusOut = () => {
      blurPending = true
      window.clearTimeout(blurTimer)
      blurTimer = window.setTimeout(() => {
        blurPending = false
        scheduleFrame()
      }, 260)
    }

    update()
    viewport?.addEventListener('resize', schedule)
    viewport?.addEventListener('scroll', schedule)
    window.addEventListener('resize', schedule)
    document.addEventListener('focusin', onFocusIn)
    // 等点击和焦点切换完成，避免按钮移动、或切换输入框时短暂恢复全高。
    document.addEventListener('focusout', onFocusOut)
    return () => {
      window.clearTimeout(blurTimer)
      cancelAnimationFrame(animationFrame)
      viewport?.removeEventListener('resize', schedule)
      viewport?.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('focusout', onFocusOut)
      reset()
    }
  }, [enabled])

  return frameRef
}
