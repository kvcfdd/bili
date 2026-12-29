import { unlink } from "node:fs/promises"
import path from "node:path"
import { getPushImageLimit, isPushEnabled } from "./config.js"
import { DEFAULT_USER_AGENT } from "./constants.js"
import { pluginRoot } from "./paths.js"

const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 15000
const SQUARE_TOLERANCE = 0.02
const MIN_CELL_SIZE = 64
const MAX_CELL_SIZE = 1024
const GRID_QUALITY = 88
const GRID_TEMPLATE = path.join(pluginRoot, "resources", "image-grid.html")

function normalizeSize(size) {
  const width = Number(size?.width)
  const height = Number(size?.height)
  return {
    width: Number.isFinite(width) && width > 0 ? Math.round(width) : 0,
    height: Number.isFinite(height) && height > 0 ? Math.round(height) : 0,
  }
}

export function isSquareSize(size) {
  const { width, height } = normalizeSize(size)
  if (!width || !height) return false
  return Math.abs(width - height) <= Math.max(width, height) * SQUARE_TOLERANCE
}

/** 9 张图全部正方形为九宫格；仅前 6 张正方形为 6 宫格 */
export function detectGridPattern(sizes) {
  if (!Array.isArray(sizes) || sizes.length !== 9) return null
  const normalized = sizes.map(normalizeSize)
  if (normalized.some(size => !size.width || !size.height)) return null
  const square = normalized.map(isSquareSize)
  if (square.every(Boolean)) return { type: "grid9", columns: 3, count: 9 }
  if (square.slice(0, 6).every(Boolean) && square.slice(6).every(value => !value)) return { type: "grid6", columns: 3, count: 6 }
  return null
}

function imageMime(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return "image/jpeg"
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return "image/png"
  if (buffer.subarray(0, 4).toString() === "RIFF" && buffer.subarray(8, 12).toString() === "WEBP") return "image/webp"
  if (buffer.subarray(0, 3).toString() === "GIF") return "image/gif"
  if (buffer.subarray(4, 12).toString() === "ftypavif") return "image/avif"
  throw new Error("无法识别图片格式")
}

async function downloadImage(url, signal) {
  const response = await fetch(url, {
    headers: { "User-Agent": DEFAULT_USER_AGENT, Referer: "https://www.bilibili.com/" },
    signal,
  })
  if (!response.ok) throw new Error(`图片下载失败：HTTP ${response.status}`)
  if (Number(response.headers.get("content-length")) > MAX_IMAGE_BYTES) throw new Error("图片超过大小上限")
  const chunks = []
  let bytes = 0
  for await (const chunk of response.body) {
    bytes += chunk.length
    if (bytes > MAX_IMAGE_BYTES) throw new Error("图片超过大小上限")
    chunks.push(chunk)
  }
  if (!bytes) throw new Error("图片内容为空")
  return Buffer.concat(chunks, bytes)
}

async function downloadImages(urls) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS)
  try {
    return await Promise.all(urls.map(url => downloadImage(url, controller.signal)))
  } finally {
    clearTimeout(timer)
    // 任意一张失败就回退原图，取消同组剩余下载。
    controller.abort()
  }
}

async function loadSharp() {
  try {
    const mod = await import("sharp")
    return mod.default || mod
  } catch {
    return null
  }
}

async function probeSizes(buffers) {
  try {
    const mod = await import("image-size")
    const imageSize = mod.imageSize || mod.default
    const sizes = buffers.map(buffer => normalizeSize(imageSize(buffer)))
    if (sizes.every(size => size.width && size.height)) return sizes
  } catch {}
  const sharp = await loadSharp()
  if (!sharp) return null
  return Promise.all(buffers.map(async buffer => normalizeSize(await sharp(buffer).metadata())))
}

async function composeWithSharp(sharp, buffers, { columns, cellSize, quality }) {
  const rows = Math.ceil(buffers.length / columns)
  const tiles = await Promise.all(
    buffers.map(async (buffer, index) => {
      const { data, info } = await sharp(buffer, { animated: false })
        .rotate()
        .resize(cellSize, cellSize, { fit: "cover" })
        .flatten({ background: { r: 255, g: 255, b: 255 } })
        .toColourspace("srgb")
        .raw()
        .toBuffer({ resolveWithObject: true })
      return {
        input: data,
        raw: { width: info.width, height: info.height, channels: info.channels },
        left: (index % columns) * cellSize,
        top: Math.floor(index / columns) * cellSize,
      }
    }),
  )
  return await sharp({
    create: { width: columns * cellSize, height: rows * cellSize, channels: 3, background: { r: 255, g: 255, b: 255 } },
  })
    .composite(tiles)
    .jpeg({ quality })
    .toBuffer()
}

/** 直接拼图失败时调用宿主渲染器实例，用 HTML 网格截图 */
async function composeWithHost(buffers, { columns, cellSize, quality }) {
  const mod = await import("../../../lib/puppeteer/puppeteer.js")
  const renderer = mod.default
  if (typeof renderer?.render !== "function") throw new Error("宿主渲染器不可用")
  const rows = Math.ceil(buffers.length / columns)
  const images = buffers.map(buffer => `data:${imageMime(buffer)};base64,${buffer.toString("base64")}`)
  const saveId = `grid-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  try {
    const image = await renderer.render("bili-image-grid", {
      tplFile: GRID_TEMPLATE,
      saveId,
      width: columns * cellSize,
      height: rows * cellSize,
      columns,
      cellSize,
      images,
      selector: "#container",
      imgType: "jpeg",
      quality,
    })
    if (!Buffer.isBuffer(image) || !image.length) throw new Error("宿主渲染器未返回图片")
    return image
  } finally {
    // 宿主生成的 HTML 内嵌了所有原图，截图完成后立即清理。
    if (renderer.dir) await unlink(path.join(renderer.dir, "bili-image-grid", `${saveId}.html`)).catch(() => {})
  }
}

async function composeGrid(buffers, options) {
  const sharp = await loadSharp()
  if (sharp) {
    try {
      return await composeWithSharp(sharp, buffers, options)
    } catch (err) {
      logger.debug(`[bili-plugin] sharp 拼图失败，尝试宿主截图：${String(err?.message || err).slice(0, 120)}`)
    }
  }
  return composeWithHost(buffers, options)
}

/** 解析推送图片列表：九宫格拼成一张，6 宫格拼成一张并保留后 3 张，拼接结果按一张计数 */
export async function resolveDynamicImages(dynamic, config = {}) {
  const push = config.push || {}
  const imageLimit = getPushImageLimit(push)
  const urls = Array.isArray(dynamic?.images) ? dynamic.images : []
  const originals = urls.slice(0, imageLimit)
  if (urls.length !== 9 || Number(dynamic.imageCount ?? urls.length) !== 9 || !imageLimit || !isPushEnabled(push.imageGrid)) return originals

  try {
    let sizes = urls.map((_, index) => normalizeSize(dynamic.imageSizes?.[index]))
    let buffers
    if (sizes.some(size => !size.width || !size.height)) {
      buffers = await downloadImages(urls)
      sizes = await probeSizes(buffers)
    }
    const pattern = detectGridPattern(sizes)
    if (!pattern) return originals

    const { count, columns } = pattern
    const selected = buffers ? buffers.slice(0, count) : await downloadImages(urls.slice(0, count))
    const dimensions = sizes.slice(0, count).map(size => Math.min(size.width, size.height))
    const cellSize = Math.min(MAX_CELL_SIZE, Math.max(MIN_CELL_SIZE, ...dimensions))
    const composite = await composeGrid(selected, { columns, cellSize, quality: GRID_QUALITY })
    return [composite, ...urls.slice(count)].slice(0, imageLimit)
  } catch (err) {
    logger.warn(`[bili-plugin] 宫格图片拼接失败，按原图发送：${String(err?.message || err).slice(0, 120)}`)
    return originals
  }
}
