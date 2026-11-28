/** 数量格式化：12345 -> 1.2万 */
export function formatCount(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) return "0"
  if (number >= 100000000) return `${(number / 100000000).toFixed(1).replace(/\.0$/, "")}亿`
  if (number >= 10000) return `${(number / 10000).toFixed(1).replace(/\.0$/, "")}万`
  return String(Math.floor(number))
}

/** 单行截断 */
export function truncate(text, limit) {
  const value = String(text || "").replace(/\s+/g, " ").trim()
  if (value.length <= limit) return value
  return `${value.slice(0, limit)}…`
}

/** 秒数格式化：65 -> 1:05，3665 -> 1:01:05 */
export function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const pad = value => String(value).padStart(2, "0")
  return hours ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${minutes}:${pad(secs)}`
}

/** 文件大小格式化 */
export function formatSize(bytes) {
  const number = Number(bytes)
  if (!Number.isFinite(number) || number <= 0) return "0 MB"
  const mb = number / 1024 / 1024
  if (mb >= 1) return `${mb.toFixed(1)} MB`
  return `${Math.max(1, Math.round(number / 1024))} KB`
}
