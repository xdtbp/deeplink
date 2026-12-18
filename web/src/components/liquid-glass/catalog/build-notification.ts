// @ts-nocheck
import type { ElementInteraction } from '../context'
import type { GlassElementConfig } from '../renderer'
import {
  DEFAULT_HIGHLIGHT,
  DP,
  LIGHT_PALETTE,
  type CatalogResult,
  type CatalogState,
  type ThemePalette,
} from './types'
import { applyVerticalCenter, makeBackButton, makeGlassShape, makePlainRect, makeText } from './helpers'
import { t, type Locale } from './i18n'

/** 通知中心：多条液态玻璃通知卡片（可点按高亮，支持明暗主题） */
export function buildNotification(
  W: number,
  H: number,
  onBack: () => void,
  state: CatalogState,
  palette: ThemePalette = LIGHT_PALETTE
): CatalogResult {
  const elements: GlassElementConfig[] = []
  const interactions: Record<string, ElementInteraction> = {}
  const locale: Locale = state.locale || 'zh'
  const contentColor = palette.backIconColor
  const textMain: [number, number, number, number] = [contentColor[0], contentColor[1], contentColor[2], 0.96]
  const textSub: [number, number, number, number] = [contentColor[0], contentColor[1], contentColor[2], 0.66]
  const textMeta: [number, number, number, number] = [contentColor[0], contentColor[1], contentColor[2], 0.48]

  const back = makeBackButton(onBack, palette)
  elements.push(back.element)
  interactions[back.element.id] = back.interaction

  // 轻微压暗背景，突出玻璃通知卡片
  const scrim = makePlainRect('notif-scrim', { x: 0, y: 0, w: W, h: H }, [0, 0, 0, 0.16], 0, false)
  elements.push(scrim)

  const padX = 20 * DP
  const cardW = W - padX * 2
  const items = [
    { key: 'msg', title: t('notification_msg_title', locale), body: t('notification_msg_body', locale), time: t('notification_now', locale), accent: [0.33, 0.56, 1, 1] as [number, number, number, number] },
    { key: 'download', title: t('notification_download_title', locale), body: t('notification_download_body', locale), time: t('notification_minutes', locale), accent: [0.2, 0.78, 0.62, 1] as [number, number, number, number] },
    { key: 'calendar', title: t('notification_calendar_title', locale), body: t('notification_calendar_body', locale), time: t('notification_hour', locale), accent: [1, 0.62, 0.24, 1] as [number, number, number, number] },
  ]

  let cursorY = 88 * DP
  elements.push(
    makeText(
      'notif-heading',
      { x: padX, y: 48, w: W - padX * 2, h: 28 },
      t('notification_center', locale),
      {
        color: textMain,
        fontSizePx: 18,
        fontWeight: 600,
        align: 'center',
        paddingPx: 0,
        halo: palette.homeTextHalo,
      },
      false
    )
  )

  for (const item of items) {
    const cardH = 116 * DP
    const card = makeGlassShape(
      `notif-card-${item.key}`,
      { x: padX, y: cursorY, w: cardW, h: cardH },
      {
        cornerRadius: 28 * DP,
        refractionHeight: 20 * DP,
        refractionAmount: -36 * DP,
        blurRadius: 8 * DP,
        saturation: 1.45,
        brightness: 0.04,
        contrast: 1,
        surfaceColor: [1, 1, 1, palette === LIGHT_PALETTE ? 0.2 : 0.12],
        highlight: { ...DEFAULT_HIGHLIGHT, mode: 2, alpha: 0.38 },
        depthEffect: true,
      }
    )
    card.isInteractive = true
    card.useSeparableBlur = true
    card.independentBackdrop = false
    if (state.capsuleShape) card.useContinuousSdf = true
    elements.push(card)
    interactions[card.id] = { onTap: () => {} }

    elements.push(
      makePlainRect(
        `notif-icon-${item.key}`,
        { x: padX + 16 * DP, y: cursorY + 16 * DP, w: 40 * DP, h: 40 * DP },
        item.accent,
        12 * DP
      )
    )
    elements.push(
      makeText(
        `notif-icon-letter-${item.key}`,
        { x: padX + 16 * DP, y: cursorY + 16 * DP, w: 40 * DP, h: 40 * DP },
        item.key === 'msg' ? 'D' : item.key === 'download' ? '↓' : '·',
        { color: [1, 1, 1, 0.95], fontSizePx: 18, fontWeight: 700, align: 'center', paddingPx: 0, halo: 'none' }
      )
    )
    elements.push(
      makeText(
        `notif-title-${item.key}`,
        { x: padX + 68 * DP, y: cursorY + 14 * DP, w: cardW - 68 * DP - 16 * DP, h: 24 },
        item.title,
        { color: textMain, fontSizePx: 15, fontWeight: 600, align: 'left', paddingPx: 0, halo: palette.homeTextHalo }
      )
    )
    elements.push(
      makeText(
        `notif-time-${item.key}`,
        { x: padX + cardW - 80 * DP, y: cursorY + 14 * DP, w: 64 * DP, h: 24 },
        item.time,
        { color: textMeta, fontSizePx: 12, fontWeight: 400, align: 'right', paddingPx: 0, halo: palette.homeTextHalo }
      )
    )
    elements.push(
      makeText(
        `notif-body-${item.key}`,
        { x: padX + 68 * DP, y: cursorY + 40 * DP, w: cardW - 84 * DP, h: 58 },
        item.body,
        { color: textSub, fontSizePx: 13, fontWeight: 400, align: 'left', paddingPx: 0, wrap: true, maxLines: 2, halo: palette.homeTextHalo }
      )
    )
    cursorY += cardH + 12 * DP
  }

  const contentHeight = cursorY + 24 * DP
  const finalHeight = applyVerticalCenter(elements, 0, contentHeight, H)
  return { elements, interactions, contentHeight: finalHeight }
}
