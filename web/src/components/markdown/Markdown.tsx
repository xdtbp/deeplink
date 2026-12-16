import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { Source } from '../../services/chat/view.js'
import { toMdAst } from '../../services/markdown/parse.js'
import { splitOpenDisplayMath } from '../../services/markdown/splitOpenMath.js'
import { useScrollToBottom } from '../messages/scrollContext.js'
import { MarkdownAstRenderer } from './MarkdownAstRenderer.js'
import { useThrottleMarkdownRender } from './useThrottleMarkdownRender.js'
import './markdown.css'
import './highlight.css'

/**
 * 流式正文的显示节奏：收到的增量先缓冲，再按固定速度平滑吐出，
 * 避免网络突发时一次蹦出一大段。正常流动保持约 60 字/秒，
 * 积压越多稍微加速追赶（上限 240 字/秒），流结束时快速但连续地收尾。
 */
const SMOOTH_BASE_CPS = 60
const SMOOTH_MAX_CPS = 240
const SMOOTH_DONE_MAX_CPS = 420
const SMOOTH_TICK_MS = 28
const SMOOTH_CATCHUP_GAP = 16

const useSmoothStreamingText = (content: string, loading: boolean): string => {
  const [display, setDisplay] = useState(() => (loading ? '' : content))
  const contentRef = useRef(content)
  const loadingRef = useRef(loading)
  const displayRef = useRef(loading ? 0 : content.length)
  const wasLoadingRef = useRef(loading)
  const activeRef = useRef(false)
  const timerRef = useRef(0)
  const lastTickRef = useRef(0)

  const stop = () => {
    activeRef.current = false
    if (timerRef.current) {
      window.clearTimeout(timerRef.current)
      timerRef.current = 0
    }
  }

  const tick = () => {
    timerRef.current = 0
    if (!activeRef.current) {
      return
    }
    const target = contentRef.current
    const now = performance.now()
    const dt = Math.min(0.06, Math.max(0.008, (now - lastTickRef.current) / 1000))
    lastTickRef.current = now
    let current = Math.min(displayRef.current, target.length)
    const remaining = target.length - current
    if (remaining <= 0) {
      if (!loadingRef.current) {
        activeRef.current = false
      } else {
        activeRef.current = false
      }
      if (current !== displayRef.current) {
        displayRef.current = current
        setDisplay(target.slice(0, current))
      }
      return
    }
    const draining = !loadingRef.current
    const backlog = Math.max(0, remaining - SMOOTH_CATCHUP_GAP)
    const rate = draining
      ? Math.min(SMOOTH_DONE_MAX_CPS, Math.max(120, SMOOTH_BASE_CPS * 2) + backlog * 2)
      : Math.min(SMOOTH_MAX_CPS, SMOOTH_BASE_CPS + backlog * 1.5)
    const step = Math.max(1, Math.floor(rate * dt))
    current = Math.min(target.length, current + step)
    displayRef.current = current
    setDisplay(target.slice(0, current))
    if (current < target.length || loadingRef.current) {
      timerRef.current = window.setTimeout(tick, SMOOTH_TICK_MS)
    } else {
      activeRef.current = false
    }
  }

  const start = () => {
    if (activeRef.current) {
      return
    }
    activeRef.current = true
    lastTickRef.current = performance.now()
    timerRef.current = window.setTimeout(tick, 12)
  }

  useEffect(() => {
    contentRef.current = content
    loadingRef.current = loading
    if (!loading) {
      if (!wasLoadingRef.current) {
        stop()
        displayRef.current = content.length
        setDisplay(content)
        return
      }
      wasLoadingRef.current = false
      if (displayRef.current > content.length) {
        displayRef.current = content.length
      }
      if (displayRef.current >= content.length) {
        stop()
        displayRef.current = content.length
        setDisplay(content)
        return
      }
      start()
      return
    }
    wasLoadingRef.current = true
    if (displayRef.current > content.length) {
      displayRef.current = content.length
      setDisplay(content)
    }
    if (displayRef.current < content.length) {
      start()
    }
  }, [content, loading])

  useEffect(() => {
    return () => {
      stop()
    }
  }, [])

  return loading || wasLoadingRef.current || activeRef.current ? display : content
}

/**
 * 渲染链路：节流 → 解析 AST → 渲染。
 * 传入 sources 时把正文里的 [citation:N] 渲染为角标。
 */
export const Markdown = memo(function Markdown({
  content,
  loading,
  cacheKey,
  className,
  disableLink,
  sources,
}: {
  content: string
  loading: boolean
  cacheKey: string
  className?: string
  disableLink: boolean
  sources?: Source[]
}) {
  const scrollToBottom = useScrollToBottom()
  const smoothContent = useSmoothStreamingText(content, loading)
  const throttledMarkdown = useThrottleMarkdownRender(smoothContent, loading)
  // 末尾没闭合的 $$：流式中先占位，写完再渲染；流式已结束则按源码样式收尾
  const pending = useMemo(() => splitOpenDisplayMath(throttledMarkdown), [throttledMarkdown])
  const ast = useMemo(
    () => (throttledMarkdown ? toMdAst(pending?.head ?? throttledMarkdown, { sources, disableLink }) : null),
    [throttledMarkdown, pending, sources, disableLink]
  )
  return ast ? (
    <MarkdownAstRenderer
      key={cacheKey}
      className={className}
      ast={ast}
      loading={loading}
      onUpdate={scrollToBottom}
      trailing={
        pending ? (
          loading ? (
            <span className="ds-markdown-math" aria-hidden="true">
              <span className="ds-math-pending-block" />
            </span>
          ) : (
            <p className="ds-markdown-paragraph ds-math-raw">{pending.tail}</p>
          )
        ) : null
      }
    />
  ) : null
})
