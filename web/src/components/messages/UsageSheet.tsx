import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslate } from '../../i18n/index.js'
import { priceFor, totalInputTokens } from '../../services/chat/cost.js'
import { pushBackHandler } from '../../services/backStack.js'
import type { AssistantMessage } from '../../services/chat/types.js'
import { useIsMobile } from '../../app/viewport.js'
import { IconDataOutline16 } from '../base/icons.js'
import { getLayoutRect, getLayoutViewportSize } from '../../utils/layoutViewport.js'
import styles from './UsageSheet.module.css'

const formatAmount = (value: number): string => {
  if (!Number.isFinite(value) || value <= 0) {
    return '0'
  }
  return value.toFixed(8).replace(/0+$/, '').replace(/\.$/, '')
}

const formatPrice = (value: number): string => String(Number(value.toFixed(4)))
const formatNumber = (value: number): string => Math.round(value).toLocaleString('en-US')

type BreakdownCost = { label?: string | null; value?: string; currency?: string }
type BreakdownItem = {
  title?: string
  subtitle?: string | null
  unitPrice?: string
  quantity?: string
  cost?: string
}
type BreakdownSection = { title?: string; items?: BreakdownItem[] }
type Breakdown = {
  title?: string
  description?: string
  badges?: { text?: string; style?: string }[]
  cost?: BreakdownCost[]
  sections?: BreakdownSection[]
  footer?: { text?: string; progress?: number }
  notices?: { segments?: { text?: string }[] }[]
}

type Row = {
  title: string
  sub?: string
  price: number
  tokens: number
  amount: number
}

const camelKey = (key: string) => key.replace(/_([a-z])/g, (_, char: string) => char.toUpperCase())
const transferBreakdown = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(transferBreakdown)
  }
  if (!value || typeof value !== 'object') {
    return value
  }
  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    out[camelKey(key)] = transferBreakdown(child)
  }
  return out
}

export const UsageSheet = ({
  message,
  turnTokens,
  anchor,
  onClose,
}: {
  message: AssistantMessage
  turnTokens?: number
  anchor?: HTMLElement | null
  onClose: () => void
}) => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const [closing, setClosing] = useState(false)
  const timerRef = useRef(0)
  const sheetRef = useRef<HTMLDivElement>(null)
  const [bubblePos, setBubblePos] = useState<{
    top: number
    left: number
    placement: 'top' | 'bottom'
    arrowX: number
  } | null>(null)

  // 平板模式：以触发按钮为锚点，在按钮上方/下方显示气泡
  useLayoutEffect(() => {
    if (isMobile || !anchor) {
      setBubblePos(null)
      return
    }
    const update = () => {
      const sheet = sheetRef.current
      if (!sheet) {
        return
      }
      const a = getLayoutRect(anchor)
      const viewport = getLayoutViewportSize()
      const bw = sheet.offsetWidth
      const bh = sheet.offsetHeight
      const margin = 12
      const gap = 10
      const spaceAbove = a.top - gap - margin
      const spaceBelow = viewport.height - a.bottom - gap - margin
      const placement: 'top' | 'bottom' =
        spaceAbove >= bh || spaceAbove >= spaceBelow ? 'top' : 'bottom'
      let top = placement === 'top' ? a.top - gap - bh : a.bottom + gap
      top = Math.max(margin, Math.min(viewport.height - bh - margin, top))
      const anchorCenter = a.left + a.width / 2
      const left = Math.max(
        margin,
        Math.min(viewport.width - bw - margin, anchorCenter - bw / 2)
      )
      const arrowX = Math.max(18, Math.min(bw - 18, anchorCenter - left))
      setBubblePos((prev) =>
        prev &&
        Math.abs(prev.top - top) < 0.5 &&
        Math.abs(prev.left - left) < 0.5 &&
        prev.placement === placement &&
        Math.abs(prev.arrowX - arrowX) < 0.5
          ? prev
          : { top, left, placement, arrowX }
      )
    }
    update()
    const frame = requestAnimationFrame(update)
    const observer = new ResizeObserver(update)
    if (sheetRef.current) {
      observer.observe(sheetRef.current)
    }
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [isMobile, anchor, message.id, closing])
  const closingRef = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const close = useCallback(() => {
    if (closingRef.current) {
      return
    }
    closingRef.current = true
    setClosing(true)
    window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => onCloseRef.current(), 200)
  }, [])
  useEffect(
    () => () => {
      window.clearTimeout(timerRef.current)
    },
    []
  )

  useEffect(() => pushBackHandler(close), [close])

  const usage = message.usage
  const breakdown = transferBreakdown(message.usageBreakdown) as Breakdown | undefined
  if (!usage && !breakdown && !turnTokens) {
    return null
  }

  const renderBreakdown = () => {
    if (!breakdown) {
      return null
    }
    const costs = (breakdown.cost ?? []).filter((item) => item?.value)
    const costText = (item: BreakdownCost) => {
      const value = item.value ?? ''
      const hasUnit = /[元¥$€£]|CNY|USD/.test(value)
      return `${item.label ? `${item.label} ` : ''}${value}${item.currency && !hasUnit ? ` ${item.currency}` : ''}`
    }
    const totalText = costs.length === 1 ? costText(costs[0]) : costs.map(costText).join(' / ')
    const notices = (breakdown.notices ?? [])
      .map((notice) => (notice.segments ?? []).map((segment) => segment.text ?? '').join(''))
      .filter(Boolean)
    return (
      <>
        <div className={styles.head}>
          <div className={styles.headText}>
            <span className={styles.title}>
              <span className={styles.headIcon} aria-hidden>
                <IconDataOutline16 />
              </span>
              <span className={styles.titleText}>
                {breakdown.title || t('usageTitle')}
              </span>
              {(breakdown.badges ?? []).map((badge, index) =>
                badge?.text ? (
                  <span key={index} className={styles.badge}>
                    {badge.text}
                  </span>
                ) : null
              )}
            </span>
            {breakdown.description ? (
              <span className={styles.sub}>{breakdown.description}</span>
            ) : null}
          </div>
          {totalText ? <span className={styles.total}>{totalText}</span> : null}
        </div>
        {notices.map((text, index) => (
          <div key={index} className={styles.note}>
            {text}
          </div>
        ))}
        {(breakdown.sections ?? []).map((section, sectionIndex) => (
          <div key={sectionIndex} className={styles.card} data-ds-usage-card="">
            {section.title ? <div className={styles.sectionTitle}>{section.title}</div> : null}
            {(section.items ?? []).map((item, itemIndex) => (
              <div key={itemIndex} className={styles.row}>
                {itemIndex > 0 ? <div className={styles.divider} /> : null}
                <div className={styles.rowGrid}>
                  <div className={styles.rowTitle}>
                    <span>{item.title ?? ''}</span>
                    {item.subtitle ? <span className={styles.rowSub}>{item.subtitle}</span> : null}
                  </div>
                  <div className={styles.fields}>
                    {item.unitPrice ? (
                      <div className={styles.field}>
                        <span className={styles.fieldLabel}>{t('usageUnitPrice')}</span>
                        <span className={styles.fieldValue}>{item.unitPrice}</span>
                      </div>
                    ) : null}
                    {item.quantity ? (
                      <div className={styles.field}>
                        <span className={styles.fieldLabel}>{t('usageQuantity')}</span>
                        <span className={styles.fieldValue}>{item.quantity}</span>
                      </div>
                    ) : null}
                    {item.cost ? (
                      <div className={styles.field}>
                        <span className={styles.fieldLabel}>{t('usageAmount')}</span>
                        <span className={styles.fieldValue}>{item.cost}</span>
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            ))}
          </div>
        ))}
        <div className={styles.footer}>
          <span
            className={styles.ring}
            data-progress={typeof breakdown.footer?.progress === 'number' ? 'true' : 'false'}
            aria-hidden
          />
          {breakdown.footer?.text ?? ''}
        </div>
      </>
    )
  }

  const renderLocalUsage = () => {
    if (!usage) {
      return null
    }
    const { peak, price } = priceFor(message.model, message.createdAt)
    const hitTokens = usage.cache_read_input_tokens
    const missTokens = usage.input_tokens + usage.cache_creation_input_tokens
    const outputTokens = usage.output_tokens
    const amount = (tokens: number, unit: number) => (tokens * unit) / 1_000_000
    const rows: Row[] = []
    if (hitTokens > 0) {
      rows.push({
        title: t('usageInput'),
        sub: t('usageCacheHit'),
        price: price.cachedHit,
        tokens: hitTokens,
        amount: amount(hitTokens, price.cachedHit),
      })
    }
    if (missTokens > 0) {
      rows.push({
        title: t('usageInput'),
        sub: t('usageCacheMiss'),
        price: price.cachedMiss,
        tokens: missTokens,
        amount: amount(missTokens, price.cachedMiss),
      })
    }
    rows.push({
      title: t('usageOutput'),
      price: price.output,
      tokens: outputTokens,
      amount: amount(outputTokens, price.output),
    })
    const total = rows.reduce((sum, row) => sum + row.amount, 0)
    const contextPercent = Math.min(100, Math.round((totalInputTokens(usage) / 1_000_000) * 100))
    return (
      <>
        <div className={styles.head}>
          <div className={styles.headText}>
            <span className={styles.title}>
              <span className={styles.headIcon} aria-hidden>
                <IconDataOutline16 />
              </span>
              <span className={styles.titleText}>{t('usageTitle')}</span>
            </span>
            <span className={styles.sub}>
              {peak ? t('usagePricingPeak') : t('usagePricingOffPeak')}
            </span>
          </div>
          <span className={styles.total}>
            {formatAmount(total)} {t('usageCurrencyUnit')}
          </span>
        </div>
        {peak ? <div className={styles.note}>{t('usagePeakNote')}</div> : null}
        <div className={styles.card} data-ds-usage-card="">
          {rows.map((row, index) => (
            <div key={`${row.title}-${row.sub ?? ''}`} className={styles.row}>
              {index > 0 ? <div className={styles.divider} /> : null}
              <div className={styles.rowGrid}>
                <div className={styles.rowTitle}>
                  <span>{row.title}</span>
                  {row.sub ? <span className={styles.rowSub}>{row.sub}</span> : null}
                </div>
                <div className={styles.fields}>
                  <div className={styles.field}>
                    <span className={styles.fieldLabel}>{t('usageUnitPrice')}</span>
                    <span className={styles.fieldValue}>
                      {formatPrice(row.price)} {t('usagePriceUnit')}
                    </span>
                  </div>
                  <div className={styles.field}>
                    <span className={styles.fieldLabel}>{t('usageQuantity')}</span>
                    <span className={styles.fieldValue}>{formatNumber(row.tokens)} tokens</span>
                  </div>
                  <div className={styles.field}>
                    <span className={styles.fieldLabel}>{t('usageAmount')}</span>
                    <span className={styles.fieldValue}>
                      {formatAmount(row.amount)} {t('usageCurrencyUnit')}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
        <div className={styles.footer}>
          <span className={styles.ring} aria-hidden />
          {t('usageContextUsed', { percent: String(contextPercent) })}
        </div>
      </>
    )
  }

  const bubble = !isMobile && bubblePos !== null
  return createPortal(
    <div
      className={`${styles.backdrop} ${closing ? styles.backdropClosing : ''} ${
        isMobile ? '' : styles.backdropBubble
      }`}
      onClick={close}
      data-ds-no-select=""
    >
      <div
        ref={sheetRef}
        className={`${styles.sheet} ${closing ? styles.sheetClosing : ''} ${
          isMobile ? '' : styles.bubbleSheet
        } ${
          bubble && bubblePos?.placement === 'top' ? styles.bubbleAbove : styles.bubbleBelow
        }`}
        role="dialog"
        aria-label={t('usageTitle')}
        data-ds-usage-sheet=""
        style={
          isMobile
            ? undefined
            : bubblePos
              ? {
                  top: bubblePos.top,
                  left: bubblePos.left,
                  ['--arrow-x' as string]: `${bubblePos.arrowX}px`,
                }
              : { visibility: 'hidden', top: 0, left: 0 }
        }
        onClick={(event) => event.stopPropagation()}
      >
        {isMobile ? <div className={styles.grabber} aria-hidden /> : <div className={styles.bubbleArrow} aria-hidden />}
        <div className={isMobile ? undefined : styles.bubbleContent}>
        {breakdown ? (
          renderBreakdown()
        ) : usage ? (
          renderLocalUsage()
        ) : (
          <>
            <div className={styles.head}>
              <div className={styles.headText}>
                <span className={styles.title}>
                  <span className={styles.headIcon} aria-hidden>
                    <IconDataOutline16 />
                  </span>
                  <span className={styles.titleText}>{t('usageTitle')}</span>
                </span>
                <span className={styles.sub}>{t('usageNoBreakdown')}</span>
              </div>
            </div>
            <div className={styles.card} data-ds-usage-card="">
              <div className={styles.row}>
                <div className={styles.rowGrid}>
                  <div className={styles.rowTitle}>
                    <span>{t('usageTurnUsage')}</span>
                  </div>
                  <div className={styles.fields}>
                    <div className={styles.field}>
                      <span className={styles.fieldLabel}>{t('usageQuantity')}</span>
                      <span className={styles.fieldValue}>{formatNumber(turnTokens ?? 0)} tokens</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </>
        )}
        </div>
      </div>
    </div>,
    document.body
  )
}
