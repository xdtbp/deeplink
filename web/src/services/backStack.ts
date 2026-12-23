/**
 * 返回栈：浮层（图片预览、圈画编辑器、附件面板等）挂载时压入一个关闭动作，
 * 原生返回键 / 侧滑返回时按后进先出逐层关闭，全部关闭后才退出应用。
 *
 * 与弹窗状态分开管理的好处是：新增浮层只需 push 一次，不用改 App 的返回分支。
 */

type BackHandler = () => void

const stack: { id: symbol; run: BackHandler }[] = []
/** 锚定浮层（下拉菜单、气泡等）优先于所在弹窗/设置/侧边栏消费返回键 */
const popoverStack: { id: symbol; run: BackHandler }[] = []

const makePush = (target: { id: symbol; run: BackHandler }[]) => (run: BackHandler) => {
  const entry = { id: Symbol('back'), run }
  target.push(entry)
  return () => {
    const index = target.findIndex((item) => item.id === entry.id)
    if (index >= 0) {
      target.splice(index, 1)
    }
  }
}

/** 压入一个返回处理，返回注销函数（在 effect 清理里调用） */
export const pushBackHandler = makePush(stack)

/** 压入一个锚定浮层的返回处理，返回注销函数 */
export const pushPopoverBackHandler = makePush(popoverStack)

const runTop = (target: { id: symbol; run: BackHandler }[]): boolean => {
  const top = target.at(-1)
  if (!top) {
    return false
  }
  top.run()
  // 不在这里强行出栈：关闭动画期间处理函数仍需消费返回键，
  // 等组件卸载/状态更新后的 effect 清理再注销，避免动画中途再按返回直接退出应用。
  return true
}

/** 执行锚定浮层栈顶的返回处理 */
export const runPopoverBackHandler = (): boolean => runTop(popoverStack)

/** 执行普通浮层栈顶的返回处理；没有任何浮层时返回 false，交给原生退出 */
export const runBackHandler = (): boolean => runTop(stack)
