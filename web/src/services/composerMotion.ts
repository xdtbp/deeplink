export type ComposerMotionRect = {
  left: number
  top: number
  width: number
  height: number
}

let pendingFrom: ComposerMotionRect | null = null

export const setComposerMotionFrom = (rect: DOMRect | ComposerMotionRect) => {
  pendingFrom = {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
  }
}

export const takeComposerMotionFrom = (): ComposerMotionRect | null => {
  const value = pendingFrom
  pendingFrom = null
  return value
}
