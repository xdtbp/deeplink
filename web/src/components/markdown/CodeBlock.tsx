import { clsx } from '../../utils/clsx.js'
import { useTranslate } from '../../i18n/index.js'
import { memo, useEffect, useMemo, useReducer, useState } from 'react'
import Prism from 'prismjs'
import {
  getHighlightLang,
  isHighlightLoaded,
  loadHighlight,
} from '../../services/markdown/highlight.js'
import { isRunnableHtmlLanguage, openHtmlRunner } from '../../services/htmlRunner.js'
import { IconCheckOutline16, IconCopyOutline16 } from '../base/icons.js'
import { showToast } from '../base/toastState.js'
import { copyText } from '../../utils/clipboard.js'
import { MermaidDiagram } from './MermaidDiagram.js'
import styles from './CodeBlock.module.css'

const PlayIcon = () => (
  <svg width={14} height={14} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden>
    <path
      d="M4.5 2.8v10.4a.6.6 0 0 0 .92.51l8.3-5.2a.6.6 0 0 0 0-1.02l-8.3-5.2a.6.6 0 0 0-.92.51Z"
      fill="currentColor"
    />
  </svg>
)

/** 代码块标题栏：左侧语言名，右侧运行（HTML）/复制 */
const CodeInfoRow = ({
  code,
  infostring,
  showDiagram,
  onToggleDiagram,
  onRun,
  runDisabled = false,
}: {
  code: string
  infostring: string
  showDiagram: boolean
  onToggleDiagram?: () => void
  onRun?: () => void
  runDisabled?: boolean
}) => {
  const t = useTranslate()
  const [copied, setCopied] = useState(false)
  return (
    <div className={styles.container}>
      {onToggleDiagram ? (
        <div className="md-code-block-switch" aria-label={t('mermaidSwitchLabel')}>
          <button
            type="button"
            className={styles.button}
            aria-pressed={showDiagram}
            onClick={() => !showDiagram && onToggleDiagram()}
          >
            {t('mermaidDiagram')}
          </button>
          <button
            type="button"
            className={styles.button}
            aria-pressed={!showDiagram}
            onClick={() => showDiagram && onToggleDiagram()}
          >
            {t('mermaidCode')}
          </button>
        </div>
      ) : (
        <span className={styles.name}>{infostring}</span>
      )}
      <div className={styles.actions}>
        {onRun ? (
          <button
            type="button"
            className={clsx(styles.button, styles.runButton)}
            disabled={runDisabled}
            onClick={onRun}
          >
            <PlayIcon />
            <span>{t('htmlRunnerRun')}</span>
          </button>
        ) : null}
        <button
          type="button"
          className={styles.button}
          onClick={async () => {
            if (!(await copyText(code))) {
              showToast({ key: 'copyFailed' })
              return
            }
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          }}
        >
          {copied ? <IconCheckOutline16 /> : <IconCopyOutline16 />}
          <span>{t(copied ? 'copied' : 'copy')}</span>
        </button>
      </div>
    </div>
  )
}

/** 代码块：语言包按需加载，不支持或尚未加载的语言按纯文本显示 */
export const CodeBlock = memo(function CodeBlock({
  code,
  infostring,
  loading = false,
}: {
  code: string
  infostring: string
  loading?: boolean
}) {
  const isMermaid = infostring.toLowerCase() === 'mermaid'
  const runnableHtml = isRunnableHtmlLanguage(infostring, code)
  const [showDiagram, setShowDiagram] = useState(true)
  // 语言包注册在全局 Prism 上，每次渲染直接判断；加载完成后触发一次重渲染
  const rerender = useReducer((n: number) => n + 1, 0)[1]
  const lang = getHighlightLang(infostring)
  const loaded = lang !== null && isHighlightLoaded(lang)
  useEffect(() => {
    if (lang === null || loaded) {
      return
    }
    let unmounted = false
    let timer = 0
    let attempts = 0
    const load = () => {
      loadHighlight(lang).then(
        () => {
          if (!unmounted) {
            rerender()
          }
        },
        () => {
          // 语言包加载失败：延迟重试，联网时立即重试
          if (unmounted || attempts >= 6) {
            return
          }
          attempts += 1
          timer = window.setTimeout(load, Math.min(30_000, 3_000 * attempts))
        }
      )
    }
    load()
    const onOnline = () => {
      if (unmounted) {
        return
      }
      window.clearTimeout(timer)
      attempts = 0
      load()
    }
    window.addEventListener('online', onOnline)
    return () => {
      unmounted = true
      window.clearTimeout(timer)
      window.removeEventListener('online', onOnline)
    }
  }, [lang, loaded, rerender])
  const renderedHtml = useMemo(() => {
    const name = lang !== null && loaded ? lang : 'plaintext'
    return Prism.highlight(code, Prism.languages[name], name)
  }, [code, lang, loaded])
  return (
    <div className="md-code-block">
      <div className="md-code-block-banner">
        <CodeInfoRow
          code={code}
          infostring={infostring}
          showDiagram={showDiagram}
          onToggleDiagram={isMermaid ? () => setShowDiagram((show) => !show) : undefined}
          onRun={runnableHtml ? () => openHtmlRunner(code) : undefined}
          runDisabled={loading}
        />
      </div>
      {isMermaid && showDiagram ? (
        <MermaidDiagram code={code} loading={loading} />
      ) : (
        <pre dangerouslySetInnerHTML={{ __html: renderedHtml }}></pre>
      )}
    </div>
  )
})
