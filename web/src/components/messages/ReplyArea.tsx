import { useTranslate } from '../../i18n/index.js'
import { clsx } from '../../utils/clsx.js'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  IconBrowseOutline16,
  IconBrowseWarningOutline16,
  IconChevronDownOutline14,
  IconChevronRightOutline14,
  IconCheckedOutline14,
  IconCloseFill14,
  IconLinkOutline16,
  IconRightUpOutline14,
  IconSearchOutline16,
  IconSearchWarningOutline16,
  IconThinkOutline16,
} from '../base/icons.js'
import type { AssistantMessage } from '../../services/chat/types.js'
import { useSettings } from '../../services/settings.js'
import {
  getAreaTitle,
  isDeepSearchKind,
  isImageSearchKind,
  type FindStep,
  type OpenStep,
  type PageItem,
  type ReadLinkStep,
  type ReplyView,
  type SearchStep,
  type Source,
  type Step,
} from '../../services/chat/view.js'
import { Tooltip } from '../base/Tooltip.js'
import { Markdown } from '../markdown/Markdown.js'
import { SiteThumbnails } from '../search/SiteLogo.js'
import { toggleSearchPanel, useSearchPanel } from '../search/searchPanelState.js'
import styles from './ReplyArea.module.css'
import './thinking.markdown.css'

/** 进行中时每秒刷新，用于思考用时与搜索词轮播 */
const useTicker = (active: boolean, interval: number) => {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!active) {
      return
    }
    const timer = setInterval(() => setTick((value) => value + 1), interval)
    return () => clearInterval(timer)
  }, [active, interval])
  return tick
}

/**
 * 思考与工具步骤的时间线：
 * 开启深度思考时带可折叠的标题（正在思考 / 正在搜索 / 正在浏览网页 / 已思考（用时 N 秒））；
 * 未开启时只有工具步骤（如普通搜索的「已阅读 N 个网页」）。
 */
export const ReplyArea = memo(function ReplyArea({
  message,
  view,
  streaming,
  hasResponse,
}: {
  message: AssistantMessage
  view: ReplyView
  streaming: boolean
  hasResponse: boolean
}) {
  useTranslate()
  // 思考过程展示：折叠 / 完整展开 / 仅展示最新部分
  const thinkingDisplay = useSettings((state) => state.thinkingDisplay)
  const latestOnly = thinkingDisplay === 'latest'
  // 展开状态：只有「完整展示」默认展开；「折叠」与「仅展示最新」默认收起（后者显示 6 行预览）
  const [expanded, setExpanded] = useState(thinkingDisplay === 'full')
  // 高度过渡只在用户点击展开/收起时启用；首屏挂载与流式测量直接定高，避免页面高度二次变化
  const [animateHeight, setAnimateHeight] = useState(false)
  // 手动收起时保留内容节点直到高度动画播完，否则会瞬间卸载没有过渡
  const [manualCollapsing, setManualCollapsing] = useState(false)
  const manualCollapseTimer = useRef(0)
  const stepsRef = useRef<HTMLDivElement>(null)
  const titleRef = useRef<HTMLDivElement>(null)
  const [stepsHeight, setStepsHeight] = useState(0)
  const titleActive = streaming && !hasResponse
  const hasThinking = message.thinking ?? view.steps.some((step) => step.type === 'thinking')
  useTicker(titleActive, 1000)

  // 未记录请求开关时，按是否有思考内容显示标题。
  const title = hasThinking ? getAreaTitle(view, streaming, Date.now(), hasResponse) : null
  const stopped = !streaming && !hasResponse
  // 「仅展示最新部分」：只在 AI 输出过程中显示 6 行最新思考，输出完成后折叠不展示；
  // 「折叠」在思考阶段同样显示最新几行思考，正文开始后折叠，避免等待正文时一片空白；
  // 用户点击标题展开时展示完整思考内容，而不是 6 行预览。
  const preview =
    streaming &&
    !expanded &&
    title !== null &&
    (latestOnly || (thinkingDisplay === 'collapsed' && !hasResponse))
  // 生成结束后保留预览节点做折叠高度动画，动画完成再卸载，避免一闪直接消失
  const wasPreviewRef = useRef(false)
  const [previewClosing, setPreviewClosing] = useState(false)
  const previewCloseTimer = useRef(0)
  const closingPreview =
    !preview && !expanded && (previewClosing || wasPreviewRef.current)
  useLayoutEffect(() => {
    if (preview) {
      wasPreviewRef.current = true
      if (previewClosing) {
        setPreviewClosing(false)
      }
      if (previewCloseTimer.current) {
        window.clearTimeout(previewCloseTimer.current)
        previewCloseTimer.current = 0
      }
      return
    }
    if (!wasPreviewRef.current) {
      return
    }
    wasPreviewRef.current = false
    setPreviewClosing(true)
    if (previewCloseTimer.current) {
      window.clearTimeout(previewCloseTimer.current)
    }
    previewCloseTimer.current = window.setTimeout(() => {
      previewCloseTimer.current = 0
      setPreviewClosing(false)
    }, 220)
  }, [preview, previewClosing])
  useEffect(
    () => () => {
      if (previewCloseTimer.current) {
        window.clearTimeout(previewCloseTimer.current)
      }
      if (manualCollapseTimer.current) {
        window.clearTimeout(manualCollapseTimer.current)
      }
    },
    []
  )
  // 只有展开或流式预览时才需要测量高度；折叠态 height 固定为 0，不必每帧重排
  const needsHeight = expanded || preview

  // 切换展示方式时同步展开状态
  useEffect(() => {
    setExpanded(thinkingDisplay === 'full')
  }, [thinkingDisplay])

  // 流式 6 行预览保持贴底，正在生成的内容始终可见
  useEffect(() => {
    if (!preview) {
      return
    }
    const element = stepsRef.current
    if (element) {
      element.scrollTop = element.scrollHeight
    }
  }, [view.steps, preview])

  // 用实际内容高度做展开 / 折叠动画；思考流式增长时同步更新
  useLayoutEffect(() => {
    const element = stepsRef.current
    if (!element || !needsHeight) {
      setStepsHeight(0)
      return
    }
    let last = -1
    const update = () => {
      const height = element.scrollHeight
      // 流式预览只显示 6 行，超过 132px 后不再跟着流式内容反复 setState
      const target = preview ? Math.min(height, 132) : height
      if (target !== last) {
        last = target
        setStepsHeight(target)
      }
    }
    update()
    const frame = window.requestAnimationFrame(update)
    return () => window.cancelAnimationFrame(frame)
  }, [view.steps, thinkingDisplay, needsHeight, expanded, preview])
  // 必须在提前 return 之前调用，否则重新生成时从空回复变成有内容会触发 hooks 数量变化
  const stepsContent = useMemo(
    () =>
      view.steps.map((step, index) => (
        <StepItem
          key={stepKey(step, index)}
          step={step}
          message={message}
          sources={view.sources}
          streaming={streaming}
          isLast={index === view.steps.length - 1}
          thinkingTail={preview}
        />
      )),
    [view.steps, view.sources, message, streaming, preview]
  )
  if (view.steps.length === 0 && !(message.thinking && streaming)) {
    return null
  }
  // 折叠/仅最新预览时不挂完整思考正文：历史超长思考的 Markdown 解析是最大开销
  const renderSteps = !title || expanded || preview || closingPreview || manualCollapsing
  const toggleExpanded = () => {
    const next = !expanded
    setAnimateHeight(true)
    if (manualCollapseTimer.current) {
      window.clearTimeout(manualCollapseTimer.current)
      manualCollapseTimer.current = 0
    }
    if (next) {
      setManualCollapsing(false)
      manualCollapseTimer.current = window.setTimeout(() => {
        manualCollapseTimer.current = 0
        setAnimateHeight(false)
      }, 220)
    } else {
      setManualCollapsing(true)
      manualCollapseTimer.current = window.setTimeout(() => {
        manualCollapseTimer.current = 0
        setManualCollapsing(false)
        setAnimateHeight(false)
      }, 220)
    }
    setExpanded(next)
    if (!next) {
      // 收起后把标题带回视野，避免用户不知道当前停在哪
      window.setTimeout(() => {
        titleRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      }, 240)
    }
  }
  return (
    <div className={styles.area}>
      {title ? (
        <div
          ref={titleRef}
          className={clsx(styles.title, expanded && styles.titleSticky)}
          onClick={toggleExpanded}
        >
          <span className={clsx(styles.titleIcon, stopped && styles.stoppedIcon)}>
            <IconThinkOutline16 />
          </span>
          <span className={clsx(styles.titleText, titleActive && styles.shimmer)}>{title}</span>
          {expanded ? <IconChevronDownOutline14 /> : <IconChevronRightOutline14 />}
        </div>
      ) : null}
      {!title ? (
        <div ref={stepsRef} className={styles.steps}>
          {stepsContent}
        </div>
      ) : renderSteps ? (
        <div
          className={clsx(
            styles.stepsViewport,
            (animateHeight || closingPreview || manualCollapsing) && styles.stepsViewportAnimated
          )}
          style={{
            height: expanded
              ? stepsHeight
              : preview
                ? Math.min(stepsHeight, 132)
                : 0,
          }}
        >
          <div
            ref={stepsRef}
            className={clsx(styles.steps, (preview || closingPreview) && styles.stepsLatest)}
          >
            {stepsContent}
          </div>
        </div>
      ) : null}
    </div>
  )
})

const stepKey = (step: Step, index: number) =>
  step.type === 'thinking' || step.type === 'text' || step.type === 'search'
    ? step.key
    : `${step.type}-${index}`

const StepItem = ({
  step,
  message,
  sources,
  streaming,
  isLast,
  thinkingTail,
}: {
  step: Step
  message: AssistantMessage
  sources: Source[]
  streaming: boolean
  isLast: boolean
  thinkingTail: boolean
}) => {
  switch (step.type) {
    case 'thinking': {
      const lastBlock = step.blocks.at(-1)
      const thinking =
        streaming && lastBlock?.startedAt !== undefined && lastBlock.endedAt === undefined
      const full = step.blocks.map((block) => block.thinking).join('')
      // 「仅展示最新」预览只解析末尾一小段，超长思考不再拖慢首屏
      const content =
        thinkingTail && full.length > 1600
          ? `…\n${full.slice(-1600).replace(/^[^\n]*\n?/, '')}`
          : full
      return (
        <ContentItem isLast={isLast} active={thinking}>
          <Markdown
            content={content}
            loading={streaming && isLast}
            cacheKey={`${message.id}-${step.key}`}
            disableLink
            sources={sources}
            instant
          />
        </ContentItem>
      )
    }
    case 'text':
      return (
        <ContentItem isLast={isLast} active={false}>
          <Markdown
            content={step.markdown}
            loading={streaming && isLast}
            cacheKey={`${message.id}-${step.key}`}
            disableLink={false}
            sources={sources}
          />
        </ContentItem>
      )
    case 'search':
      return <SearchRow step={step} message={message} streaming={streaming} isLast={isLast} />
    case 'open':
      return <OpenRow step={step} sources={sources} isLast={isLast} />
    case 'find':
      return <FindRow step={step} isLast={isLast} />
    case 'read_link':
      return <ReadLinkRow step={step} isLast={isLast} />
    default:
      return null
  }
}

/** 思考或过程性文字：左侧圆点 + 竖线，小号 markdown */
const ContentItem = ({
  children,
  active,
  isLast,
}: {
  children: ReactNode
  active: boolean
  isLast: boolean
}) => (
  <div className={clsx(styles.content, 'ds-think-content', isLast && styles.lastItem)}>
    <span className={styles.dot}>
      <span className={clsx(styles.dotInner, !active && styles.inactive)} />
    </span>
    {children}
  </div>
)

/** 搜索：普通搜索为「已阅读 N 个网页」，边想边搜为「搜索到 N 个网页」，点击打开搜索结果 */
const SearchRow = ({
  step,
  message,
  streaming,
  isLast,
}: {
  step: SearchStep
  message: AssistantMessage
  streaming: boolean
  isLast: boolean
}) => {
  const t = useTranslate()
  const entry = useSearchPanel((state) => state.entry)
  const wip = step.status === 'wip'
  const tick = useTicker(wip && step.queries.length > 1, 2000)
  const count = step.results.length
  const clickable = !wip && count > 0
  const panelEntry = `${message.id}-search-${step.key}`
  const failed = step.status === 'failed'
  const interrupted = failed && !streaming && message.status === 'stopped'

  let body: ReactNode
  if (wip) {
    body =
      step.queries.length > 0 ? (
        <>
          <span className={styles.prefix}>{t('toolSearchIntro')}</span>
          <span className={styles.query} key={tick}>
            {step.queries[tick % step.queries.length]}
          </span>
        </>
      ) : (
        <span>{t(isImageSearchKind(step.kind) ? 'imageSearching' : 'messageSearching')}</span>
      )
  } else if (interrupted) {
    body = <span>{t('searchStopped')}</span>
  } else if (failed) {
    body = <span>{t('toolSearchFail')}</span>
  } else if (count === 0) {
    body = (
      <span>{t(isDeepSearchKind(step.kind) ? 'toolSearchNoResult' : 'messageSearchNoResult')}</span>
    )
  } else {
    const text = t(
      isDeepSearchKind(step.kind)
        ? count === 1
          ? 'toolSearch1Result'
          : 'toolSearchResults'
        : count === 1
          ? 'messageSearchResult'
          : 'messageSearchResults',
      { count }
    )
    body = (
      <>
        <span className={styles.summary}>{text}</span>
        <SiteThumbnails sources={step.results} />
      </>
    )
  }
  return (
    <div
      className={clsx(
        styles.row,
        !isLast && styles.withLine,
        clickable && styles.clickable,
        entry === panelEntry && styles.active
      )}
      onClick={clickable ? () => toggleSearchPanel(panelEntry, step.results) : undefined}
    >
      <span className={styles.rowIcon}>
        {failed ? <IconSearchWarningOutline16 /> : <IconSearchOutline16 />}
      </span>
      {body}
    </div>
  )
}

/** 工具行外壳：左侧图标，右侧可换行的内容 */
const ToolRow = ({
  icon,
  children,
  isLast,
}: {
  icon: ReactNode
  children: ReactNode
  isLast: boolean
}) => (
  <div className={clsx(styles.tool, !isLast && styles.withLine)}>
    <span className={clsx(styles.rowIcon, styles.toolIcon)}>{icon}</span>
    <div className={styles.toolBody}>{children}</div>
  </div>
)

const PageLink = ({ page, failedTip }: { page: PageItem; failedTip?: string }) => (
  <span
    className={clsx(styles.page, page.status === 'failed' ? styles.pageFailed : styles.pageDone)}
  >
    {page.status === 'failed' ? (
      <Tooltip content={failedTip}>
        <span className={styles.pageText}>{page.title}</span>
      </Tooltip>
    ) : (
      <a className={styles.pageText} href={page.url} target="_blank" rel="noreferrer">
        {page.title}
      </a>
    )}
    <span className={styles.pageIcon}>
      <IconRightUpOutline14 />
    </span>
  </span>
)

/** 边想边搜打开的网页：「浏览 N 个页面」+ 最多 5 个页面 */
const OpenRow = ({
  step,
  sources,
  isLast,
}: {
  step: OpenStep
  sources: Source[]
  isLast: boolean
}) => {
  const t = useTranslate()
  const allFailed = step.pages.every((page) => page.status === 'failed')
  const count = step.pages.length
  const intro = t(count === 1 ? 'toolOpenOneIntro' : 'toolOpensIntro', { count })
  const panelEntry = `open-${step.pages[0]?.id}`
  return (
    <ToolRow
      icon={allFailed ? <IconBrowseWarningOutline16 /> : <IconBrowseOutline16 />}
      isLast={isLast}
    >
      {allFailed ? (
        t('toolOpenFail')
      ) : (
        <>
          <span className={styles.intro}>{intro}</span>
          {step.pages.slice(0, 5).map((page) => (
            <PageLink key={page.id} page={page} failedTip={t('toolOpenFailTooltip')} />
          ))}
          {count > 5 ? (
            <span
              className={styles.chip}
              onClick={() =>
                toggleSearchPanel(
                  panelEntry,
                  sources.filter((source) => step.pages.some((page) => page.url === source.url))
                )
              }
            >
              {t('toolOpenViewAll')}
            </span>
          ) : null}
        </>
      )}
    </ToolRow>
  )
}

/** 边想边搜的页内查找：「查找关键词」+ 关键词标签 */
const FindRow = ({ step, isLast }: { step: FindStep; isLast: boolean }) => {
  const t = useTranslate()
  const allFailed = step.patterns.every((item) => item.status === 'failed')
  return (
    <ToolRow
      icon={allFailed ? <IconBrowseWarningOutline16 /> : <IconBrowseOutline16 />}
      isLast={isLast}
    >
      {allFailed ? (
        t('toolFindFail')
      ) : (
        <>
          <span className={styles.intro}>{t('toolFindIntro')}</span>
          {step.patterns.map((item) => (
            <Tooltip
              key={item.id}
              content={item.status === 'failed' ? t('toolFindFailTooltip') : null}
            >
              <span className={clsx(styles.chip, item.status === 'failed' && styles.chipFailed)}>
                {item.status === 'wip' ? null : (
                  <span className={styles.chipIcon}>
                    {item.status === 'failed' ? <IconCloseFill14 /> : <IconCheckedOutline14 />}
                  </span>
                )}
                <span className={styles.chipText}>{item.pattern}</span>
              </span>
            </Tooltip>
          ))}
        </>
      )}
    </ToolRow>
  )
}

/** 阅读用户消息中的链接：视图只保留仍在读取的链接。 */
const ReadLinkRow = ({ step, isLast }: { step: ReadLinkStep; isLast: boolean }) => {
  const t = useTranslate()
  return (
    <ToolRow icon={<IconLinkOutline16 />} isLast={isLast}>
      <span className={clsx(styles.intro, styles.shimmer)}>{t('readingLink')}</span>
      {step.links.map((link) => (
        <PageLink key={link.id} page={link} />
      ))}
    </ToolRow>
  )
}
