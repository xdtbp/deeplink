export type AppPartParamKey =
  | 'opacity'
  | 'brightness'
  | 'contrast'
  | 'saturation'
  | 'hue'
  | 'blur'
  | 'backdropBlur'
  | 'radius'
  | 'borderWidth'
  | 'glow'

export type AppPartParams = Partial<Record<AppPartParamKey, number>>

export const APP_PART_PARAM_KEYS: readonly AppPartParamKey[] = [
  'opacity',
  'brightness',
  'contrast',
  'saturation',
  'hue',
  'blur',
  'backdropBlur',
  'radius',
  'borderWidth',
  'glow',
]

export const APP_PART_PARAM_DEFS: Record<
  AppPartParamKey,
  { min: number; max: number; step: number; default: number }
> = {
  opacity: { min: 0, max: 100, step: 1, default: 100 },
  brightness: { min: 20, max: 250, step: 1, default: 100 },
  contrast: { min: 20, max: 250, step: 1, default: 100 },
  saturation: { min: 0, max: 300, step: 1, default: 100 },
  hue: { min: 0, max: 360, step: 1, default: 0 },
  blur: { min: 0, max: 12, step: 0.5, default: 0 },
  backdropBlur: { min: 0, max: 30, step: 1, default: 0 },
  radius: { min: 0, max: 80, step: 1, default: 0 },
  borderWidth: { min: 0, max: 6, step: 0.5, default: 0 },
  glow: { min: 0, max: 100, step: 1, default: 0 },
}

export type AppGlassPartDef = {
  id: string
  categoryZh: string
  categoryEn: string
  labelZh: string
  labelEn: string
  selectors: string[]
}

/** 当前应用里所有使用液态玻璃样式的界面元素（与 liquid-glass.css 的分组一一对应） */
export const APP_GLASS_PARTS: readonly AppGlassPartDef[] = [
  {
    id: 'main-content',
    categoryZh: '外壳与侧边栏',
    categoryEn: 'Shell & sidebar',
    labelZh: '主内容面板',
    labelEn: 'Main content panel',
    selectors: ['[class^="frame-"] > [class^="main-"] > [class^="content-"]'],
  },
  {
    id: 'loading-view',
    categoryZh: '外壳与侧边栏',
    categoryEn: 'Shell & sidebar',
    labelZh: '加载页面',
    labelEn: 'Loading view',
    selectors: ['[class^="loadingView-"]'],
  },
  {
    id: 'sidebar',
    categoryZh: '外壳与侧边栏',
    categoryEn: 'Shell & sidebar',
    labelZh: '侧边栏',
    labelEn: 'Sidebar',
    selectors: ['[class^="sider-"]'],
  },
  {
    id: 'drawer',
    categoryZh: '外壳与侧边栏',
    categoryEn: 'Shell & sidebar',
    labelZh: '侧边抽屉',
    labelEn: 'Sidebar drawer',
    selectors: ['[class^="drawer-"]:not([class*="Mask-"])'],
  },
  {
    id: 'sidebar-new-chat',
    categoryZh: '外壳与侧边栏',
    categoryEn: 'Shell & sidebar',
    labelZh: '开启新对话按钮',
    labelEn: 'New chat button',
    selectors: ['[class^="sider-"] [class^="newChatButton-"]'],
  },
  {
    id: 'sidebar-account',
    categoryZh: '外壳与侧边栏',
    categoryEn: 'Shell & sidebar',
    labelZh: '侧边栏账号卡片',
    labelEn: 'Sidebar account card',
    selectors: ['[class^="sider-"] [class^="account-"]'],
  },
  {
    id: 'sidebar-search',
    categoryZh: '外壳与侧边栏',
    categoryEn: 'Shell & sidebar',
    labelZh: '侧边栏搜索框',
    labelEn: 'Sidebar search box',
    selectors: ['[class^="sider-"] [class^="searchBox-"]'],
  },
  {
    id: 'sidebar-source-switch',
    categoryZh: '外壳与侧边栏',
    categoryEn: 'Shell & sidebar',
    labelZh: '来源切换按钮',
    labelEn: 'Source switch',
    selectors: ['[class^="sider-"] [class^="sourceSwitchButton-"]'],
  },
  {
    id: 'section-header',
    categoryZh: '外壳与侧边栏',
    categoryEn: 'Shell & sidebar',
    labelZh: '分组标题',
    labelEn: 'Section header',
    selectors: ['[class^="sectionHeader-"]'],
  },
  {
    id: 'session-item',
    categoryZh: '外壳与侧边栏',
    categoryEn: 'Shell & sidebar',
    labelZh: '会话条目',
    labelEn: 'Session item',
    selectors: ['[class^="sider-"] [class^="item-"]', '[data-tour="sider"] [class^="item-"]'],
  },
  {
    id: 'pull-indicator',
    categoryZh: '外壳与侧边栏',
    categoryEn: 'Shell & sidebar',
    labelZh: '下拉提示',
    labelEn: 'Pull indicator',
    selectors: ['[class^="pullIndicator-"]'],
  },
  {
    id: 'session-header',
    categoryZh: '外壳与侧边栏',
    categoryEn: 'Shell & sidebar',
    labelZh: '顶部会话栏',
    labelEn: 'Session header',
    selectors: ['[class^="view-"] > [class^="header-"]', '[class^="wrap-"] > [class^="header-"]'],
  },
  {
    id: 'jump-panel',
    categoryZh: '外壳与侧边栏',
    categoryEn: 'Shell & sidebar',
    labelZh: '快速跳转面板',
    labelEn: 'Quick jump panel',
    selectors: ['[class^="jumpPanel-"]'],
  },
  {
    id: 'message-container',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: '消息区域容器',
    labelEn: 'Message area',
    selectors: ['[class^="container-"]', '[class^="scroll-"]'],
  },
  {
    id: 'message-bubble',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: '消息气泡',
    labelEn: 'Message bubble',
    selectors: ['[class^="bubble-"]'],
  },
  {
    id: 'message-footer',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: '消息底部操作栏',
    labelEn: 'Message footer',
    selectors: ['[class^="footer-"]', '[class^="actions-"]', '[class^="bottom-"]'],
  },
  {
    id: 'message-editor',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: '消息编辑框',
    labelEn: 'Message editor',
    selectors: ['[data-message-id] [class^="editor-"]'],
  },
  {
    id: 'reply-tool-chip',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: '思考 / 工具标签',
    labelEn: 'Tool / step chip',
    selectors: ['[data-message-id] [class^="chip-"]'],
  },
  {
    id: 'code-block',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: '代码块',
    labelEn: 'Code block',
    selectors: ['.md-code-block'],
  },
  {
    id: 'code-block-banner',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: '代码块标题条',
    labelEn: 'Code block banner',
    selectors: ['.md-code-block-banner'],
  },
  {
    id: 'markdown-table',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: 'Markdown 表格',
    labelEn: 'Markdown table',
    selectors: ['.markdown-table-wrapper'],
  },
  {
    id: 'markdown-table-head',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: '表格表头',
    labelEn: 'Table header cell',
    selectors: ['.ds-markdown th'],
  },
  {
    id: 'markdown-table-cell',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: '表格单元格',
    labelEn: 'Table cell',
    selectors: ['.ds-markdown td'],
  },
  {
    id: 'markdown-code-inline',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: '正文行内代码',
    labelEn: 'Markdown inline code',
    selectors: ['.ds-markdown code'],
  },
  {
    id: 'markdown-math',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: '数学公式块',
    labelEn: 'Math display block',
    selectors: ['.ds-markdown-math.katex-display'],
  },
  {
    id: 'markdown-mermaid',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: 'Mermaid 图表',
    labelEn: 'Mermaid diagram',
    selectors: ['.md-mermaid-diagram'],
  },
  {
    id: 'markdown-quote',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: '引用块',
    labelEn: 'Blockquote',
    selectors: ['.ds-markdown blockquote'],
  },
  {
    id: 'composer',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: '输入框外框',
    labelEn: 'Composer',
    selectors: ['[data-tour="composer"]'],
  },
  {
    id: 'composer-input',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: '输入区背景',
    labelEn: 'Input container',
    selectors: ['[class^="inputContainer-"]'],
  },
  {
    id: 'composer-toggle',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: '思考 / 搜索开关',
    labelEn: 'DeepThink / Search toggle',
    selectors: ['[data-tour="composer"] [class^="toggle-"]'],
  },
  {
    id: 'composer-send',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: '发送按钮',
    labelEn: 'Send button',
    selectors: ['[data-tour="composer"] [class^="sendButton-"]'],
  },
  {
    id: 'composer-attach',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: '附件按钮',
    labelEn: 'Attach button',
    selectors: ['[data-tour="composer"] [class^="attachAction-"]'],
  },
  {
    id: 'scroll-button',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: '回到底部按钮',
    labelEn: 'Scroll to bottom button',
    selectors: ['[class^="scrollButton-"]'],
  },
  {
    id: 'locate-button',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: '定位按钮',
    labelEn: 'Locate button',
    selectors: ['[class^="locateButton-"]'],
  },
  {
    id: 'check-mark',
    categoryZh: '消息与输入',
    categoryEn: 'Messages & composer',
    labelZh: '勾选控件',
    labelEn: 'Check control',
    selectors: ['[class^="check-"]', '[class*=" checkOn-"]'],
  },
  {
    id: 'modal-dialog',
    categoryZh: '设置与弹窗',
    categoryEn: 'Settings & dialogs',
    labelZh: '模态弹窗',
    labelEn: 'Modal dialog',
    selectors: ['[data-ds-modal-overlay] > [class^="content-"]'],
  },
  {
    id: 'settings-subpage',
    categoryZh: '设置与弹窗',
    categoryEn: 'Settings & dialogs',
    labelZh: '设置二级页',
    labelEn: 'Settings subpage',
    selectors: ['[class^="subPage-"]'],
  },
  {
    id: 'settings-segmented',
    categoryZh: '设置与弹窗',
    categoryEn: 'Settings & dialogs',
    labelZh: '分段选择容器',
    labelEn: 'Segmented control',
    selectors: ['[class^="segmented-"]'],
  },
  {
    id: 'settings-segment-indicator',
    categoryZh: '设置与弹窗',
    categoryEn: 'Settings & dialogs',
    labelZh: '分段选择选中态',
    labelEn: 'Segmented indicator',
    selectors: ['[class^="segmentIndicator-"]'],
  },
  {
    id: 'settings-segment-item',
    categoryZh: '设置与弹窗',
    categoryEn: 'Settings & dialogs',
    labelZh: '分段选择项',
    labelEn: 'Segment item',
    selectors: ['[class^="segment-"]'],
  },
  {
    id: 'settings-storage-section',
    categoryZh: '设置与弹窗',
    categoryEn: 'Settings & dialogs',
    labelZh: '存储占用卡片',
    labelEn: 'Storage usage card',
    selectors: ['[class^="storageSection-"]'],
  },
  {
    id: 'settings-storage-action',
    categoryZh: '设置与弹窗',
    categoryEn: 'Settings & dialogs',
    labelZh: '存储清理按钮',
    labelEn: 'Storage action button',
    selectors: ['[class^="storageAction-"]'],
  },
  {
    id: 'balance-fields',
    categoryZh: '设置与弹窗',
    categoryEn: 'Settings & dialogs',
    labelZh: '余额 / 用量信息卡',
    labelEn: 'Balance and usage info card',
    selectors: ['[data-ds-modal-overlay] [class^="balanceFields-"]'],
  },
  {
    id: 'usage-sheet',
    categoryZh: '设置与弹窗',
    categoryEn: 'Settings & dialogs',
    labelZh: '用量明细面板',
    labelEn: 'Usage details sheet',
    selectors: ['[data-ds-usage-sheet]'],
  },
  {
    id: 'usage-card',
    categoryZh: '设置与弹窗',
    categoryEn: 'Settings & dialogs',
    labelZh: '用量明细卡片',
    labelEn: 'Usage details card',
    selectors: ['[data-ds-usage-card]'],
  },
  {
    id: 'settings-nav-item',
    categoryZh: '设置与弹窗',
    categoryEn: 'Settings & dialogs',
    labelZh: '设置导航项',
    labelEn: 'Settings nav item',
    selectors: ['[class^="navItem-"]'],
  },
  {
    id: 'settings-nav-indicator',
    categoryZh: '设置与弹窗',
    categoryEn: 'Settings & dialogs',
    labelZh: '设置导航选中态',
    labelEn: 'Settings nav indicator',
    selectors: ['[class*="navIndicator-"]'],
  },
  {
    id: 'settings-cell-icon',
    categoryZh: '设置与弹窗',
    categoryEn: 'Settings & dialogs',
    labelZh: '设置项图标',
    labelEn: 'Settings icon',
    selectors: ['[class^="cellIcon-"]'],
  },
  {
    id: 'trigger',
    categoryZh: '设置与弹窗',
    categoryEn: 'Settings & dialogs',
    labelZh: '下拉选择触发器',
    labelEn: 'Select trigger',
    selectors: ['[class^="trigger-"]'],
  },
  {
    id: 'interface-account',
    categoryZh: '设置与弹窗',
    categoryEn: 'Settings & dialogs',
    labelZh: '接口账号卡片',
    labelEn: 'Interface account card',
    selectors: ['[class^="interfaceAccount-"]'],
  },
  {
    id: 'interface-balance',
    categoryZh: '设置与弹窗',
    categoryEn: 'Settings & dialogs',
    labelZh: '接口余额卡片',
    labelEn: 'Interface balance card',
    selectors: ['[class^="interfaceBalance-"]'],
  },
  {
    id: 'interface-chip',
    categoryZh: '设置与弹窗',
    categoryEn: 'Settings & dialogs',
    labelZh: '接口模型标签',
    labelEn: 'Interface model chip',
    selectors: ['[class*="interfaceModelChip-"]'],
  },
  {
    id: 'interface-add',
    categoryZh: '设置与弹窗',
    categoryEn: 'Settings & dialogs',
    labelZh: '接口添加入口',
    labelEn: 'Interface add tile',
    selectors: ['[class^="interfaceAdd-"]'],
  },
  {
    id: 'modal-input',
    categoryZh: '设置与弹窗',
    categoryEn: 'Settings & dialogs',
    labelZh: '弹窗输入框',
    labelEn: 'Dialog input',
    selectors: [
      '[data-ds-modal-overlay] input',
      '[data-ds-modal-overlay] textarea',
      '[class^="subPage-"] input',
      '[class^="profileInput-"]',
    ],
  },
  {
    id: 'sheet',
    categoryZh: '设置与弹窗',
    categoryEn: 'Settings & dialogs',
    labelZh: '底部面板',
    labelEn: 'Bottom sheet',
    selectors: ['[class^="sheet-"]'],
  },
  {
    id: 'search-panel',
    categoryZh: '按钮与菜单',
    categoryEn: 'Buttons & menus',
    labelZh: '搜索面板',
    labelEn: 'Search panel',
    selectors: ['[data-ds-search-panel]'],
  },
  {
    id: 'search-panel-item',
    categoryZh: '按钮与菜单',
    categoryEn: 'Buttons & menus',
    labelZh: '搜索结果项',
    labelEn: 'Search result item',
    selectors: ['[data-ds-search-panel] [class^="item-"]'],
  },
  {
    id: 'search-panel-header',
    categoryZh: '按钮与菜单',
    categoryEn: 'Buttons & menus',
    labelZh: '搜索面板头部',
    labelEn: 'Search panel header',
    selectors: ['[data-ds-search-panel] [class^="header-"]'],
  },
  {
    id: 'hover-card',
    categoryZh: '按钮与菜单',
    categoryEn: 'Buttons & menus',
    labelZh: '悬浮信息卡片',
    labelEn: 'Hover info card',
    selectors: ['[data-ds-hover-card]'],
  },
  {
    id: 'source-summary',
    categoryZh: '按钮与菜单',
    categoryEn: 'Buttons & menus',
    labelZh: '网页来源胶囊',
    labelEn: 'Source summary pill',
    selectors: ['[data-ds-source-summary]'],
  },
  {
    id: 'source-menu',
    categoryZh: '按钮与菜单',
    categoryEn: 'Buttons & menus',
    labelZh: '弹出菜单',
    labelEn: 'Menu panel',
    selectors: ['[class^="sourceMenu-"]', '[data-ds-menu]'],
  },
  {
    id: 'primary-button',
    categoryZh: '按钮与菜单',
    categoryEn: 'Buttons & menus',
    labelZh: '主按钮',
    labelEn: 'Primary button',
    selectors: ['[data-ds-button][class*=" primary-"]'],
  },
  {
    id: 'outlined-button',
    categoryZh: '按钮与菜单',
    categoryEn: 'Buttons & menus',
    labelZh: '描边按钮',
    labelEn: 'Outlined button',
    selectors: ['[data-ds-button][class*=" outlined-"]'],
  },
  {
    id: 'icon-button',
    categoryZh: '按钮与菜单',
    categoryEn: 'Buttons & menus',
    labelZh: '图标按钮',
    labelEn: 'Icon button',
    selectors: ['[data-ds-icon-button]'],
  },
  {
    id: 'option-item',
    categoryZh: '按钮与菜单',
    categoryEn: 'Buttons & menus',
    labelZh: '选项条目',
    labelEn: 'Option item',
    selectors: ['[class^="option-"]'],
  },
  {
    id: 'source-row',
    categoryZh: '按钮与菜单',
    categoryEn: 'Buttons & menus',
    labelZh: '来源条目',
    labelEn: 'Source row',
    selectors: ['[class^="sourceRow-"]'],
  },
  {
    id: 'jump-item',
    categoryZh: '按钮与菜单',
    categoryEn: 'Buttons & menus',
    labelZh: '跳转条目',
    labelEn: 'Jump item',
    selectors: ['[class^="jumpItem-"]'],
  },
  {
    id: 'onboarding-card',
    categoryZh: '引导与提示',
    categoryEn: 'Onboarding',
    labelZh: '引导卡片',
    labelEn: 'Onboarding card',
    selectors: [
      '[data-ds-onboarding] [class^="card-"]',
      '[data-ds-disclaimer] [class^="disclaimerCard-"]',
      '[data-ds-tour] [class^="card-"]',
    ],
  },
  {
    id: 'onboarding-row',
    categoryZh: '引导与提示',
    categoryEn: 'Onboarding',
    labelZh: '引导内卡片行',
    labelEn: 'Onboarding row',
    selectors: [
      '[data-ds-onboarding] [class^="sectionCard-"]',
      '[data-ds-onboarding] [class^="permRow-"]',
      '[data-ds-onboarding] [class^="relayRow-"]',
      '[data-ds-onboarding] [class^="signedIn-"]',
    ],
  },
  {
    id: 'onboarding-input',
    categoryZh: '引导与提示',
    categoryEn: 'Onboarding',
    labelZh: '引导输入框',
    labelEn: 'Onboarding input',
    selectors: ['[data-ds-onboarding] [class^="apiKeyInput-"]'],
  },
  {
    id: 'onboarding-button',
    categoryZh: '引导与提示',
    categoryEn: 'Onboarding',
    labelZh: '引导按钮 / 链接',
    labelEn: 'Onboarding button / link',
    selectors: [
      '[data-ds-onboarding] [class^="skip-"]',
      '[data-ds-onboarding] [class^="backButton-"]',
      '[data-ds-disclaimer] [class^="skip-"]',
      '[data-ds-tour] [class^="skip-"]',
      '[data-ds-onboarding] [class^="link-"]',
      '[data-ds-disclaimer] [class^="link-"]',
    ],
  },
]

const queryPartElements = (def: AppGlassPartDef): Set<HTMLElement> => {
  const result = new Set<HTMLElement>()
  if (typeof document === 'undefined') return result
  for (const selector of def.selectors) {
    try {
      document.querySelectorAll(selector).forEach((node) => {
        if (node instanceof HTMLElement) result.add(node)
      })
    } catch {
      // 忽略不支持的复杂选择器
    }
  }
  return result
}

export const countAppPartElements = (part: AppGlassPartDef): number =>
  queryPartElements(part).size

export const findAppGlassPartForElement = (element: Element): AppGlassPartDef | null => {
  let current: Element | null = element
  while (current && current !== document.documentElement) {
    for (const part of APP_GLASS_PARTS) {
      for (const selector of part.selectors) {
        try {
          if (current.matches(selector)) return part
        } catch {
          // 忽略不支持的选择器
        }
      }
    }
    current = current.parentElement
  }
  return null
}

const buildInlineStyles = (params: AppPartParams): Map<string, string> => {
  const styles = new Map<string, string>()
  const filters: string[] = []
  const brightness = params.brightness ?? 100
  const contrast = params.contrast ?? 100
  const saturation = params.saturation ?? 100
  const hue = params.hue ?? 0
  const blur = params.blur ?? 0
  const glow = params.glow ?? 0
  if (brightness !== 100) filters.push(`brightness(${brightness}%)`)
  if (contrast !== 100) filters.push(`contrast(${contrast}%)`)
  if (saturation !== 100) filters.push(`saturate(${saturation}%)`)
  if (hue !== 0) filters.push(`hue-rotate(${hue}deg)`)
  if (blur !== 0) filters.push(`blur(${blur}px)`)
  if (glow > 0) {
    const blurPx = (glow * 0.16).toFixed(1)
    const alpha = (glow / 100 * 0.38).toFixed(2)
    filters.push(`drop-shadow(0 0 ${blurPx}px rgba(255,255,255,${alpha}))`)
  }
  if (filters.length > 0) styles.set('filter', filters.join(' '))
  const opacity = params.opacity ?? 100
  if (opacity !== 100) styles.set('opacity', String(opacity / 100))
  const backdropBlur = params.backdropBlur ?? 0
  if (backdropBlur > 0) {
    const value = `blur(${backdropBlur}px) saturate(180%)`
    styles.set('backdrop-filter', value)
    styles.set('-webkit-backdrop-filter', value)
  }
  const radius = params.radius ?? 0
  if (radius > 0) styles.set('border-radius', `${radius}px`)
  const borderWidth = params.borderWidth ?? 0
  if (borderWidth > 0) styles.set('border-width', `${borderWidth}px`)
  return styles
}

type SavedProp = { value: string; priority: string }
type SavedMap = Map<string, SavedProp>
type TouchedMap = Map<string, Map<HTMLElement, SavedMap>>

export const createAppGlassPartsApplier = (
  getOverrides: () => Record<string, AppPartParams>,
  getHighlight?: () => string | null
) => {
  const touched: TouchedMap = new Map()
  const highlighted = new Set<HTMLElement>()
  let frame = 0
  let observer: MutationObserver | null = null
  const STYLE_ID = 'ds-lg-debug-highlight-style'
  const ensureStyle = () => {
    if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return
    const style = document.createElement('style')
    style.id = STYLE_ID
    style.textContent =
      '.ds-lg-debug-highlight{outline:2px solid #4d8dff !important;outline-offset:2px !important;box-shadow:0 0 0 4px rgba(77,141,255,.22) !important;}'
    document.head.appendChild(style)
  }

  const restoreProp = (node: HTMLElement, prop: string, saved: SavedProp) => {
    if (saved.value) {
      node.style.setProperty(prop, saved.value, saved.priority)
    } else {
      node.style.removeProperty(prop)
    }
  }

  const restoreNode = (node: HTMLElement, saved: SavedMap) => {
    for (const [prop, original] of saved) {
      restoreProp(node, prop, original)
    }
  }

  const applyNow = () => {
    frame = 0
    const overrides = getOverrides()
    const active = Object.keys(overrides).filter(
      (partId) => overrides[partId] && Object.keys(overrides[partId]!).length > 0
    )
    const activeSet = new Set(active)
    for (const [partId, nodes] of [...touched]) {
      if (activeSet.has(partId)) continue
      for (const [node, saved] of nodes) restoreNode(node, saved)
      touched.delete(partId)
    }

    const highlightId = getHighlight?.() ?? null
    const desiredHighlight = new Set<HTMLElement>()
    if (highlightId) {
      const highlightDef = APP_GLASS_PARTS.find((item) => item.id === highlightId)
      if (highlightDef) {
        ensureStyle()
        for (const node of queryPartElements(highlightDef)) desiredHighlight.add(node)
      }
    }
    for (const node of [...highlighted]) {
      if (!desiredHighlight.has(node)) {
        node.classList.remove('ds-lg-debug-highlight')
        highlighted.delete(node)
      }
    }
    for (const node of desiredHighlight) {
      if (!highlighted.has(node)) {
        node.classList.add('ds-lg-debug-highlight')
        highlighted.add(node)
      }
    }

    if (active.length === 0 && !highlightId) {
      if (observer) {
        observer.disconnect()
        observer = null
      }
      return
    }
    if (!observer && typeof document !== 'undefined' && document.body) {
      observer = new MutationObserver(() => schedule())
      observer.observe(document.body, { childList: true, subtree: true })
    }
    for (const partId of active) {
      const def = APP_GLASS_PARTS.find((item) => item.id === partId)
      if (!def) continue
      const desired = buildInlineStyles(overrides[partId] ?? {})
      let nodes = touched.get(partId)
      if (!nodes) {
        nodes = new Map()
        touched.set(partId, nodes)
      }
      const current = queryPartElements(def)
      for (const [node, saved] of [...nodes]) {
        if (!current.has(node)) {
          restoreNode(node, saved)
          nodes.delete(node)
        }
      }
      for (const node of current) {
        let saved = nodes.get(node)
        if (!saved) {
          saved = new Map()
          nodes.set(node, saved)
        }
        for (const [prop, value] of desired) {
          if (!saved.has(prop)) {
            saved.set(prop, {
              value: node.style.getPropertyValue(prop),
              priority: node.style.getPropertyPriority(prop),
            })
          }
          node.style.setProperty(prop, value, 'important')
        }
        for (const [prop, original] of [...saved]) {
          if (!desired.has(prop)) {
            restoreProp(node, prop, original)
            saved.delete(prop)
          }
        }
      }
    }
  }

  const schedule = () => {
    if (frame) return
    frame = requestAnimationFrame(applyNow)
  }

  const dispose = () => {
    if (frame) cancelAnimationFrame(frame)
    if (observer) observer.disconnect()
    observer = null
    for (const nodes of touched.values()) {
      for (const [node, saved] of nodes) restoreNode(node, saved)
    }
    touched.clear()
    for (const node of highlighted) node.classList.remove('ds-lg-debug-highlight')
    highlighted.clear()
    if (typeof document !== 'undefined') {
      document.getElementById('ds-lg-debug-highlight-style')?.remove()
    }
  }

  return { applyNow, schedule, dispose }
}

