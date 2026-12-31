/**
 * 老 WebView 的运行时补齐。
 *
 * 目标下限：Chrome 58（Android 8 出厂自带的 WebView）。
 *
 * 语法部分在构建期解决：`rspack.config.ts` 把 swc / lightningcss 的目标降到 ES2015，
 * 连 node_modules 一起降级（KaTeX、micromark 自带 ES2018+ 语法，老引擎连解析都过不了）。
 * 但**内置方法不会被降级**，只能在这里补：
 *
 *   Object.hasOwn        Chrome 93
 *   Array/String.at      Chrome 92
 *   toSorted/toReversed  Chrome 110
 *   flatMap/flat         Chrome 69
 *   Object.fromEntries   Chrome 73
 *   Promise.allSettled   Chrome 76
 *   queueMicrotask       Chrome 71
 *   globalThis           Chrome 71
 *   ResizeObserver       Chrome 64
 *   AbortController      Chrome 66
 *   Promise.finally      Chrome 63
 *   trimStart / trimEnd  Chrome 66
 *   Blob.text / arrayBuffer / stream  Chrome 76
 *
 * 这个模块必须在任何业务模块求值之前跑完：`main.tsx` 把它放在第一个 import，
 * 模块加载时立即安装（不是导出函数等别人调用）。
 */

type Loose = Record<string, unknown>

const define = (target: Loose, key: string, value: unknown) => {
  if (typeof target[key] === 'function' || target[key] !== undefined) {
    return
  }
  Object.defineProperty(target, key, {
    value,
    writable: true,
    configurable: true,
    enumerable: false,
  })
}

/** 下标归一化：支持负数，越界交给调用方判断 */
const atIndex = (length: number, index: number) => {
  const i = Math.trunc(index) || 0
  return i < 0 ? length + i : i
}

const installObject = () => {
  define(Object as unknown as Loose, 'hasOwn', (target: object, key: PropertyKey) =>
    Object.prototype.hasOwnProperty.call(target, key)
  )
  define(Object as unknown as Loose, 'fromEntries', (entries: Iterable<[PropertyKey, unknown]>) => {
    const result: Loose = {}
    for (const entry of entries) {
      result[String(entry[0])] = entry[1]
    }
    return result
  })
  define(Object as unknown as Loose, 'values', (target: object) =>
    Object.keys(target).map((key) => (target as Loose)[key])
  )
  define(Object as unknown as Loose, 'entries', (target: object) =>
    Object.keys(target).map((key) => [key, (target as Loose)[key]] as [string, unknown])
  )
}

/** 老 WebView 没有 Element.toggleAttribute（Chrome 69+） */
const installElement = () => {
  if (typeof Element === 'undefined') {
    return
  }
  const proto = Element.prototype as unknown as Loose
  define(proto, 'toggleAttribute', function (this: Element, name: string, force?: boolean) {
    const attr = String(name)
    const exists = this.hasAttribute(attr)
    if (force === undefined) {
      if (exists) {
        this.removeAttribute(attr)
        return false
      }
      this.setAttribute(attr, '')
      return true
    }
    if (force) {
      if (!exists) {
        this.setAttribute(attr, '')
      }
      return true
    }
    if (exists) {
      this.removeAttribute(attr)
    }
    return false
  })
}

/** mermaid 等异步依赖会调用 structuredClone（Chrome 98+） */
const installStructuredClone = () => {
  const win = window as unknown as Loose
  if (typeof win.structuredClone === 'function') {
    return
  }
  const clone = (value: unknown, seen: Map<unknown, unknown>): unknown => {
    if (value === null || typeof value !== 'object') {
      if (typeof value === 'function') {
        throw new TypeError('structuredClone: function could not be cloned')
      }
      return value
    }
    if (seen.has(value)) {
      return seen.get(value)
    }
    if (value instanceof Date) {
      return new Date(value.getTime())
    }
    if (value instanceof RegExp) {
      return new RegExp(value.source, value.flags)
    }
    if (value instanceof ArrayBuffer) {
      return value.slice(0)
    }
    if (ArrayBuffer.isView(value)) {
      const view = value as ArrayBufferView
      if (view instanceof DataView) {
        return new DataView(view.buffer.slice(0), view.byteOffset, view.byteLength)
      }
      const Typed = (value as unknown as { constructor: new (source: ArrayBufferView) => ArrayBufferView }).constructor
      return new Typed(view)
    }
    if (Array.isArray(value)) {
      const list: unknown[] = []
      seen.set(value, list)
      for (let i = 0; i < value.length; i += 1) {
        list[i] = clone(value[i], seen)
      }
      return list
    }
    if (value instanceof Map) {
      const map = new Map()
      seen.set(value, map)
      value.forEach((item, key) => {
        map.set(clone(key, seen), clone(item, seen))
      })
      return map
    }
    if (value instanceof Set) {
      const set = new Set()
      seen.set(value, set)
      value.forEach((item) => {
        set.add(clone(item, seen))
      })
      return set
    }
    const result = Object.create(Object.getPrototypeOf(value)) as Loose
    seen.set(value, result)
    for (const key of Object.keys(value)) {
      result[key] = clone((value as Loose)[key], seen)
    }
    return result
  }
  win.structuredClone = (value: unknown) => clone(value, new Map())
}

const installArray = () => {
  const proto = Array.prototype as unknown as Loose
  define(proto, 'at', function (this: unknown[], index: number) {
    const i = atIndex(this.length, index)
    return i < 0 || i >= this.length ? undefined : this[i]
  })
  define(String.prototype as unknown as Loose, 'at', function (this: string, index: number) {
    const i = atIndex(this.length, index)
    return i < 0 || i >= this.length ? undefined : this[i]
  })
  define(proto, 'flat', function (this: unknown[], depth = 1) {
    const result: unknown[] = []
    const walk = (list: unknown[], level: number) => {
      for (const item of list) {
        if (level > 0 && Array.isArray(item)) {
          walk(item, level - 1)
        } else {
          result.push(item)
        }
      }
    }
    walk(this, Math.floor(depth))
    return result
  })
  define(proto, 'flatMap', function (this: unknown[], callback: unknown, thisArg?: unknown) {
    const result: unknown[] = []
    const mapped = (this as unknown[]).map(callback as never, thisArg)
    for (const item of mapped) {
      if (Array.isArray(item)) {
        for (const inner of item) {
          result.push(inner)
        }
      } else {
        result.push(item)
      }
    }
    return result
  })
  define(proto, 'toReversed', function (this: unknown[]) {
    return this.slice().reverse()
  })
  define(proto, 'toSorted', function (this: unknown[], compareFn?: (a: unknown, b: unknown) => number) {
    return this.slice().sort(compareFn)
  })
}

const installString = () => {
  const proto = String.prototype as unknown as Loose
  define(proto, 'padStart', function (this: string, length: number, fill?: string) {
    const str = String(this)
    const target = Math.max(0, Math.floor(length))
    if (str.length >= target) {
      return str
    }
    const pad = String(fill ?? ' ').repeat(Math.ceil((target - str.length) / Math.max(1, String(fill ?? ' ').length)))
    return pad.slice(0, target - str.length) + str
  })
  define(proto, 'padEnd', function (this: string, length: number, fill?: string) {
    const str = String(this)
    const target = Math.max(0, Math.floor(length))
    if (str.length >= target) {
      return str
    }
    const pad = String(fill ?? ' ').repeat(Math.ceil((target - str.length) / Math.max(1, String(fill ?? ' ').length)))
    return str + pad.slice(0, target - str.length)
  })
  define(proto, 'matchAll', function (this: string, pattern: RegExp | string) {
    const source = String(this)
    let regex =
      pattern instanceof RegExp
        ? new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)
        : new RegExp(String(pattern), 'g')
    if (!regex.global) {
      throw new TypeError('String.prototype.matchAll called with a non-global RegExp argument')
    }
    const matches: RegExpMatchArray[] = []
    let match: RegExpExecArray | null
    while ((match = regex.exec(source)) !== null) {
      const item = Object.assign(match, {
        index: match.index,
        input: source,
        groups: match.groups,
      })
      matches.push(item as unknown as RegExpMatchArray)
      if (match[0] === '') {
        regex.lastIndex += 1
      }
    }
    return matches
  })
  define(proto, 'trimStart', function (this: string) {
    return this.replace(/^\s+/, '')
  })
  define(proto, 'trimEnd', function (this: string) {
    return this.replace(/\s+$/, '')
  })
  define(proto, 'replaceAll', function (this: string, search: unknown, replacement: unknown) {
    if (search instanceof RegExp) {
      const flags = search.flags.includes('g') ? search.flags : `${search.flags}g`
      return this.replace(new RegExp(search.source, flags), replacement as string)
    }
    const needle = String(search)
    return needle === '' ? this : this.split(needle).join(String(replacement))
  })
}

const installCrypto = () => {
  const holder = (typeof window !== 'undefined' ? window.crypto : undefined) as
    | (Loose & { randomUUID?: () => string })
    | undefined
  if (!holder || typeof holder.randomUUID === 'function') {
    return
  }
  define(holder, 'randomUUID', () => {
    const bytes = new Uint8Array(16)
    if (typeof holder.getRandomValues === 'function') {
      ;(holder.getRandomValues as (arr: Uint8Array) => Uint8Array)(bytes)
    } else {
      for (let i = 0; i < 16; i += 1) {
        bytes[i] = Math.floor(Math.random() * 256)
      }
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  })
}

const installPromise = () => {
  define(Promise as unknown as Loose, 'allSettled', (iterable: Iterable<unknown>) =>
    Promise.all(
      Array.from(iterable).map((item) =>
        Promise.resolve(item).then(
          (value) => ({ status: 'fulfilled' as const, value }),
          (reason: unknown) => ({ status: 'rejected' as const, reason })
        )
      )
    )
  )
  const proto = Promise.prototype as unknown as Loose
  define(proto, 'finally', function (this: Promise<unknown>, onFinally?: unknown) {
    const run = () =>
      typeof onFinally === 'function'
        ? (onFinally as () => unknown)()
        : onFinally
    return this.then(
      (value) => Promise.resolve(run()).then(() => value),
      (reason) =>
        Promise.resolve(run()).then(() => {
          throw reason
        })
    )
  })
}

/** Blob 的读取方法到 Chrome 76 才有；导入导出 ZIP、读取备份都依赖它们 */
const installBlob = () => {
  if (typeof Blob === 'undefined') {
    return
  }
  const proto = Blob.prototype as unknown as Loose
  const read = (blob: Blob, mode: 'text' | 'buffer') =>
    new Promise<unknown>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result)
      reader.onerror = () => reject(reader.error)
      if (mode === 'text') {
        reader.readAsText(blob)
      } else {
        reader.readAsArrayBuffer(blob)
      }
    })
  define(proto, 'text', function (this: Blob) {
    return read(this, 'text').then((value) => String(value ?? ''))
  })
  define(proto, 'arrayBuffer', function (this: Blob) {
    return read(this, 'buffer') as Promise<ArrayBuffer>
  })
  if (typeof ReadableStream === 'function') {
    define(proto, 'stream', function (this: Blob) {
      const pending = read(this, 'buffer')
      return new ReadableStream<Uint8Array>({
        start(controller) {
          pending
            .then((value) => {
              controller.enqueue(new Uint8Array(value as ArrayBuffer))
              controller.close()
            })
            .catch((error) => controller.error(error))
        },
      })
    })
  }
}

const installGlobals = () => {
  const win = window as unknown as Loose
  if (!win.globalThis) {
    win.globalThis = window
  }
  if (!('isSecureContext' in win)) {
    try {
      Object.defineProperty(win, 'isSecureContext', {
        value:
          window.location.protocol === 'https:' ||
          window.location.protocol === 'file:' ||
          /^(localhost|127\.0\.0\.1)$/.test(window.location.hostname),
        configurable: true,
      })
    } catch {
      win.isSecureContext = true
    }
  }
  if (typeof win.queueMicrotask !== 'function') {
    win.queueMicrotask = (callback: () => void) => {
      Promise.resolve()
        .then(callback)
        .catch((error: unknown) => {
          // 与原生一致：微任务里的异常不能吞掉，抛到全局
          window.setTimeout(() => {
            throw error
          }, 0)
        })
    }
  }
}

/**
 * ResizeObserver 兜底：定时轮询比对尺寸。
 * 原生版本（Chrome 64+）更精确；这里只求「布局变化后能触发一次」，间隔放宽到 200ms——
 * 流式滚动的主路径走 Markdown 更新回调，不依赖它。
 */
const installResizeObserver = () => {
  const win = window as unknown as Loose
  if (typeof win.ResizeObserver === 'function') {
    return
  }
  type Watcher = {
    callback: (entries: unknown[], observer: unknown) => void
    sizes: Map<Element, { w: number; h: number }>
  }
  const watchers = new Set<Watcher>()
  let timer = 0
  const measure = (element: Element) => ({ w: element.clientWidth, h: element.clientHeight })
  const tick = () => {
    timer = 0
    watchers.forEach((watcher) => {
      const entries: unknown[] = []
      watcher.sizes.forEach((size, element) => {
        const next = measure(element)
        if (next.w === size.w && next.h === size.h) {
          return
        }
        size.w = next.w
        size.h = next.h
        entries.push({
          target: element,
          contentRect: {
            x: 0,
            y: 0,
            top: 0,
            left: 0,
            width: next.w,
            height: next.h,
            right: next.w,
            bottom: next.h,
          },
          borderBoxSize: [{ inlineSize: next.w, blockSize: next.h }],
          contentBoxSize: [{ inlineSize: next.w, blockSize: next.h }],
        })
      })
      if (entries.length > 0) {
        watcher.callback(entries, null)
      }
    })
    if (watchers.size > 0) {
      timer = window.setTimeout(tick, 200)
    }
  }
  const schedule = () => {
    if (timer === 0) {
      timer = window.setTimeout(tick, 0)
    }
  }
  class ResizeObserverPolyfill {
    private readonly watcher: Watcher
    constructor(callback: (entries: unknown[], observer: unknown) => void) {
      this.watcher = { callback, sizes: new Map() }
    }
    observe(element: Element) {
      // 与原生一致：observe 后首轮先回调一次初始尺寸
      this.watcher.sizes.set(element, { w: -1, h: -1 })
      watchers.add(this.watcher)
      schedule()
    }
    unobserve(element: Element) {
      this.watcher.sizes.delete(element)
      if (this.watcher.sizes.size === 0) {
        watchers.delete(this.watcher)
      }
    }
    disconnect() {
      this.watcher.sizes.clear()
      watchers.delete(this.watcher)
    }
  }
  win.ResizeObserver = ResizeObserverPolyfill
}

/**
 * AbortController 兜底。
 * 注意：Chrome 66 之前的 fetch 不认 signal，补了也拦不住请求；
 * 但流式读取在 abort 时还会 reader.cancel()，连接仍能释放。
 */
const installAbort = () => {
  const win = window as unknown as Loose
  if (typeof win.AbortController === 'function') {
    return
  }
  class AbortSignalPolyfill {
    aborted = false
    reason: unknown = undefined
    readonly listeners: Array<() => void> = []
    addEventListener(type: string, listener: () => void) {
      if (type !== 'abort') {
        return
      }
      if (this.aborted) {
        listener()
        return
      }
      this.listeners.push(listener)
    }
    removeEventListener(type: string, listener: () => void) {
      if (type !== 'abort') {
        return
      }
      const index = this.listeners.indexOf(listener)
      if (index >= 0) {
        this.listeners.splice(index, 1)
      }
    }
    throwIfAborted() {
      if (!this.aborted) {
        return
      }
      if (this.reason !== undefined) {
        throw this.reason
      }
      throw new DOMException('The operation was aborted.', 'AbortError')
    }
  }
  class AbortControllerPolyfill {
    readonly signal = new AbortSignalPolyfill()
    abort(reason?: unknown) {
      const { signal } = this
      if (signal.aborted) {
        return
      }
      signal.aborted = true
      signal.reason = reason
      for (const listener of signal.listeners.splice(0)) {
        try {
          listener()
        } catch (error) {
          window.setTimeout(() => {
            throw error
          }, 0)
        }
      }
    }
  }
  win.AbortController = AbortControllerPolyfill
  win.AbortSignal = AbortSignalPolyfill
}

/** 老引擎不认 `scrollTo` / `scrollIntoView` 的选项对象（Chrome 61+） */
const installScroll = () => {
  if ('scrollBehavior' in document.documentElement.style) {
    return
  }
  const proto = Element.prototype as unknown as Loose
  const nativeScrollTo = proto.scrollTo as
    | ((this: Element, x?: number | ScrollToOptions, y?: number) => void)
    | undefined
  if (typeof nativeScrollTo === 'function') {
    proto.scrollTo = function (
      this: Element,
      options?: number | ScrollToOptions,
      y?: number
    ) {
      if (options !== null && typeof options === 'object') {
        if (typeof options.left === 'number') {
          this.scrollLeft = options.left
        }
        if (typeof options.top === 'number') {
          this.scrollTop = options.top
        }
        return
      }
      nativeScrollTo.call(this, options as number, y)
    }
  }
  const nativeIntoView = proto.scrollIntoView as
    | ((this: Element, arg?: boolean | ScrollIntoViewOptions) => void)
    | undefined
  if (typeof nativeIntoView === 'function') {
    proto.scrollIntoView = function (this: Element, arg?: boolean | ScrollIntoViewOptions) {
      nativeIntoView.call(this, typeof arg === 'boolean' ? arg : true)
    }
  }
}

let installed = false

export const installCompat = () => {
  if (installed) {
    return
  }
  installed = true
  installObject()
  installElement()
  installArray()
  installString()
  installStructuredClone()
  installCrypto()
  installPromise()
  installBlob()
  installGlobals()
  installResizeObserver()
  installAbort()
  installScroll()
}

installCompat()
