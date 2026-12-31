/**
 * KaTeX 样式里每个字体同时给了 woff2 / woff / ttf 三种回退。
 * Android WebView 从 Chrome 36 起就完整支持 woff2（项目最低目标是 Chrome 49），
 * 只保留 woff2 可以省掉约 1MB 的重复字体文件。
 *
 * 同时给 KaTeX 内所有 em 字号套上补偿变量：Android WebView 的 setTextZoom
 * 会对每个显式 font-size 声明再乘一次缩放因子，KaTeX 嵌套的 0.7em 分子/分母
 * 会被过度放大而上下重叠；运行时探测真实比例后通过变量反向抵消。
 */
module.exports = function katexWoff2Loader(source) {
  let out = source.replace(
    /,?\s*url\([^)]+\.(?:woff|ttf)\)\s*format\("(?:woff|truetype)"\)/g,
    ''
  )
  out = out.replace(
    /font-size:([0-9.]+em)(?=[;}])/g,
    'font-size:calc($1 * var(--ds-katex-nested-inv, 1))'
  )
  out +=
    '\n.katex{font-size:calc(1.21em * var(--ds-katex-root-inv, 1))!important}'
  return out
}
