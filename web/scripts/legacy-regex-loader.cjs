/**
 * 老 WebView（Chrome 58/60）能解析 ES5/ES2015 语法，但正则字面量里的
 * lookbehind / 命名捕获组属于运行期语法：SWC 不会降级，解析阶段直接 SyntaxError。
 * 这里只针对两个会进主包/异步 chunk 的第三方文件做等价替换：
 * - mdast-util-gfm-autolink-literal：把负向后行断言改成回调里的边界判断
 * - marked：把 (?<a>)/(?<b>) 命名组换成普通捕获组，并同步改反向引用
 */
module.exports = function legacyRegexLoader(source) {
  const file = String(this.resourcePath || '').replace(/\\/g, '/')
  if (file.includes('mdast-util-gfm-autolink-literal')) {
    source = source.replace('(?<![\\da-z])(https?:\\/\\/|www(?=\\.))', '(https?:\\/\\/|www(?=\\.))')
    source = source.replace('(?<![\\w+\\-.@])xmpp:', 'xmpp:')
    source = source.replace('(?<![\\w+\\-.@])mailto:', 'mailto:')
    source = source.replace('(?<![\\w+\\-.]|(?:^|[^\\d@A-Za-z])(?:mailto|xmpp):)', '')
    source = source.replace(
      'function findEmail(_, atext, label) {',
      'function findEmail(_, atext, label, match) {\n  if (!legacyEmailStart(match)) return false'
    )
    source = source.replace(
      'function findMailto(_, atext, label) {',
      'function findMailto(_, atext, label, match) {\n  if (!legacyAddressStart(match)) return false'
    )
    source = source.replace(
      'function findXmpp(matchValue, atext, label, resource, match) {',
      'function findXmpp(matchValue, atext, label, resource, match) {\n  if (!legacyAddressStart(match)) return false'
    )
    source += `
function legacyAddressStart(match) {
  if (!match || match.index <= 0) return true
  const ch = match.input.charAt(match.index - 1)
  return !/[\\w+\\-.@]/.test(ch)
}
function legacyEmailStart(match) {
  if (!legacyAddressStart(match)) return false
  const before = match.input.slice(0, match.index)
  return !/(?:^|[^\\d@A-Za-z])(?:mailto|xmpp):$/.test(before)
}
`
  } else if (file.includes('marked/lib/marked.esm')) {
    source = source.split('(?<a>').join('(').split('\\k<a>').join('\\1')
    source = source.split('(?<b>').join('(').split('\\k<b>').join('\\1')
  }
  return source
}
