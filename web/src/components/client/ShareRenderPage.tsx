import { Component, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import qrcode from 'qrcode-generator'
import logo from '../../assets/deepseek-logo.png'
import { useTranslate } from '../../i18n/index.js'
import type { Source } from '../../services/chat/view.js'
import type { SharePayload } from '../../services/client/sharePayload.js'
import { Markdown } from '../markdown/Markdown.js'
import styles from './ShareRenderPage.module.css'

type Bridge = {
  getPayload?: () => string
  ready?: (height: number) => void
  fail?: () => void
}

const bridge = (): Bridge | undefined =>
  (window as unknown as { AndroidShare?: Bridge }).AndroidShare

class ShareRenderBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  override componentDidCatch() {
    try {
      bridge()?.fail?.()
    } catch {
      // 忽略回调失败
    }
  }

  override render() {
    return this.state.failed ? null : this.props.children
  }
}

/** 隐藏 WebView 专用：只渲染用户气泡、思考摘要、回答 Markdown、搜索卡片与页脚二维码 */
export const ShareRenderPage = () => {
  const t = useTranslate()
  const [payload, setPayload] = useState<SharePayload | null>(null)
  const pageRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    try {
      const raw = bridge()?.getPayload?.() ?? ''
      const parsed = JSON.parse(raw) as Partial<SharePayload> | null
      const rawGroups = Array.isArray(parsed?.groups) ? parsed.groups : []
      setPayload({
        title: typeof parsed?.title === 'string' ? parsed.title : '',
        url: typeof parsed?.url === 'string' ? parsed.url : '',
        groups: rawGroups.map((group) => ({
          question: typeof group?.question === 'string' ? group.question : '',
          files: Array.isArray(group?.files)
            ? group.files.filter((file) => file && typeof file === 'object')
            : [],
          markdown: typeof group?.markdown === 'string' ? group.markdown : '',
          sources: Array.isArray(group?.sources)
            ? group.sources.filter((source) => source && typeof source.url === 'string')
            : [],
          resultCount: typeof group?.resultCount === 'number' ? group.resultCount : 0,
          thought: group?.thought === true,
          ...(typeof group?.thinkingSeconds === 'number'
            ? { thinkingSeconds: group.thinkingSeconds }
            : {}),
        })),
      })
    } catch {
      try {
        bridge()?.fail?.()
      } catch {
        // 忽略回调失败
      }
      setPayload(null)
    }
  }, [])

  useEffect(() => {
    if (!payload) {
      return
    }
    let cancelled = false
    const ready = async () => {
      try {
        await document.fonts?.ready
      } catch {
        // 字体 API 不可用时忽略
      }
      const images = Array.from(document.images)
      await Promise.all(
        images.map((image) =>
          image.complete
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                image.onload = () => resolve()
                image.onerror = () => resolve()
              })
        )
      )
      // 给 KaTeX / Mermaid 二次渲染留一点时间
      await new Promise((resolve) => window.setTimeout(resolve, 350))
      if (cancelled) {
        return
      }
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (!cancelled) {
            const height =
              pageRef.current?.getBoundingClientRect().height ||
              document.documentElement.scrollHeight
            bridge()?.ready?.(Math.ceil(height))
          }
        })
      })
    }
    void ready()
    return () => {
      cancelled = true
    }
  }, [payload])

  const qr = useMemo(() => {
    if (!payload?.url) {
      return ''
    }
    try {
      const code = qrcode(0, 'M')
      code.addData(payload.url)
      code.make()
      return code.createDataURL(4, 1)
    } catch {
      return ''
    }
  }, [payload?.url])

  if (!payload) {
    return <div className={styles.page} />
  }

  return (
    <ShareRenderBoundary>
    <div ref={pageRef} className={styles.page}>
      <div className={styles.brand}>
        <img className={styles.logo} src={logo} alt="deepseek" />
      </div>
      {payload.groups.map((group, index) => {
        const sources: Source[] = group.sources.map((source, sourceIndex) => ({
          url: source.url,
          title: source.title,
          siteName: source.siteName || '',
          publishedAt: null,
          snippet: null,
          siteIcon: source.siteIcon ?? null,
          index: sourceIndex + 1,
        }))
        return (
          <section key={index} className={styles.group}>
            <div className={styles.userRow}>
              <div className={styles.userColumn}>
                {group.files.length > 0 ? (
                  <div className={styles.files}>
                    {group.files.map((file, fileIndex) =>
                      file.isImage && file.dataUrl ? (
                        <img
                          key={fileIndex}
                          className={styles.fileImage}
                          src={file.dataUrl}
                          alt={file.name}
                        />
                      ) : (
                        <div key={fileIndex} className={styles.fileCard}>
                          <span className={styles.fileName}>{file.name}</span>
                          <span className={styles.fileSize}>
                            {Math.max(1, Math.round(file.size / 1024))} KB
                          </span>
                        </div>
                      )
                    )}
                  </div>
                ) : null}
                {group.question ? <div className={styles.bubble}>{group.question}</div> : null}
              </div>
            </div>
            {group.thought ? (
              <div className={styles.thought}>
                {group.thinkingSeconds
                  ? t('shareThoughtDuration', { count: String(group.thinkingSeconds) })
                  : t('shareThoughtDeep')}
                <span>›</span>
              </div>
            ) : null}
            {group.markdown ? (
              <div className={styles.answer}>
                <Markdown
                  content={group.markdown}
                  loading={false}
                  cacheKey={`share-${index}`}
                  disableLink={false}
                  sources={sources}
                />
              </div>
            ) : null}
            {group.resultCount > 0 ? (
              <div className={styles.searchChip}>
                <span className={styles.dots} aria-hidden />
                {t('messageSearchSummaries', { count: String(group.resultCount) })}
              </div>
            ) : null}
          </section>
        )
      })}
      <footer className={styles.footer}>
        <div className={styles.footerText}>
          <div className={styles.footerTitle}>{t('shareScanContinue')}</div>
          <div className={styles.footerSub}>{t('shareAiDisclaimer')}</div>
          <div className={styles.footerUrl}>{payload.url}</div>
        </div>
        {qr ? <img className={styles.qr} src={qr} alt="" /> : null}
      </footer>
    </div>
    </ShareRenderBoundary>
  )
}
