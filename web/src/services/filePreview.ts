import { create } from 'zustand'

export type FilePreviewSource = {
  name: string
  mime?: string
  /** 已加载的原件地址（通常是 blob:）；由预览层取回 Blob 后展示/上传 */
  url?: string
  /** 本地上传/草稿已有的 File/Blob，可直接使用 */
  blob?: Blob
}

export type FilePreviewMode = 'text' | 'pages' | 'none'

type FilePreviewState = {
  source: FilePreviewSource | null
}

export const useFilePreview = create<FilePreviewState>(() => ({ source: null }))

export const openFilePreview = (source: FilePreviewSource) => {
  useFilePreview.setState({ source })
}

export const closeFilePreview = () => {
  useFilePreview.setState({ source: null })
}

const textExtensions = new Set([
  'txt', 'text', 'md', 'markdown', 'mdx', 'csv', 'tsv', 'xml', 'json', 'jsonl', 'ndjson',
  'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'log', 'properties', 'env',
  'html', 'htm', 'xhtml', 'css', 'scss', 'less',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'vue', 'svelte',
  'py', 'go', 'java', 'kt', 'kts', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs',
  'rs', 'rb', 'php', 'swift', 'sh', 'bash', 'zsh', 'bat', 'cmd', 'ps1', 'sql',
  'srt', 'vtt', 'ass', 'lrc', 'tex', 'diff', 'patch',
])

const pageExtensions = new Set([
  'pdf',
  'doc', 'dot', 'docx', 'docm', 'dotx', 'dotm',
  'ppt', 'pps', 'pot', 'pptx', 'pptm', 'potx', 'potm', 'ppsx', 'ppsm',
  'xls', 'xlt', 'xlsx', 'xlsm', 'xltx', 'xltm',
  'epub', 'mobi', 'azw3', 'fb2', 'chm',
])

export const previewSupportedExtensions = Array.from(
  new Set([...pageExtensions, ...textExtensions])
)

export const fileExtension = (name: string): string => {
  const clean = name.trim().toLowerCase()
  const index = clean.lastIndexOf('.')
  if (index < 0 || index === clean.length - 1) {
    return ''
  }
  return clean.slice(index + 1)
}

export const previewModeForFile = (name: string, mime?: string): FilePreviewMode => {
  const ext = fileExtension(name)
  if (pageExtensions.has(ext)) {
    return 'pages'
  }
  if (textExtensions.has(ext)) {
    return 'text'
  }
  const lower = (mime || '').toLowerCase()
  if (
    lower.startsWith('text/') ||
    lower === 'application/json' ||
    lower === 'application/xml' ||
    lower === 'application/javascript' ||
    lower === 'application/x-yaml' ||
    lower === 'application/yaml' ||
    lower === 'application/toml' ||
    lower === 'application/x-sh'
  ) {
    return 'text'
  }
  return 'none'
}


export const hasNativePreviewBridge = (): boolean => {
  try {
    const bridge = (window as unknown as { AndroidPreview?: { open?: (id: string, name: string) => boolean } }).AndroidPreview
    return Boolean(bridge && typeof bridge.open === 'function')
  } catch {
    return false
  }
}

export const openNativePreviewWindow = (id: string, name: string): boolean => {
  try {
    const bridge = (window as unknown as { AndroidPreview?: { open?: (id: string, name: string) => boolean } }).AndroidPreview
    return Boolean(bridge?.open?.(id, name))
  } catch {
    return false
  }
}
