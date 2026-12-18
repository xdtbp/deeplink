import { useEffect } from 'react'
import { useGlassLab } from '../../services/liquidGlassLab.js'
import { useSettings } from '../../services/settings.js'
import { createAppGlassPartsApplier } from '../../services/appGlassParts.js'

/** 把调试悬浮窗里对当前应用元素的液态玻璃参数实时写回 DOM */
export const AppGlassPartsSync = () => {
  useEffect(() => {
    const applier = createAppGlassPartsApplier(
      () => (useSettings.getState().liquidGlass ? useGlassLab.getState().appOverrides : {}),
      () => useGlassLab.getState().highlightAppPart
    )
    applier.applyNow()
    const unsubscribe = useGlassLab.subscribe((state, prev) => {
      if (
        state.appOverrides !== prev.appOverrides ||
        state.highlightAppPart !== prev.highlightAppPart
      ) {
        applier.schedule()
      }
    })
    const unsubscribeSettings = useSettings.subscribe((state, prev) => {
      if (state.liquidGlass !== prev.liquidGlass) {
        applier.schedule()
      }
    })
    return () => {
      unsubscribe()
      unsubscribeSettings()
      applier.dispose()
    }
  }, [])
  return null
}
