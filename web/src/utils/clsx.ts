type ClassValue = string | number | null | undefined | boolean | ClassValue[] | Record<string, unknown>

/** 极简版 clsx：拼合条件类名，替代只有几行代码的第三方依赖 */
export const clsx = (...values: ClassValue[]): string => {
  const out: string[] = []
  for (const value of values) {
    if (!value) {
      continue
    }
    if (typeof value === 'string' || typeof value === 'number') {
      out.push(String(value))
    } else if (Array.isArray(value)) {
      const nested = clsx(...value)
      if (nested) {
        out.push(nested)
      }
    } else if (typeof value === 'object') {
      for (const key of Object.keys(value)) {
        if (value[key]) {
          out.push(key)
        }
      }
    }
  }
  return out.join(' ')
}
