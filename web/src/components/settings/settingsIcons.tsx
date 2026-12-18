/** 设置项的线性图标：16×16，描边跟随 currentColor，与现有图标风格一致 */

const base = {
  width: 16,
  height: 16,
  viewBox: '0 0 16 16',
  fill: 'none',
  xmlns: 'http://www.w3.org/2000/svg',
  'aria-hidden': true,
} as const

const stroke = {
  stroke: 'currentColor',
  strokeWidth: 1.3,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const

/** 模型：芯片 */
export const IconSettingModel = () => (
  <svg {...base}>
    <rect x="4.2" y="4.2" width="7.6" height="7.6" rx="1.6" {...stroke} />
    <path d="M6.2 1.4v2.8M9.8 1.4v2.8M6.2 11.8v2.8M9.8 11.8v2.8M1.4 6.2h2.8M1.4 9.8h2.8M11.8 6.2h2.8M11.8 9.8h2.8" {...stroke} />
  </svg>
)

/** 深色设置：月亮 */
export const IconSettingMoon = () => (
  <svg {...base}>
    <path d="M13.4 9.4A5.8 5.8 0 0 1 6.6 2.6a6 6 0 1 0 6.8 6.8Z" {...stroke} />
  </svg>
)

/** 字体大小：Aa */
export const IconSettingFont = () => (
  <svg {...base}>
    <path d="M1.6 12.4 4.7 3.6l3.1 8.8M2.7 9.4h4" {...stroke} />
    <path d="M12.9 12.4V7.9" {...stroke} />
    <path d="M12.9 9.2c1.4-.9 2.5.1 2.5 1.4 0 1.4-1.1 2.4-2.5 1.5" {...stroke} />
  </svg>
)

/** 推理强度：闪电 */
export const IconSettingBolt = () => (
  <svg {...base}>
    <path d="M9.2 1.4 4.1 8.9h3.4L6.8 14.6l5.1-7.5H8.5Z" {...stroke} />
  </svg>
)

/** 最大输出长度：双向箭头 */
export const IconSettingLength = () => (
  <svg {...base}>
    <path d="M2 8h12M2 8l2.6-2.6M2 8l2.6 2.6M14 8l-2.6-2.6M14 8l-2.6 2.6" {...stroke} />
  </svg>
)

/** 思考过程：对话气泡 */
export const IconSettingThinking = () => (
  <svg {...base}>
    <path
      d="M8 2C4.7 2 2 4.2 2 6.9c0 1.6.9 2.9 2.2 3.8v2.6l2.3-1.2c.5.1 1 .2 1.5.2 3.3 0 6-2.1 6-4.9S11.3 2 8 2Z"
      {...stroke}
    />
  </svg>
)

/** 语言：地球 */
export const IconSettingGlobe = () => (
  <svg {...base}>
    <circle cx="8" cy="8" r="6.2" {...stroke} />
    <path d="M1.8 8h12.4M8 1.8c1.6 1.7 2.5 3.9 2.5 6.2S9.6 12.5 8 14.2c-1.6-1.7-2.5-3.9-2.5-6.2S6.4 3.5 8 1.8Z" {...stroke} />
  </svg>
)

/** 朗读音色：喇叭 */
export const IconSettingSpeaker = () => (
  <svg {...base}>
    <path d="M2.6 6.2h2.6L8.8 3.4v9.2L5.2 9.8H2.6Z" {...stroke} />
    <path d="M11.3 5.5a3.6 3.6 0 0 1 0 5.1" {...stroke} />
  </svg>
)

/** 位置信息：定位针 */
export const IconSettingLocation = () => (
  <svg {...base}>
    <path d="M8 14.2s4.6-4.4 4.6-7.7a4.6 4.6 0 0 0-9.2 0C3.4 9.8 8 14.2 8 14.2Z" {...stroke} />
    <circle cx="8" cy="6.4" r="1.6" {...stroke} />
  </svg>
)

/** 关于软件：信息 */
export const IconSettingInfo = () => (
  <svg {...base}>
    <circle cx="8" cy="8" r="6.2" {...stroke} />
    <path d="M8 7.4v3.8" {...stroke} />
    <circle cx="8" cy="4.9" r="0.75" fill="currentColor" />
  </svg>
)

/** 充值：钱包 */
export const IconSettingWallet = () => (
  <svg {...base}>
    <path d="M2.2 5.4h11.6v7a1 1 0 0 1-1 1H3.2a1 1 0 0 1-1-1Z" {...stroke} />
    <path d="M2.2 5.4 10.6 2.6a.8.8 0 0 1 1 .5l.4 2.3" {...stroke} />
    <path d="M10.4 9.4h3.4" {...stroke} />
    <circle cx="6" cy="9.4" r="0.7" fill="currentColor" />
  </svg>
)

/** WebView 调试：代码括号 */
export const IconSettingDebug = () => (
  <svg {...base}>
    <path d="M5.6 4.4 2.2 8l3.4 3.6M10.4 4.4 13.8 8l-3.4 3.6" {...stroke} />
  </svg>
)

/** 模型配置：两条带旋钮的滑杆 */
export const IconSettingSliders = () => (
  <svg {...base}>
    <path d="M2.2 5.2h3.2M9.6 5.2h4.2M2.2 10.8h6.2M12.6 10.8h1.2" {...stroke} />
    <circle cx="7.5" cy="5.2" r="1.6" {...stroke} />
    <circle cx="11.3" cy="10.8" r="1.6" {...stroke} />
  </svg>
)

/** 界面设置：明暗对比的圆 */
export const IconSettingPalette = () => (
  <svg {...base}>
    <circle cx="8" cy="8" r="5.4" {...stroke} />
    <path d="M8 2.6a5.4 5.4 0 0 1 0 10.8Z" fill="currentColor" />
  </svg>
)

/** 用户信息：人像 */
export const IconSettingPerson = () => (
  <svg {...base}>
    <circle cx="8" cy="5.2" r="2.7" {...stroke} />
    <path d="M2.9 13.6a5.3 5.3 0 0 1 10.2 0" {...stroke} />
  </svg>
)

/** 显示来源：身份卡 */
export const IconSettingIdentityCard = () => (
  <svg {...base}>
    <rect x="1.6" y="3.2" width="12.8" height="9.6" rx="1.8" {...stroke} />
    <circle cx="5.7" cy="7.2" r="1.4" {...stroke} />
    <path d="M3.7 11c.4-1.1 1.2-1.7 2-1.7s1.6.6 2 1.7" {...stroke} />
    <path d="M10 6.6h2.6M10 9.4h2.6" {...stroke} />
  </svg>
)

/** 接口设置：从一个点分出两条路 */
export const IconSettingPlug = () => (
  <svg {...base}>
    <path d="M8 13.6V8.2" {...stroke} />
    <path d="M8 8.2 4.2 4.4M8 8.2l3.8-3.8" {...stroke} />
    <circle cx="3.4" cy="3.6" r="1.5" {...stroke} />
    <circle cx="12.6" cy="3.6" r="1.5" {...stroke} />
  </svg>
)

/** 中继服务器：机柜 */
export const IconSettingServer = () => (
  <svg {...base}>
    <rect x="2" y="2.2" width="12" height="4.8" rx="1.4" {...stroke} />
    <rect x="2" y="9" width="12" height="4.8" rx="1.4" {...stroke} />
    <circle cx="4.8" cy="4.6" r="0.75" fill="currentColor" />
    <circle cx="4.8" cy="11.4" r="0.75" fill="currentColor" />
    <path d="M7.4 4.6h3.6M7.4 11.4h3.6" {...stroke} />
  </svg>
)

/** 压缩图片：相框里向下压 */
export const IconSettingCompress = () => (
  <svg {...base}>
    <rect x="1.9" y="1.9" width="12.2" height="12.2" rx="2.2" {...stroke} />
    <path d="M8 4.6v4.4" {...stroke} />
    <path d="m6.1 7.1 1.9 1.9 1.9-1.9" {...stroke} />
  </svg>
)

/** 聊天图片压缩：两张叠起来的图片 */
export const IconSettingImages = () => (
  <svg {...base}>
    <rect x="1.8" y="4.4" width="8.4" height="9.4" rx="1.6" {...stroke} />
    <path d="M4.6 1.9h7.9a1.7 1.7 0 0 1 1.7 1.7v7.9" {...stroke} />
  </svg>
)

/** 始终同步：循环箭头 */
export const IconSettingSync = () => (
  <svg {...base}>
    <path d="M13.3 8a5.3 5.3 0 1 1-1.6-3.8" {...stroke} />
    <path d="M13.5 2.6v3.6H9.9" {...stroke} />
  </svg>
)

/** 界面元素显示：网格 */
export const IconSettingElements = () => (
  <svg {...base}>
    <rect x="2.2" y="2.2" width="4.4" height="4.4" rx="1" {...stroke} />
    <rect x="9.4" y="2.2" width="4.4" height="4.4" rx="1" {...stroke} />
    <rect x="2.2" y="9.4" width="4.4" height="4.4" rx="1" {...stroke} />
    <rect x="9.4" y="9.4" width="4.4" height="4.4" rx="1" {...stroke} />
  </svg>
)

/** 页边距：左右边界与双向箭头 */
export const IconSettingMargin = () => (
  <svg {...base}>
    <path d="M2.4 3.6v8.8M13.6 3.6v8.8" {...stroke} />
    <path d="M5.2 8h5.6M5.2 8l1.8-1.8M5.2 8l1.8 1.8M10.8 8 9 6.2M10.8 8 9 9.8" {...stroke} />
  </svg>
)

/** 存储空间：数据库圆柱 */
export const IconSettingStorage = () => (
  <svg {...base}>
    <ellipse cx="8" cy="4.2" rx="4.9" ry="1.9" {...stroke} />
    <path d="M3.1 4.2v3.6c0 1 2.2 1.9 4.9 1.9s4.9-.9 4.9-1.9V4.2" {...stroke} />
    <path d="M3.1 7.8v3.6c0 1 2.2 1.9 4.9 1.9s4.9-.9 4.9-1.9V7.8" {...stroke} />
  </svg>
)

/** 账号管理：两个人像 */
export const IconSettingAccounts = () => (
  <svg {...base}>
    <circle cx="6.2" cy="5.4" r="2.2" {...stroke} />
    <path d="M2.1 13.1c.3-2.1 1.9-3.3 4.1-3.3s3.8 1.2 4.1 3.3" {...stroke} />
    <circle cx="11.4" cy="6.2" r="1.7" {...stroke} />
    <path d="M10.9 9.7c1.7.1 2.8 1.1 3 2.8" {...stroke} />
  </svg>
)

/** 接口设置：分叉路由 */
export const IconSettingRoute = () => (
  <svg {...base}>
    <circle cx="3.4" cy="8" r="1.4" {...stroke} />
    <circle cx="12.6" cy="4" r="1.4" {...stroke} />
    <circle cx="12.6" cy="12" r="1.4" {...stroke} />
    <path d="M4.8 8h2.4c1.6 0 2.2-1 2.8-2.2C10.7 4.4 11 4 12.6 4M4.8 8h2.4c1.6 0 2.2 1 2.8 2.2.7 1.4 1 1.8 2.6 1.8" {...stroke} />
  </svg>
)

/** 使用引导：指南针 */
export const IconSettingGuide = () => (
  <svg {...base}>
    <circle cx="8" cy="8" r="6.1" {...stroke} />
    <path d="m10.4 5.6-1.5 3.3-3.3 1.5 1.5-3.3Z" {...stroke} />
    <circle cx="8" cy="8" r="0.7" fill="currentColor" />
  </svg>
)

/** 操作指引：带播放符号的圆 */
export const IconSettingTour = () => (
  <svg {...base}>
    <circle cx="8" cy="8" r="6.1" {...stroke} />
    <path d="M6.7 5.7 10.4 8l-3.7 2.3Z" {...stroke} />
  </svg>
)

/** 桌面端模式：显示器 */
export const IconSettingDesktop = () => (
  <svg {...base}>
    <rect x="2" y="2.8" width="12" height="8.2" rx="1.4" {...stroke} />
    <path d="M5.4 13.4h5.2M8 11v2.4" {...stroke} />
  </svg>
)

/** 按键设置：键盘 */
export const IconSettingKeyboard = () => (
  <svg {...base}>
    <rect x="1.6" y="3.4" width="12.8" height="9.2" rx="1.6" {...stroke} />
    <path d="M4.3 6.3h.1M6.8 6.3h.1M9.3 6.3h.1M11.8 6.3h.1M4.3 8.4h.1M6.8 8.4h.1M9.3 8.4h.1M11.8 8.4h.1M5 10.4h6" {...stroke} />
  </svg>
)
