import { useTheme } from '../app/theme.js'
import lightWallpaper from '../assets/liquid-wallpaper-light-blur.webp'
import darkWallpaper from '../assets/liquid-wallpaper-dark-blur.webp'
import './liquid-glass.css'

/**
 * 液态玻璃界面背景层（性能优化版）：
 * 使用 liquid-glass-webgl 项目的壁纸与明暗配色，改为静态图层渲染，
 * 避免 WebGL 多 pass 模糊与大面积 backdrop-filter 在移动端造成的掉帧。
 */
export const LiquidGlassBackdrop = () => {
  const theme = useTheme()
  const wallpaper = theme === 'dark' ? darkWallpaper : lightWallpaper
  return (
    <div className="liquidGlassBackdrop" aria-hidden>
      <div
        className="liquidGlassWallpaper"
        style={{ backgroundImage: `url(${wallpaper})` }}
      />
      <div className="liquidGlassAura" />
    </div>
  )
}
