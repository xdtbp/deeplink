import { formatDate } from '../../utils/format.js'

/** 迁移 / 详情浮层共用的小工具：本地时间与人类可读体积 */

const pad = (value: number, length = 2): string => String(value).padStart(length, '0')

const toDate = (value: number | null | undefined): Date | null => {
  if (value === null || value === undefined || value <= 0) {
    return null
  }
  // 服务端时间戳是毫秒，实测可能带小数，取整后再格式化
  const date = new Date(Math.round(value))
  return Number.isNaN(date.getTime()) ? null : date
}

/** 本地时间「YYYY-MM-DD HH:mm」；无效值为空串 */
export const formatDateTime = (value: number | null | undefined): string => {
  const date = toDate(value)
  if (!date) {
    return ''
  }
  const day = formatDate(date)
  return day ? `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}` : ''
}

/** 本地时间「HH:mm:ss」，给任务事件用；无效值为空串 */
export const formatTime = (value: number | null | undefined): string => {
  const date = toDate(value)
  if (!date) {
    return ''
  }
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** 字节数转人类可读体积；0 / 未知返回空串，避免界面出现「0 B」 */
export const formatBytes = (bytes: number | null | undefined): string => {  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) {
    return ''
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

/** 余额金额：CNY 用 ¥，其它币种保留原币种后缀 */
export const formatAccountAmount = (account: {
  currency: string
  balance: number
}): string =>
  account.currency === 'CNY'
    ? `¥${account.balance.toFixed(2)}`
    : `${account.balance} ${account.currency}`