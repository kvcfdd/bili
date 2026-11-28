/**
 * 轻量 TTL 缓存 + 同 key 请求合并。
 * loader 结果只有通过 shouldCache 校验才会写入缓存，失败结果不会缓存。
 */
export function createTtlCache({ max = 100 } = {}) {
  const entries = new Map()
  const pending = new Map()

  async function get(key, ttl, loader, shouldCache = value => value !== undefined && value !== null) {
    const now = Date.now()
    const hit = entries.get(key)
    if (hit && hit.expiresAt > now) {
      entries.delete(key)
      entries.set(key, hit)
      return hit.value
    }
    if (hit) entries.delete(key)
    if (pending.has(key)) return pending.get(key)

    const promise = (async () => {
      try {
        const value = await loader()
        if (shouldCache(value)) {
          entries.set(key, { value, expiresAt: Date.now() + ttl })
          while (entries.size > max) entries.delete(entries.keys().next().value)
        }
        return value
      } finally {
        pending.delete(key)
      }
    })()
    pending.set(key, promise)
    return promise
  }

  function remove(key) {
    entries.delete(key)
  }

  function clear() {
    entries.clear()
  }

  return { get, remove, clear, get size() { return entries.size } }
}
