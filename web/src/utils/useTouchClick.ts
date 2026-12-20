import { useRef, type MouseEvent as ReactMouseEvent, type PointerEvent } from 'react'

/**
 * 真机触摸时，若当前焦点在输入框 / 键盘正在收起，第一次点击可能被浏览器吞掉。
 * 触摸抬手时直接触发一次，并在捕获阶段吞掉随后的合成 click：
 * - 避免同一次点击触发两次；
 * - 避免新打开的弹窗刚挂载就被合成 click 点到遮罩而立即关闭。
 * 鼠标仍只走原生 click。
 */
export const useTouchClick = <T extends HTMLElement = HTMLElement>(
  onActivate: () => void
) => {
  const activateRef = useRef(onActivate)
  activateRef.current = onActivate
  const startRef = useRef<{ x: number; y: number; id: number } | null>(null)
  const activatedAtRef = useRef(0)
  const swallowRef = useRef<(() => void) | null>(null)

  const swallowNextClick = () => {
    swallowRef.current?.()
    const block = (event: Event) => {
      event.preventDefault()
      event.stopPropagation()
      if (event.type === 'click') {
        cleanup()
      }
    }
    const events = ['mousedown', 'mouseup', 'click'] as const
    let timer = 0
    const cleanup = () => {
      for (const name of events) {
        window.removeEventListener(name, block, true)
      }
      if (timer) {
        window.clearTimeout(timer)
        timer = 0
      }
      if (swallowRef.current === cleanup) {
        swallowRef.current = null
      }
    }
    swallowRef.current = cleanup
    for (const name of events) {
      window.addEventListener(name, block, true)
    }
    timer = window.setTimeout(cleanup, 400)
  }

  const onPointerDown = (event: PointerEvent<T>) => {
    if (event.pointerType === 'mouse') {
      startRef.current = null
      return
    }
    startRef.current = { x: event.clientX, y: event.clientY, id: event.pointerId }
  }
  const onPointerUp = (event: PointerEvent<T>) => {
    const start = startRef.current
    startRef.current = null
    if (!start || start.id !== event.pointerId) {
      return
    }
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    if (dx * dx + dy * dy > 144) {
      return
    }
    swallowNextClick()
    activatedAtRef.current = Date.now()
    activateRef.current()
  }
  const onPointerCancel = () => {
    startRef.current = null
  }
  const onClick = (event: ReactMouseEvent<T>) => {
    if (Date.now() - activatedAtRef.current < 700) {
      activatedAtRef.current = 0
      event.preventDefault()
      return
    }
    activateRef.current()
  }
  return { onPointerDown, onPointerUp, onPointerCancel, onClick }
}
