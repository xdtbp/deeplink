/**
 * 消息列表的跳转控制入口。MessageList 挂载时注册实现，卸载时清空。
 * 顶栏（MobileHeader）与消息列表是兄弟节点，用模块级单例传递，
 * 避免为此把滚动状态提升到会话页。
 */
let jumpToMessageImpl: ((messageId: string) => void) | null = null
/** 列表还没挂载时的跳转请求，挂载后补执行，避免偶发点了没反应 */
let pendingJump: string | null = null

export const registerJumpToMessage = (impl: ((messageId: string) => void) | null) => {
  jumpToMessageImpl = impl
  if (impl && pendingJump) {
    const id = pendingJump
    pendingJump = null
    window.setTimeout(() => jumpToMessageImpl?.(id), 0)
  }
}

/** 平滑滚到指定消息并居中；列表未挂载时先记下，挂载后补跳 */
export const scrollToMessage = (messageId: string) => {
  if (jumpToMessageImpl) {
    jumpToMessageImpl(messageId)
  } else {
    pendingJump = messageId
  }
}
