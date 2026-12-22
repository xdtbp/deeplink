import { useEffect, useRef, useState } from 'react'

/**
 * 流式 Markdown 按帧节流：内容变化时合并到下一帧渲染，既保持即时输出，
 * 又避免单帧内反复解析/重建 Markdown 造成的卡顿。
 *
 * 到达间隔已经超过一帧时直接排下一帧，不再先等 16ms 定时器再加一帧，
 * 流式首字延迟少一拍；高频小块仍按 16ms 合并。
 */
export const useThrottleMarkdownRender = (content: string, enable: boolean) => {
  const [output, setOutput] = useState(content)
  const latestRef = useRef(content)
  latestRef.current = content
  const frameRef = useRef(0)
  const timerRef = useRef(0)
  const enableRef = useRef(enable)
  const lastRenderRef = useRef(0)
  enableRef.current = enable

  useEffect(() => {
    if (!enable) {
      if (frameRef.current) {
        window.cancelAnimationFrame(frameRef.current)
        frameRef.current = 0
      }
      if (timerRef.current) {
        window.clearTimeout(timerRef.current)
        timerRef.current = 0
      }
      setOutput(content)
      return
    }
    if (frameRef.current || timerRef.current) {
      return
    }
    const runFrame = () => {
      frameRef.current = window.requestAnimationFrame(() => {
        frameRef.current = 0
        lastRenderRef.current = performance.now()
        if (enableRef.current) {
          setOutput(latestRef.current)
        }
      })
    }
    const elapsed = performance.now() - lastRenderRef.current
    if (elapsed >= 16) {
      runFrame()
    } else {
      timerRef.current = window.setTimeout(() => {
        timerRef.current = 0
        if (enableRef.current) {
          runFrame()
        }
      }, Math.max(0, 16 - elapsed))
    }
  }, [content, enable])

  useEffect(
    () => () => {
      if (frameRef.current) {
        window.cancelAnimationFrame(frameRef.current)
      }
      if (timerRef.current) {
        window.clearTimeout(timerRef.current)
      }
    },
    []
  )

  return enable ? output : content
}
