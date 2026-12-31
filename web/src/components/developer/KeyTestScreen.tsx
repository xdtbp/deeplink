import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslate } from '../../i18n/index.js'
import { pushBackHandler } from '../../services/backStack.js'
import { subscribeNativeKeyEvents, type NativeKeyPayload } from '../../services/nativeKeyMonitor.js'
import styles from './KeyTestScreen.module.css'

type LogItem = {
  id: number
  type: string
  time: string
  key: string
  code: string
  keyCode: string
  ctrl: boolean
  shift: boolean
  alt: boolean
  meta: boolean
  composing: boolean
  repeat: boolean
  target: string
  nativeCtrl: boolean
  nativeShift: boolean
  nativeAlt: boolean
  nativeMeta: boolean
  source?: 'dom' | 'input' | 'native'
  scanCode?: string
  metaState?: string
}

const ANDROID_KEY_CODES: Record<number, string> = {
  3: 'Home',
  4: 'Back',
  19: 'ArrowUp',
  20: 'ArrowDown',
  21: 'ArrowLeft',
  22: 'ArrowRight',
  59: 'ShiftLeft',
  60: 'ShiftRight',
  61: 'Tab',
  62: 'Space',
  66: 'Enter',
  67: 'Backspace',
  68: 'Grave',
  69: 'Minus',
  70: 'Equal',
  71: 'BracketLeft',
  72: 'BracketRight',
  73: 'Backslash',
  74: 'Semicolon',
  75: 'Quote',
  76: 'Slash',
  77: 'Delete',
  81: 'Period',
  82: 'ContextMenu',
  83: 'CapsLock',
  92: 'PageUp',
  93: 'PageDown',
  111: 'Escape',
  112: 'Delete',
  113: 'ControlLeft',
  114: 'ControlRight',
  115: 'MetaLeft',
  116: 'MetaRight',
  117: 'AltLeft',
  118: 'AltRight',
  122: 'Home',
  123: 'End',
  124: 'Insert',
  125: 'PageUp',
  126: 'PageDown',
}

const androidKeyCodeToDomCode = (keyCode: number): string => {
  if (keyCode >= 29 && keyCode <= 54) {
    return `Key${String.fromCharCode(65 + (keyCode - 29))}`
  }
  if (keyCode >= 7 && keyCode <= 16) {
    return `Digit${keyCode - 7}`
  }
  return ANDROID_KEY_CODES[keyCode] ?? ''
}



type KeyDef = { code: string; label: string; w?: number; gapBefore?: string }

const KEY_ROWS: KeyDef[][] = [
  [
    { code: 'Escape', label: 'Esc' },
    { code: 'Digit1', label: '1' },
    { code: 'Digit2', label: '2' },
    { code: 'Digit3', label: '3' },
    { code: 'Digit4', label: '4' },
    { code: 'Digit5', label: '5' },
    { code: 'Digit6', label: '6' },
    { code: 'Digit7', label: '7' },
    { code: 'Digit8', label: '8' },
    { code: 'Digit9', label: '9' },
    { code: 'Digit0', label: '0' },
    { code: 'Minus', label: '-' },
    { code: 'Equal', label: '=' },
    { code: 'Backspace', label: 'Backspace', w: 2 },
  ],
  [
    { code: 'Tab', label: 'Tab', w: 1.5 },
    { code: 'KeyQ', label: 'Q' },
    { code: 'KeyW', label: 'W' },
    { code: 'KeyE', label: 'E' },
    { code: 'KeyR', label: 'R' },
    { code: 'KeyT', label: 'T' },
    { code: 'KeyY', label: 'Y' },
    { code: 'KeyU', label: 'U' },
    { code: 'KeyI', label: 'I' },
    { code: 'KeyO', label: 'O' },
    { code: 'KeyP', label: 'P' },
    { code: 'BracketLeft', label: '[' },
    { code: 'BracketRight', label: ']' },
    { code: 'Backslash', label: '\\', w: 1.5 },
  ],
  [
    { code: 'CapsLock', label: 'Caps', w: 1.8 },
    { code: 'KeyA', label: 'A' },
    { code: 'KeyS', label: 'S' },
    { code: 'KeyD', label: 'D' },
    { code: 'KeyF', label: 'F' },
    { code: 'KeyG', label: 'G' },
    { code: 'KeyH', label: 'H' },
    { code: 'KeyJ', label: 'J' },
    { code: 'KeyK', label: 'K' },
    { code: 'KeyL', label: 'L' },
    { code: 'Semicolon', label: ';' },
    { code: 'Quote', label: "'" },
    { code: 'Enter', label: 'Enter', w: 2.2 },
  ],
  [
    { code: 'ShiftLeft', label: 'Shift', w: 2.4 },
    { code: 'KeyZ', label: 'Z' },
    { code: 'KeyX', label: 'X' },
    { code: 'KeyC', label: 'C' },
    { code: 'KeyV', label: 'V' },
    { code: 'KeyB', label: 'B' },
    { code: 'KeyN', label: 'N' },
    { code: 'KeyM', label: 'M' },
    { code: 'Comma', label: ',' },
    { code: 'Period', label: '.' },
    { code: 'Slash', label: '/' },
    { code: 'ShiftRight', label: 'Shift', w: 2.8 },
  ],
  [
    { code: 'ControlLeft', label: 'Ctrl', w: 1.5 },
    { code: 'MetaLeft', label: 'Win', w: 1.3 },
    { code: 'AltLeft', label: 'Alt', w: 1.3 },
    { code: 'Space', label: 'Space', w: 6 },
    { code: 'AltRight', label: 'Alt', w: 1.3 },
    { code: 'MetaRight', label: 'Win', w: 1.3 },
    { code: 'ContextMenu', label: 'Menu', w: 1.3 },
    { code: 'ControlRight', label: 'Ctrl', w: 1.5 },
  ],
]

const readNative = () => {
  try {
    const raw = Number(
      (window as unknown as { AndroidApp?: { hardwareModifiersMask?: () => number } }).AndroidApp?.hardwareModifiersMask?.()
    )
    if (!Number.isFinite(raw) || raw <= 0) {
      return { ctrl: false, shift: false, alt: false, meta: false }
    }
    return {
      ctrl: (raw & 1) !== 0,
      shift: (raw & 2) !== 0,
      alt: (raw & 4) !== 0,
      meta: (raw & 8) !== 0,
    }
  } catch {
    return { ctrl: false, shift: false, alt: false, meta: false }
  }
}

const normalizeLabel = (key: string) => {
  if (key === ' ') {return 'Space'}
  if (key === 'Control') {return 'Ctrl'}
  if (key === 'Escape') {return 'Esc'}
  return key
}

/** 全屏按键测试：左侧输入框 + 虚拟键盘，右侧原始事件日志 */
export const KeyTestScreen = ({ onClose }: { onClose: () => void }) => {
  const t = useTranslate()
  const [text, setText] = useState('')
  const [pressed, setPressed] = useState<Set<string>>(new Set())
  const [logs, setLogs] = useState<LogItem[]>([])
  const [nativeMods, setNativeMods] = useState(readNative)
  const logIdRef = useRef(0)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const swipeRef = useRef<{ id: number; x: number; y: number; edge: boolean } | null>(null)

  useEffect(() => pushBackHandler(onClose), [onClose])

  useEffect(() => {
    const timer = window.setInterval(() => setNativeMods(readNative()), 180)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    const pushLog = (type: string, event?: KeyboardEvent) => {
      const native = readNative()
      const target = event?.target instanceof Element ? event.target.tagName.toLowerCase() : ''
      const now = new Date()
      const stamp = `${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}.${String(now.getMilliseconds()).padStart(3, '0')}`
      const item: LogItem = {
        id: ++logIdRef.current,
        type,
        time: stamp,
        key: event ? normalizeLabel(event.key) : '',
        code: event?.code ?? '',
        keyCode: event ? String(event.keyCode) : '',
        ctrl: event?.ctrlKey ?? false,
        shift: event?.shiftKey ?? false,
        alt: event?.altKey ?? false,
        meta: event?.metaKey ?? false,
        composing: event?.isComposing ?? false,
        repeat: event?.repeat ?? false,
        target,
        nativeCtrl: native.ctrl,
        nativeShift: native.shift,
        nativeAlt: native.alt,
        nativeMeta: native.meta,
        source: 'dom',
      }
      setLogs((prev) => [item, ...prev].slice(0, 160))
    }
    const pushNativeLog = (payload: NativeKeyPayload) => {
      const now = new Date()
      const stamp = `${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}.${String(now.getMilliseconds()).padStart(3, '0')}`
      const actionLabel = payload.action === 0 ? 'down' : 'up'
      const code = androidKeyCodeToDomCode(payload.keyCode)
      const item: LogItem = {
        id: ++logIdRef.current,
        type: `native ${actionLabel}`,
        time: stamp,
        key: String(payload.keyCodeName || '').replace(/^KEYCODE_/, ''),
        code,
        keyCode: String(payload.keyCode),
        ctrl: Boolean(payload.ctrl),
        shift: Boolean(payload.shift),
        alt: Boolean(payload.alt),
        meta: Boolean(payload.meta),
        composing: false,
        repeat: payload.repeatCount > 0,
        target: `android:${payload.deviceId}`,
        nativeCtrl: Boolean(payload.ctrl),
        nativeShift: Boolean(payload.shift),
        nativeAlt: Boolean(payload.alt),
        nativeMeta: Boolean(payload.meta),
        source: 'native',
        scanCode: String(payload.scanCode),
        metaState: String(payload.metaState),
      }
      setLogs((prev) => [item, ...prev].slice(0, 160))
      setNativeMods({
        ctrl: Boolean(payload.ctrl),
        shift: Boolean(payload.shift),
        alt: Boolean(payload.alt),
        meta: Boolean(payload.meta),
      })
      if (code) {
        setPressed((prev) => {
          if (payload.action === 0) {
            if (prev.has(code)) {return prev}
            const next = new Set(prev)
            next.add(code)
            return next
          }
          if (!prev.has(code)) {return prev}
          const next = new Set(prev)
          next.delete(code)
          return next
        })
      }
    }
    const unsubscribeNative = subscribeNativeKeyEvents((payload) => pushNativeLog(payload))
    const bridge = (
      window as unknown as { AndroidApp?: { setKeyTestActive?: (active: boolean) => void } }
    ).AndroidApp
    bridge?.setKeyTestActive?.(true)
    const onDown = (event: KeyboardEvent) => {
      const code = event.code || event.key
      setPressed((prev) => {
        if (prev.has(code)) {return prev}
        const next = new Set(prev)
        next.add(code)
        return next
      })
      setNativeMods(readNative())
      // 不拦截 Tab/Enter 的默认行为，让输入法介入情况真实呈现
      const active = document.activeElement
      const inInput = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement
      if (!inInput && (event.key === 'Tab' || event.key === 'Escape')) {
        event.preventDefault()
      }
      pushLog('keydown', event)
    }
    const onUp = (event: KeyboardEvent) => {
      const code = event.code || event.key
      setPressed((prev) => {
        if (!prev.has(code)) {return prev}
        const next = new Set(prev)
        next.delete(code)
        return next
      })
      setNativeMods(readNative())
      pushLog('keyup', event)
    }
    const clearKeys = () => setPressed(new Set())
    window.addEventListener('keydown', onDown, true)
    window.addEventListener('keyup', onUp, true)
    window.addEventListener('blur', clearKeys)
    return () => {
      window.removeEventListener('keydown', onDown, true)
      window.removeEventListener('keyup', onUp, true)
      window.removeEventListener('blur', clearKeys)
      unsubscribeNative()
      bridge?.setKeyTestActive?.(false)
    }
  }, [])

  const addInputLog = (type: string, detail = '') => {
    const native = readNative()
    const now = new Date()
    const stamp = `${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}.${String(now.getMilliseconds()).padStart(3, '0')}`
    setLogs((prev) =>
      [
        {
          id: ++logIdRef.current,
          type: detail ? `${type} · ${detail}` : type,
          time: stamp,
          key: '',
          code: '',
          keyCode: '',
          ctrl: false,
          shift: false,
          alt: false,
          meta: false,
          composing: type.startsWith('composition'),
          repeat: false,
          target: 'textarea',
          nativeCtrl: native.ctrl,
          nativeShift: native.shift,
          nativeAlt: native.alt,
          nativeMeta: native.meta,
          source: 'input' as const,
        },
        ...prev,
      ].slice(0, 160)
    )
  }

  const activeKeys = [...pressed]
  const modsLabel = [
    nativeMods.ctrl ? 'Ctrl' : '',
    nativeMods.shift ? 'Shift' : '',
    nativeMods.alt ? 'Alt' : '',
    nativeMods.meta ? 'Meta' : '',
  ]
    .filter(Boolean)
    .join(' + ')

  const node = (
    <div
      className={styles.screen}
      data-ds-no-swipe=""
      onTouchStart={(event) => {
        const touch = event.touches[0]
        if (!touch) {return}
        swipeRef.current = { id: touch.identifier, x: touch.clientX, y: touch.clientY, edge: touch.clientX <= 36 }
      }}
      onTouchMove={(event) => {
        const start = swipeRef.current
        if (!start || !start.edge) {return}
        const touch = Array.from(event.touches).find((item) => item.identifier === start.id)
        if (!touch) {return}
        const dx = touch.clientX - start.x
        const dy = Math.abs(touch.clientY - start.y)
        if (dx > 90 && dx > dy * 1.5) {
          swipeRef.current = null
          onClose()
        }
      }}
      onTouchEnd={() => {
        swipeRef.current = null
      }}
    >
      <header className={styles.topBar}>
        <button type="button" className={styles.backButton} onClick={onClose}>
          <span aria-hidden>←</span>
          {t('keyTestExit')}
        </button>
        <div className={styles.title}>{t('keyTestTitle')}</div>
        <div className={styles.nativeBadge}>
          {t('keyTestNativeMods')}: {modsLabel || '—'}
        </div>
      </header>
      <div className={styles.hint}>{t('keyTestHint')}</div>
      <div className={styles.body}>
        <section className={styles.left}>
          <div className={styles.inputCard}>
            <label className={styles.fieldLabel} htmlFor="ds-key-test-input">
              {t('keyTestInputLabel')}
            </label>
            <textarea
              id="ds-key-test-input"
              ref={inputRef}
              className={styles.testInput}
              value={text}
              placeholder={t('keyTestInputPlaceholder')}
              onChange={(event) => {
                setText(event.target.value)
                addInputLog(t('keyTestEventInput'), String(event.target.value.length))
              }}
              onCompositionStart={() => addInputLog(t('keyTestEventCompositionStart'))}
              onCompositionEnd={() => addInputLog(t('keyTestEventCompositionEnd'))}
            />
          </div>
          <div className={styles.keyboardCard}>
            <div className={styles.cardHeader}>
              <span>{t('keyTestKeyboardLabel')}</span>
              <div className={styles.activeKeys}>
                {activeKeys.length === 0 ? (
                  <span className={styles.idle}>—</span>
                ) : (
                  activeKeys.map((code) => (
                    <span key={code} className={styles.activeKey}>
                      {code}
                    </span>
                  ))
                )}
              </div>
            </div>
            <div className={styles.keyboardScroll}>
              <div className={styles.keyboard}>
                {KEY_ROWS.map((row, rowIndex) => (
                  <div key={rowIndex} className={styles.keyRow}>
                    {row.map((key) => (
                      <div
                        key={key.code}
                        className={`${styles.key} ${pressed.has(key.code) ? styles.keyPressed : ''}`}
                        style={{ flexGrow: key.w ?? 1, flexBasis: 0 }}
                      >
                        {key.label}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </section>
        <section className={styles.right}>
          <div className={styles.cardHeader}>
            <span>{t('keyTestLogTitle')}</span>
            <button type="button" className={styles.clearButton} onClick={() => setLogs([])}>
              {t('keyTestLogClear')}
            </button>
          </div>
          <div className={styles.logList}>
            {logs.length === 0 ? (
              <div className={styles.logEmpty}>{t('keyTestLogEmpty')}</div>
            ) : (
              logs.map((item) => (
                <div key={item.id} className={styles.logItem}>
                  <div className={styles.logHead}>
                    <span className={styles.logType}>{item.type}</span>
                    <span className={styles.logTime}>{item.time}</span>
                  </div>
                  {item.key || item.code ? (
                    <>
                      <div className={styles.logDetail}>
                        key=<b>{item.key || '∅'}</b> code=<b>{item.code || '∅'}</b> keyCode=
                        <b>{item.keyCode || '∅'}</b>
                      </div>
                      <div className={styles.logDetail}>
                        ctrl={String(item.ctrl)} shift={String(item.shift)} alt={String(item.alt)} meta=
                        {String(item.meta)} composing={String(item.composing)} repeat={String(item.repeat)} target=
                        {item.target || '∅'}
                      </div>
                    </>
                  ) : null}
                  {item.source === 'native' ? (
                    <div className={styles.logDetail}>
                      native action=<b>{item.type.replace('native ', '')}</b> scan=<b>{item.scanCode || '∅'}</b>{' '}
                      metaState=<b>{item.metaState || '0'}</b> device=<b>{item.target}</b>
                    </div>
                  ) : null}
                  <div className={styles.logDetail}>
                    {t('keyTestNativeMods')}: Ctrl={String(item.nativeCtrl)} Shift=
                    {String(item.nativeShift)} Alt={String(item.nativeAlt)} Meta={String(item.nativeMeta)}
                  </div>
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  )
  return createPortal(node, document.body)
}
