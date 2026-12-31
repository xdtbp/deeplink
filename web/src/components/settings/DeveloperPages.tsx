import { useEffect, useRef, useState } from 'react'
import { clsx } from '../../utils/clsx.js'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import { useDeveloper } from '../../services/developer.js'
import {
  setWebviewDebug,
  webviewDebugEnabled,
  webviewDebugSupported,
} from '../../services/webviewDebug.js'
import { clearNativeWebCache } from '../../services/nativeStorage.js'
import { exportLocalTokenBundle, importLocalTokenBundle } from '../../services/localTokens.js'
import { saveBlob } from '../../services/fileDownload.js'
import { openFilePreview, previewModeForFile, previewSupportedExtensions } from '../../services/filePreview.js'
import { openHtmlRunner } from '../../services/htmlRunner.js'
import { HTML_RUNNER_MEMORY_DEMO } from '../../services/htmlRunnerDemo.js'
import { HTML_RUNNER_CAPABILITIES_DEMO } from '../../services/htmlRunnerCapabilitiesDemo.js'
import { hasNativeFilePicker, pickFilesNative } from '../../services/nativePicker.js'
import { useSources } from '../../services/client/sources.js'
import { useGuide } from '../../services/guide.js'
import { useSettings } from '../../services/settings.js'
import { useChatStore } from '../../services/chat/store.js'
import { useClientUi } from '../../services/client/ui.js'
import { showToast } from '../base/toastState.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { KeyTestScreen } from '../developer/KeyTestScreen.js'
import { PERF_TEST_SOURCE_ID, usePerfTest } from '../../services/perfTest.js'
import { notifyLocalAccountsChanged } from '../../services/localAccounts.js'
import { UsageSheet } from '../messages/UsageSheet.js'
import { BalanceCard, RelayBalanceCard } from './BalanceCard.js'
import { SourceCard } from '../search/SourceCard.js'
import type { AssistantMessage } from '../../services/chat/types.js'
import type { Source } from '../../services/chat/view.js'
import { pushSettingsPage } from './settingsDialogState.js'
import { closeSettings, openSettings } from './settingsDialogState.js'
import { useShareSelection } from '../../services/client/shareSelection.js'
import { FileCard } from '../files/FileCard.js'
import { BranchSwitcher } from '../messages/BranchSwitcher.js'
import styles from './DeveloperPages.module.css'

const Switch = ({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean
  disabled?: boolean
  label: string
  onChange: () => void
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    disabled={disabled}
    className={clsx(styles.switch, checked && styles.switchOn)}
    onClick={onChange}
  >
    <span className={styles.knob} />
  </button>
)

/** 开发者选项主页面 */
export const DeveloperMainPage = () => {
  const t = useTranslate()
  const startOnboarding = useGuide((state) => state.startOnboarding)
  const startTour = useGuide((state) => state.startTour)
  const desktopMode = useSettings((state) => state.desktopMode)
  const supported = webviewDebugSupported()
  const [debugOn, setDebugOn] = useState(() => webviewDebugEnabled())
  const perfEnabled = usePerfTest((state) => state.enabled)
  const togglePerfTest = () => {
    const next = !perfEnabled
    const wasPerf = useSources.getState().activeSource === PERF_TEST_SOURCE_ID
    usePerfTest.getState().setEnabled(next)
    notifyLocalAccountsChanged()
    if (!next && wasPerf) {
      useChatStore.setState({ activeId: null })
    }
    useSources.getState().syncNativeSources()
    if (next) {
      useChatStore.setState({ activeId: null })
      useSources.getState().setActiveSource(PERF_TEST_SOURCE_ID)
    }
    closeSettings()
  }
  const nativePreviewEnabled = useDeveloper((state) => state.nativePreviewEnabled)
  const setNativePreviewEnabled = useDeveloper((state) => state.setNativePreviewEnabled)
  const [code, setCode] = useState(
    "const app = window.AndroidApp\nreturn app && app.logDump ? String(app.logDump()).slice(0, 4000) : Object.keys(window).filter((k) => k.startsWith('Android'))"
  )
  const [output, setOutput] = useState('')
  const [running, setRunning] = useState(false)
  const [mygoVersion, setMygoVersion] = useState('')
  useEffect(() => {
    try {
      const bridge = (window as unknown as { AndroidApp?: { mygoVersion?: () => string } }).AndroidApp
      const value = bridge?.mygoVersion?.()
      if (value) {
        setMygoVersion(String(value))
      }
    } catch {
      // ignore
    }
  }, [])

  const format = (value: unknown): string => {
    if (typeof value === 'string') {return value}
    try {
      return JSON.stringify(value, null, 2)
    } catch {
      return String(value)
    }
  }

  const run = async () => {
    if (running) {return}
    setRunning(true)
    setOutput('…')
    try {
      const fn = new Function(`return (async () => {\n${code}\n})()`)
      const result = await fn()
      setOutput(format(result))
    } catch (error) {
      setOutput(String((error as Error)?.stack ?? error))
    } finally {
      setRunning(false)
    }
  }

  const toggleDebug = () => {
    if (!supported) {return}
    const next = !debugOn
    setWebviewDebug(next)
    setDebugOn(next)
    showToast({ key: next ? 'webviewDebugOn' : 'webviewDebugOff' })
  }

  return (
    <div className={styles.page}>
      <div className={styles.row}>
        <div className={styles.rowText}>
          <div className={styles.label}>{t('devDisableTitle')}</div>
          <div className={styles.hint}>{t('devDisableHint')}</div>
        </div>
        <Switch
          checked
          label={t('devDisableTitle')}
          onChange={() => {
            useDeveloper.getState().lockDeveloper()
            showToast({ key: 'devDisabledToast' })
            closeSettings()
          }}
        />
      </div>
      <div className={styles.row}>
        <div className={styles.rowText}>
          <div className={styles.label}>{t('debugWebviewTitle')}</div>
          <div className={styles.hint}>
            {supported ? t('debugWebviewHint') : t('debugWebviewUnsupported')}
          </div>
        </div>
        <Switch checked={debugOn} disabled={!supported} label={t('debugWebviewTitle')} onChange={toggleDebug} />
      </div>

      <button
        type="button"
        className={styles.row}
        style={{ cursor: 'pointer', textAlign: 'left', color: 'inherit' }}
        onClick={() => pushSettingsPage({ key: 'dev-tokens' })}
      >
        <div className={styles.rowText}>
          <div className={styles.label}>{t('devTokensTitle')}</div>
          <div className={styles.hint}>{t('devTokensDesc')}</div>
        </div>
        <span className={styles.chevron}>›</span>
      </button>

      <button
        type="button"
        className={styles.row}
        style={{ cursor: 'pointer', textAlign: 'left', color: 'inherit' }}
        onClick={() => pushSettingsPage({ key: 'dev-keyboard' })}
      >
        <div className={styles.rowText}>
          <div className={styles.label}>{t('devKeyboardTitle')}</div>
          <div className={styles.hint}>{t('devKeyboardDesc')}</div>
        </div>
        <span className={styles.chevron}>›</span>
      </button>

      <div className={styles.row}>
        <div className={styles.rowText}>
          <div className={styles.label}>{t('devPerfPageTitle')}</div>
          <div className={styles.hint}>{t('devPerfPageDesc')}</div>
        </div>
        <Button size="s" onClick={togglePerfTest}>
          {perfEnabled ? t('devPerfExit') : t('devPerfOpen')}
        </Button>
      </div>

      <button
        type="button"
        className={styles.row}
        style={{ cursor: 'pointer', textAlign: 'left', color: 'inherit' }}
        onClick={() => pushSettingsPage({ key: 'dev-html' })}
      >
        <div className={styles.rowText}>
          <div className={styles.label}>{t('devHtmlTitle')}</div>
          <div className={styles.hint}>{t('devHtmlDesc')}</div>
        </div>
        <span className={styles.chevron}>›</span>
      </button>

      <button
        type="button"
        className={styles.row}
        style={{ cursor: 'pointer', textAlign: 'left', color: 'inherit' }}
        onClick={() => pushSettingsPage({ key: 'dev-previews' })}
      >
        <div className={styles.rowText}>
          <div className={styles.label}>{t('devPreviewsTitle')}</div>
          <div className={styles.hint}>{t('devPreviewsDesc')}</div>
        </div>
        <span className={styles.chevron}>›</span>
      </button>

      <div className={styles.row}>
        <div className={styles.rowText}>
          <div className={styles.label}>{t('devNativePreviewTitle')}</div>
          <div className={styles.hint}>{t('devNativePreviewHint')}</div>
        </div>
        <Switch
          checked={nativePreviewEnabled}
          label={t('devNativePreviewTitle')}
          onChange={() => setNativePreviewEnabled(!nativePreviewEnabled)}
        />
      </div>

      <button
        type="button"
        className={styles.row}
        style={{ cursor: 'pointer', textAlign: 'left', color: 'inherit' }}
        onClick={() => pushSettingsPage({ key: 'dev-file-preview' })}
      >
        <div className={styles.rowText}>
          <div className={styles.label}>{t('devFilePreviewTitle')}</div>
          <div className={styles.hint}>{t('devFilePreviewDesc')}</div>
        </div>
        <span className={styles.chevron}>›</span>
      </button>

      <div className={styles.sectionTitle}>{t('devGuideSection')}</div>
      <button
        type="button"
        className={styles.row}
        style={{ cursor: 'pointer', textAlign: 'left', color: 'inherit' }}
        onClick={() => {
          closeSettings()
          startOnboarding()
        }}
      >
        <div className={styles.rowText}>
          <div className={styles.label}>{t('settingsGuideFirst')}</div>
          <div className={styles.hint}>{t('settingsGuideFirstDesc')}</div>
        </div>
        <span className={styles.chevron}>›</span>
      </button>
      {!desktopMode ? (
        <button
          type="button"
          className={styles.row}
          style={{ cursor: 'pointer', textAlign: 'left', color: 'inherit' }}
          onClick={() => {
            closeSettings()
            window.setTimeout(startTour, 60)
          }}
        >
          <div className={styles.rowText}>
            <div className={styles.label}>{t('settingsGuideTour')}</div>
            <div className={styles.hint}>{t('settingsGuideTourDesc')}</div>
          </div>
          <span className={styles.chevron}>›</span>
        </button>
      ) : null}
      <div className={styles.sectionTitle}>{t('devOtherSection')}</div>
      <div className={styles.row}>
        <div className={styles.rowText}>
          <div className={styles.label}>{t('devMygoVersion')}</div>
          <div className={styles.hint}>{mygoVersion || '—'}</div>
        </div>
      </div>
      <div className={styles.actions}>
        <Button
          size="s"
          variant="outlined"
          onClick={() => {
            void clearNativeWebCache().then(() => showToast({ key: 'storageClearWebCacheDone' }))
          }}
        >
          {t('storageClearWebCache')}
        </Button>
        <Button size="s" variant="outlined" onClick={() => window.location.reload()}>
          {t('debugReload')}
        </Button>
      </div>

      <div className={styles.sectionTitle}>{t('devConsoleSection')}</div>
      <div className={styles.hint}>{t('debugConsoleHint')}</div>
      <textarea
        className={styles.input}
        value={code}
        spellCheck={false}
        onChange={(event) => setCode(event.target.value)}
      />
      <div className={styles.actions}>
        <Button size="s" disabled={running} onClick={() => void run()}>
          {t('debugRun')}
        </Button>
      </div>
      <pre className={styles.output}>{output || t('debugOutputEmpty')}</pre>
    </div>
  )
}

/** 导出令牌二级页 */
export const DevTokensPage = () => {
  const t = useTranslate()
  const tokenInputRef = useRef<HTMLInputElement>(null)

  const exportTokens = async () => {
    const bundle = exportLocalTokenBundle()
    if (bundle.count === 0) {
      showToast({ key: 'localTokensEmpty' })
      return
    }
    try {
      await saveBlob(
        new Blob([bundle.json], { type: 'application/json' }),
        bundle.filename,
        'application/json'
      )
      showToast({ key: 'localTokensExported', params: { count: String(bundle.count) } })
    } catch {
      showToast({ key: 'localTokensExportFailed', type: 'error' })
    }
  }

  const importTokens = async (file: File) => {
    try {
      const result = importLocalTokenBundle(await file.text())
      if (!result.ok) {
        showToast({
          key: 'localTokensImportFailed',
          params: { message: result.error || '' },
          type: 'error',
        })
        return
      }
      if (result.imported === 0) {
        showToast({ key: 'localTokensImportEmpty' })
        return
      }
      useSources.getState().syncNativeSources()
      showToast({ key: 'localTokensImported', params: { count: String(result.imported) } })
    } catch (error) {
      showToast({
        key: 'localTokensImportFailed',
        params: { message: error instanceof Error ? error.message : String(error) },
        type: 'error',
      })
    }
  }

  return (
    <div className={styles.page}>
      <div className={styles.hint}>{t('devTokensPageHint')}</div>
      <div className={styles.actions}>
        <Button size="m" onClick={() => void exportTokens()}>
          {t('localTokensExport')}
        </Button>
        <Button size="m" variant="outlined" onClick={() => tokenInputRef.current?.click()}>
          {t('localTokensImport')}
        </Button>
        <input
          ref={tokenInputRef}
          type="file"
          accept=".json,application/json"
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) {
              void importTokens(file)
            }
          }}
        />
      </div>
    </div>
  )
}

/** 键盘测试二级页 */
export const DevKeyboardPage = () => {
  const t = useTranslate()
  const keyFloat = useDeveloper((state) => state.keyFloatEnabled)
  const setKeyFloat = useDeveloper((state) => state.setKeyFloatEnabled)
  const [screenOpen, setScreenOpen] = useState(false)
  return (
    <div className={styles.page}>
      <div className={styles.row}>
        <div className={styles.rowText}>
          <div className={styles.label}>{t('devKeyFloatToggle')}</div>
          <div className={styles.hint}>{t('devKeyFloatToggleDesc')}</div>
        </div>
        <Switch checked={keyFloat} label={t('devKeyFloatToggle')} onChange={() => setKeyFloat(!keyFloat)} />
      </div>
      <div className={styles.row}>
        <div className={styles.rowText}>
          <div className={styles.label}>{t('devKeyTestEnter')}</div>
          <div className={styles.hint}>{t('devKeyTestEnterDesc')}</div>
        </div>
        <Button size="s" variant="outlined" onClick={() => setScreenOpen(true)}>
          {t('previewOpen')}
        </Button>
      </div>
      {screenOpen ? <KeyTestScreen onClose={() => setScreenOpen(false)} /> : null}
    </div>
  )
}

/** 预览文件解析二级页：选择本地文件直接走附件预览解析链路 */
export const DevFilePreviewPage = () => {
  const t = useTranslate()
  const inputRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [lastName, setLastName] = useState('')

  const handleFile = (file: File | null | undefined) => {
    if (!file) {
      return
    }
    setLastName(file.name)
    if (previewModeForFile(file.name, file.type) === 'none') {
      showToast({ key: 'filePreviewFailed', type: 'error' })
      return
    }
    openFilePreview({ name: file.name, mime: file.type || '', blob: file })
  }

  const chooseFile = async () => {
    if (busy) {
      return
    }
    if (hasNativeFilePicker()) {
      setBusy(true)
      try {
        const files = await pickFilesNative(previewSupportedExtensions, false)
        handleFile(files?.[0] ?? null)
      } catch {
        showToast({ key: 'filePreviewFailed', type: 'error' })
      } finally {
        setBusy(false)
      }
      return
    }
    inputRef.current?.click()
  }

  return (
    <div className={styles.page}>
      <div className={styles.hint}>{t('devFilePreviewPageHint')}</div>
      <div className={styles.row}>
        <div className={styles.rowText}>
          <div className={styles.label}>
            {lastName || t('devFilePreviewNoFile')}
          </div>
          <div className={styles.hint}>
            {busy ? t('devFilePreviewLoading') : t('devFilePreviewChooseHint')}
          </div>
        </div>
        <Button size="s" disabled={busy} onClick={() => void chooseFile()}>
          {t('devFilePreviewChoose')}
        </Button>
      </div>
      <input
        ref={inputRef}
        type="file"
        hidden
        accept={previewSupportedExtensions.map((ext) => `.${ext}`).join(',')}
        onChange={(event) => {
          const file = event.target.files?.[0] ?? null
          event.target.value = ''
          handleFile(file)
        }}
      />
    </div>
  )
}

/** 加载 HTML 二级页：默认内置高内存占用示例，可编辑或选择本地文件后沙箱运行 */
export const DevHtmlPage = () => {
  const t = useTranslate()
  const inputRef = useRef<HTMLInputElement>(null)
  const [html, setHtml] = useState(HTML_RUNNER_MEMORY_DEMO)
  const [busy, setBusy] = useState(false)
  const memoryHudEnabled = useDeveloper((state) => state.htmlMemoryHudEnabled)
  const setMemoryHudEnabled = useDeveloper((state) => state.setHtmlMemoryHudEnabled)

  const applyFile = async (file: File | null | undefined) => {
    if (!file) {
      return
    }
    try {
      setHtml(await file.text())
    } catch {
      showToast({ key: 'fileReadFailed', type: 'error' })
    }
  }

  const chooseFile = async () => {
    if (busy) {
      return
    }
    if (hasNativeFilePicker()) {
      setBusy(true)
      try {
        const files = await pickFilesNative(['html', 'htm'], false)
        await applyFile(files?.[0] ?? null)
      } catch {
        showToast({ key: 'fileReadFailed', type: 'error' })
      } finally {
        setBusy(false)
      }
      return
    }
    inputRef.current?.click()
  }

  return (
    <div className={styles.page}>
      <div className={styles.row}>
        <div className={styles.rowText}>
          <div className={styles.label}>{t('devHtmlMemoryHudTitle')}</div>
          <div className={styles.hint}>{t('devHtmlMemoryHudDesc')}</div>
        </div>
        <Switch
          checked={memoryHudEnabled}
          label={t('devHtmlMemoryHudTitle')}
          onChange={() => setMemoryHudEnabled(!memoryHudEnabled)}
        />
      </div>
      <div className={styles.hint}>{t('devHtmlPageHint')}</div>
      <textarea
        className={clsx(styles.input, styles.htmlInput)}
        value={html}
        spellCheck={false}
        aria-label={t('devHtmlPageTitle')}
        onChange={(event) => setHtml(event.target.value)}
      />
      <div className={styles.actions}>
        <Button size="s" disabled={!html.trim()} onClick={() => openHtmlRunner(html)}>
          {t('devHtmlRun')}
        </Button>
        <Button size="s" variant="outlined" disabled={busy} onClick={() => void chooseFile()}>
          {t('devHtmlChoose')}
        </Button>
        <Button size="s" variant="outlined" onClick={() => setHtml(HTML_RUNNER_MEMORY_DEMO)}>
          {t('devHtmlReset')}
        </Button>
        <Button
          size="s"
          variant="outlined"
          onClick={() => setHtml(HTML_RUNNER_CAPABILITIES_DEMO)}
        >
          {t('devHtmlDemoCapabilities')}
        </Button>
      </div>
      <input
        ref={inputRef}
        type="file"
        hidden
        accept=".html,.htm,text/html"
        onChange={(event) => {
          const file = event.target.files?.[0] ?? null
          event.target.value = ''
          void applyFile(file)
        }}
      />
    </div>
  )
}

const SAMPLE_PREVIEW_IMAGE = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="640" viewBox="0 0 960 640">' +
    '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
    '<stop offset="0" stop-color="#6d91ff"/><stop offset="1" stop-color="#d9efff"/></linearGradient></defs>' +
    '<rect width="960" height="640" fill="url(#g)"/>' +
    '<circle cx="240" cy="180" r="120" fill="rgba(255,255,255,0.35)"/>' +
    '<circle cx="740" cy="480" r="160" fill="rgba(255,255,255,0.22)"/>' +
    '<text x="480" y="340" text-anchor="middle" font-size="54" font-family="sans-serif" fill="#ffffff">Preview</text>' +
    '</svg>'
)}`

type PreviewKey = 'balance' | 'relay-balance' | 'source' | 'confirm' | 'alert' | 'file' | 'branch'
type PreviewItem = {
  key: string
  label: TranslationKey
  desc: TranslationKey
  onOpen: () => void
}
type PreviewGroup = { title: TranslationKey; items: PreviewItem[] }

/** 界面预览二级页：覆盖应用内全部弹窗、浮层与卡片 */
export const DevPreviewsPage = () => {
  const t = useTranslate()
  const [preview, setPreview] = useState<PreviewKey | null>(null)
  const [usageOpen, setUsageOpen] = useState(false)

  const previewUsageMessage = {
    id: 'preview-usage',
    role: 'assistant',
    createdAt: Date.now(),
    model: 'deepseek-flash',
    prefix: true,
    status: 'done',
    blocks: [],
    usage: {
      input_tokens: 820,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 214,
      output_tokens: 200,
    },
  } as unknown as AssistantMessage

  const previewSource: Source = {
    url: 'https://api-docs.deepseek.com/',
    title: t('previewSourceName'),
    siteName: 'DeepSeek',
    publishedAt: new Date().toISOString(),
    snippet: t('previewSourceSnippet'),
    siteIcon: null,
    index: 1,
  }

  const openSettingsPage = (page: Parameters<typeof pushSettingsPage>[0]) => {
    closeSettings()
    openSettings('general')
    pushSettingsPage(page)
  }

  const openBalanceSheet = () => {
    const sources = useSources.getState()
    const source = sources.activeSource || sources.sources[0]?.id || 'relay'
    closeSettings()
    useClientUi.getState().openBalance(source)
  }

  const openTransfer = () => {
    const sources = useSources.getState()
    const source = sources.activeSource || sources.sources[0]?.id || 'relay'
    closeSettings()
    useClientUi.getState().openTransfer({
      source,
      sessionIds: ['preview-session'],
      title: t('previewSessionName'),
    })
  }

  const openShare = () => {
    const state = useChatStore.getState()
    const id = state.activeId ?? state.sessions[0]?.id
    const session = id ? state.sessionCache[id] : undefined
    if (!id || !session) {
      showToast(t('previewToastMessage'))
      return
    }
    const assistant = session.messages.find((message) => message.role === 'assistant')
    closeSettings()
    useShareSelection.getState().open({
      source: 'local',
      sessionId: id,
      messageId: assistant?.id,
    })
  }

  const groups: PreviewGroup[] = [
    {
      title: 'previewGroupDialogs',
      items: [
        {
          key: 'update',
          label: 'previewUpdateTitle',
          desc: 'previewUpdateDesc',
          onOpen: () => {
            closeSettings()
            window.dispatchEvent(new Event('ds-preview-update'))
          },
        },
        {
          key: 'about',
          label: 'previewAboutTitle',
          desc: 'previewAboutDesc',
          onOpen: () => openSettingsPage({ key: 'about' }),
        },
        {
          key: 'usage',
          label: 'previewUsageTitle',
          desc: 'previewUsageDesc',
          onOpen: () => setUsageOpen(true),
        },
        {
          key: 'confirm',
          label: 'previewConfirmTitle',
          desc: 'previewConfirmDesc',
          onOpen: () => setPreview('confirm'),
        },
        {
          key: 'alert',
          label: 'previewAlertTitle',
          desc: 'previewAlertDesc',
          onOpen: () => setPreview('alert'),
        },
        {
          key: 'file',
          label: 'previewFileCardTitle',
          desc: 'previewFileCardDesc',
          onOpen: () => setPreview('file'),
        },
        {
          key: 'branch',
          label: 'previewBranchTitle',
          desc: 'previewBranchDesc',
          onOpen: () => setPreview('branch'),
        },
      ],
    },
    {
      title: 'previewGroupOverlays',
      items: [
        {
          key: 'toast',
          label: 'previewToastTitle',
          desc: 'previewToastDesc',
          onOpen: () => showToast(t('previewToastMessage')),
        },
        {
          key: 'meta',
          label: 'previewSessionMetaTitle',
          desc: 'previewSessionMetaDesc',
          onOpen: () => {
            const state = useChatStore.getState()
            const id = state.activeId ?? state.sessions[0]?.id
            if (id) {
              useClientUi.getState().openMeta({ source: 'local', id })
            } else {
              showToast(t('previewToastMessage'))
            }
          },
        },
        {
          key: 'balance-sheet',
          label: 'previewBalanceSheetTitle',
          desc: 'previewBalanceSheetDesc',
          onOpen: openBalanceSheet,
        },
        {
          key: 'transfer',
          label: 'previewTransferTitle',
          desc: 'previewTransferDesc',
          onOpen: openTransfer,
        },
        {
          key: 'share',
          label: 'previewShareTitle',
          desc: 'previewShareDesc',
          onOpen: openShare,
        },
        {
          key: 'image',
          label: 'previewImageTitle',
          desc: 'previewImageDesc',
          onOpen: () => {
            closeSettings()
            window.dispatchEvent(
              new CustomEvent('ds-preview-image', {
                detail: { url: SAMPLE_PREVIEW_IMAGE, name: 'preview.svg' },
              })
            )
          },
        },
      ],
    },
    {
      title: 'previewGroupCards',
      items: [
        {
          key: 'balance',
          label: 'previewBalanceTitle',
          desc: 'previewBalanceDesc',
          onOpen: () => setPreview('balance'),
        },
        {
          key: 'relay-balance',
          label: 'previewRelayBalanceTitle',
          desc: 'previewRelayBalanceDesc',
          onOpen: () => setPreview('relay-balance'),
        },
        {
          key: 'source',
          label: 'previewSourceTitle',
          desc: 'previewSourceDesc',
          onOpen: () => setPreview('source'),
        },
      ],
    },
    {
      title: 'previewGroupPages',
      items: [
        {
          key: 'settings',
          label: 'previewSettingsTitle',
          desc: 'previewSettingsDesc',
          onOpen: () => {
            closeSettings()
            openSettings('general')
          },
        },
        {
          key: 'settings-sub',
          label: 'previewSettingsSubTitle',
          desc: 'previewSettingsSubDesc',
          onOpen: () => openSettingsPage({ key: 'interface' }),
        },
        {
          key: 'dev',
          label: 'previewDevTitle',
          desc: 'previewDevDesc',
          onOpen: () => openSettingsPage({ key: 'dev' }),
        },
        {
          key: 'dev-tokens',
          label: 'previewDevTokensTitle',
          desc: 'previewDevTokensDesc',
          onOpen: () => openSettingsPage({ key: 'dev-tokens' }),
        },
        {
          key: 'dev-keyboard',
          label: 'previewDevKeyboardTitle',
          desc: 'previewDevKeyboardDesc',
          onOpen: () => openSettingsPage({ key: 'dev-keyboard' }),
        },
      ],
    },
  ]

  const modalTitleKey: Record<PreviewKey, TranslationKey> = {
    balance: 'previewBalanceTitle',
    'relay-balance': 'previewRelayBalanceTitle',
    source: 'previewSourceTitle',
    confirm: 'previewConfirmTitle',
    alert: 'previewAlertTitle',
    file: 'previewFileCardTitle',
    branch: 'previewBranchTitle',
  }

  return (
    <div className={styles.page}>
      <div className={styles.hint}>{t('devPreviewsPageHint')}</div>
      {groups.map((group) => (
        <div key={group.title} className={styles.previewGroup}>
          <div className={styles.previewSectionTitle}>{t(group.title)}</div>
          <div className={styles.previewGrid}>
            {group.items.map((item) => (
              <button key={item.key} type="button" className={styles.previewCard} onClick={item.onOpen}>
                <span className={styles.previewCardLabel}>{t(item.label)}</span>
                <span className={styles.previewCardHint}>{t(item.desc)}</span>
              </button>
            ))}
          </div>
        </div>
      ))}
      {preview ? (
        <Modal
          title={t(modalTitleKey[preview])}
          closable
          onClose={() => setPreview(null)}
          footer={
            preview === 'confirm' ? (
              <>
                <Button size="m" variant="outlined" onClick={() => setPreview(null)}>
                  {t('previewCancel')}
                </Button>
                <Button
                  size="m"
                  onClick={() => {
                    setPreview(null)
                    showToast(t('previewToastMessage'))
                  }}
                >
                  {t('previewOk')}
                </Button>
              </>
            ) : (
              <Button size="m" onClick={() => setPreview(null)}>
                {t('previewOk')}
              </Button>
            )
          }
        >
          <div className={styles.previewBody}>
            {preview === 'balance' ? <BalanceCard /> : null}
            {preview === 'relay-balance' ? <RelayBalanceCard /> : null}
            {preview === 'source' ? (
              <div className={styles.previewSourceWrap}>
                <SourceCard source={previewSource} />
              </div>
            ) : null}
            {preview === 'confirm' ? <div>{t('previewConfirmBody')}</div> : null}
            {preview === 'alert' ? <div>{t('previewAlertBody')}</div> : null}
            {preview === 'file' ? (
              <div className={styles.previewCardStack}>
                <FileCard name="report.pdf" size={245760} status="done" onOpen={() => {}} />
                <FileCard name="design-assets.zip" size={10485760} status="uploading" onRemove={() => {}} />
                <FileCard
                  name="huge-archive.bin"
                  size={128849018}
                  status="error"
                  error={t('uploadFileStatusFailed')}
                  onRetry={() => {}}
                />
                <FileCard
                  name="unsupported.exe"
                  size={921600}
                  status="error"
                  error={t('uploadFileStatusFailed')}
                  onRemove={() => {}}
                />
              </div>
            ) : null}
            {preview === 'branch' ? (
              <div className={styles.previewBranchWrap}>
                <BranchSwitcher
                  versions={{ ids: ['preview-1', 'preview-2', 'preview-3'], index: 1 }}
                  disabled={false}
                  onSelect={() => {}}
                />
              </div>
            ) : null}
          </div>
        </Modal>
      ) : null}
      {usageOpen ? (
        <UsageSheet
          message={previewUsageMessage}
          onClose={() => setUsageOpen(false)}
          anchor={null}
        />
      ) : null}
    </div>
  )
}
