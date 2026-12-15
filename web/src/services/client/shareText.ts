type Bridge = {
  shareText?: (text: string, title: string, target: string) => boolean
}

const bridge = (): Bridge | undefined =>
  (window as unknown as { AndroidApp?: Bridge }).AndroidApp

/** 微信优先 / 系统分享；网页环境退回 navigator.share 或复制 */
export const shareText = async (
  text: string,
  title: string,
  target: '' | 'wechat'
): Promise<'shared' | 'copied' | 'failed'> => {
  if (bridge()?.shareText?.(text, title, target)) {
    return 'shared'
  }
  const nav = navigator as Navigator & { share?: (data: ShareData) => Promise<void> }
  if (nav.share) {
    try {
      await nav.share({ title, text })
      return 'shared'
    } catch {
      // 用户取消或环境不支持
    }
  }
  try {
    await navigator.clipboard.writeText(text)
    return 'copied'
  } catch {
    return 'failed'
  }
}
