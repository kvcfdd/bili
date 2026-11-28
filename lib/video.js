import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { Readable, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import { spawn } from "node:child_process"
import { videoDir, videoWorkDir } from "./paths.js"
import { loadAccount } from "./account.js"
import { DEFAULT_USER_AGENT } from "./constants.js"
import { formatSize } from "./format.js"

function clampNumber(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(Math.max(number, min), max)
}

function errorText(err) {
  if (!err) return "未知错误"
  if (err.name === "AbortError" || err.name === "TimeoutError") return "下载超时"
  return String(err.message || err).slice(0, 160)
}

function createToken() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function sanitizeName(title) {
  const name = String(title || "bilibili")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60)
  return name || "bilibili"
}

function downloadHeaders(cookie) {
  const headers = {
    "User-Agent": DEFAULT_USER_AGENT,
    Referer: "https://www.bilibili.com/",
    Origin: "https://www.bilibili.com",
  }
  if (cookie) headers.Cookie = cookie
  return headers
}

/** 从 BV/av/链接中解析视频标识，支持 b23.tv 短链 */
export async function resolveVideoInput(input) {
  const text = String(input || "").trim()
  if (!text) return ""

  const bv = text.match(/bv([0-9A-Za-z]{10})/i)
  if (bv) return `BV${bv[1]}`
  const av = text.match(/av(\d+)/i)
  if (av) return `av${av[1]}`
  if (/^\d+$/.test(text)) return `av${text}`

  if (!/^https?:\/\//i.test(text) && !/^b23\.tv\//i.test(text)) return ""
  const url = /^https?:\/\//i.test(text) ? text : `https://${text}`
  try {
    const parsed = new URL(url)
    const host = parsed.hostname.toLowerCase()
    const allowed = host === "b23.tv" || host.endsWith(".b23.tv") || host === "bilibili.com" || host.endsWith(".bilibili.com")
    if (!allowed) return ""
    const response = await fetch(parsed, { redirect: "follow", headers: { "User-Agent": DEFAULT_USER_AGENT }, signal: AbortSignal.timeout(10000) })
    const finalUrl = response.url || ""
    await response.body?.cancel()
    const finalHost = new URL(finalUrl).hostname.toLowerCase()
    if (!(finalHost === "bilibili.com" || finalHost.endsWith(".bilibili.com"))) return ""
    const finalBv = finalUrl.match(/bv([0-9A-Za-z]{10})/i)
    if (finalBv) return `BV${finalBv[1]}`
    const finalAv = finalUrl.match(/av(\d+)/i)
    if (finalAv) return `av${finalAv[1]}`
  } catch {}
  return ""
}

function streamUrls(stream) {
  const urls = [stream?.baseUrl || stream?.base_url, ...(stream?.backupUrl || stream?.backup_url || [])]
  return urls.filter(Boolean)
}

function estimateBytes(streams, duration) {
  if (!duration) return 0
  return streams.reduce((total, stream) => total + ((Number(stream?.bandwidth) || 0) * duration) / 8, 0)
}

function tooLargeError(estimatedBytes, maxBytes) {
  const error = new Error(`视频预计约 ${formatSize(estimatedBytes)}，超过上限 ${formatSize(maxBytes)}`)
  error.code = "TOO_LARGE"
  error.estimatedBytes = estimatedBytes
  return error
}

/** 选择体积允许范围内最合适的视频/音频流 */
function selectStreams(playData, duration, maxBytes) {
  if (playData.dash && (playData.dash.video || []).length) {
    const videos = (playData.dash.video || []).filter(item => streamUrls(item).length)
    const audios = (playData.dash.audio || []).filter(item => streamUrls(item).length)
    if (!videos.length) throw new Error("没有可用的视频流")

    const avc = videos.filter(item => item.codecid === 7)
    const candidates = (avc.length ? avc : videos).sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0) || (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0))
    const normalAudio = audios.filter(item => String(item.mimeType || "").includes("audio/mp4"))
    const audio = (normalAudio.length ? normalAudio : audios).sort((a, b) => (Number(a.bandwidth) || 0) - (Number(b.bandwidth) || 0))[0] || null

    let chosen = null
    for (const video of candidates) {
      const estimatedBytes = estimateBytes(audio ? [video, audio] : [video], duration)
      if (!maxBytes || !estimatedBytes || estimatedBytes <= maxBytes) {
        chosen = { video, audio, estimatedBytes }
        break
      }
    }
    if (!chosen) {
      const video = candidates[candidates.length - 1]
      throw tooLargeError(estimateBytes(audio ? [video, audio] : [video], duration), maxBytes)
    }

    return {
      type: "dash",
      video: chosen.video,
      audio: chosen.audio,
      videoUrls: streamUrls(chosen.video),
      audioUrls: chosen.audio ? streamUrls(chosen.audio) : [],
      estimatedBytes: chosen.estimatedBytes,
    }
  }

  if (Array.isArray(playData.durl) && playData.durl.length) {
    const segments = playData.durl.map(segment => ({
      urls: [segment.url, ...(segment.backup_url || [])].filter(Boolean),
      size: Number(segment.size) || 0,
    }))
    const estimatedBytes = segments.reduce((total, segment) => total + segment.size, 0)
    if (estimatedBytes && maxBytes && estimatedBytes > maxBytes) throw tooLargeError(estimatedBytes, maxBytes)
    return { type: "durl", segments, estimatedBytes }
  }

  throw new Error("未找到可下载的视频流")
}

/** 下载单个流，支持备用地址和大小/超时限制 */
async function downloadStream(urls, file, { cookie, timeout, maxBytes }) {
  let lastError = null

  for (const url of urls) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    try {
      const response = await fetch(url, { headers: downloadHeaders(cookie), signal: controller.signal })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      if (!response.body) throw new Error("响应内容为空")

      const length = Number(response.headers.get("content-length")) || 0
      if (maxBytes && length > maxBytes) throw tooLargeError(length, maxBytes)

      let written = 0
      const counter = new Transform({
        transform(chunk, encoding, callback) {
          written += chunk.length
          if (maxBytes && written > maxBytes) {
            callback(tooLargeError(written, maxBytes))
            return
          }
          callback(null, chunk)
        },
      })
      await pipeline(Readable.fromWeb(response.body), counter, fs.createWriteStream(file))
      return written
    } catch (err) {
      lastError = err
      await fsp.rm(file, { force: true }).catch(() => {})
      if (err.code === "TOO_LARGE") break
    } finally {
      clearTimeout(timer)
    }
  }

  throw lastError || new Error("下载视频失败")
}

function runFfmpeg(args, timeout) {
  return new Promise((resolve, reject) => {
    let stderr = ""
    let settled = false
    const child = spawn("ffmpeg", args, { windowsHide: true })
    const finish = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(value)
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      finish(new Error("FFmpeg 处理超时"))
    }, timeout)

    child.stderr.on("data", data => {
      stderr += data.toString()
      if (stderr.length > 4000) stderr = stderr.slice(-4000)
    })
    child.on("error", err => {
      if (err.code === "ENOENT") finish(new Error("未找到 FFmpeg，请先安装并加入 PATH"))
      else finish(err)
    })
    child.on("exit", code => {
      if (code === 0) finish(null, true)
      else finish(new Error(`FFmpeg 处理失败（${code}）：${stderr.slice(-300)}`))
    })
  })
}

async function mergeDash(videoPath, audioPath, outputPath, timeout) {
  const args = ["-y", "-hide_banner", "-loglevel", "error", "-i", videoPath]
  if (audioPath) args.push("-i", audioPath)
  args.push("-map", "0:v:0")
  if (audioPath) args.push("-map", "1:a:0")
  args.push("-c", "copy", "-movflags", "+faststart")
  if (audioPath) args.push("-shortest")
  args.push(outputPath)
  await runFfmpeg(args, timeout)
}

async function concatDurl(files, outputPath, timeout) {
  if (files.length === 1) {
    await runFfmpeg(["-y", "-hide_banner", "-loglevel", "error", "-i", files[0], "-c", "copy", "-movflags", "+faststart", outputPath], timeout)
    return
  }

  const listFile = `${outputPath}.concat.txt`
  const content = files.map(file => `file '${file.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n")
  await fsp.writeFile(listFile, content, "utf8")
  try {
    await runFfmpeg(["-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", listFile, "-c", "copy", "-movflags", "+faststart", outputPath], timeout)
  } finally {
    await fsp.rm(listFile, { force: true }).catch(() => {})
  }
}

function sanitizePart(value) {
  return String(value ?? "")
    .replace(/[^0-9A-Za-z._-]/g, "_")
    .slice(0, 80)
}

/** 同一视频、同一实际音视频流始终使用同一个文件名 */
function resourceFileName(videoInfo, selection, playData) {
  const base = `${sanitizePart(videoInfo.bvid)}_${sanitizePart(videoInfo.cid)}`
  if (selection.type === "dash") {
    const video = selection.video || {}
    const audio = selection.audio || {}
    return `${base}_v${sanitizePart(video.id ?? 0)}_c${sanitizePart(video.codecid ?? 0)}_a${sanitizePart(audio.id ?? 0)}.mp4`
  }
  return `${base}_durl_q${sanitizePart(playData.quality ?? 0)}.mp4`
}

/** 用 ffprobe 校验视频文件是否可读且时长有效 */
function probeVideo(file, timeout = 10000) {
  return new Promise(resolve => {
    let output = ""
    let settled = false
    const child = spawn("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", file], { windowsHide: true })
    const finish = value => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      finish(false)
    }, timeout)
    child.stdout.on("data", data => {
      output += data.toString()
    })
    child.stderr.on("data", () => {})
    child.on("error", () => finish(false))
    child.on("exit", code => finish(code === 0 && Number(output.trim()) > 0))
  })
}

async function isValidVideoFile(file) {
  try {
    const stat = await fsp.stat(file)
    if (!stat.isFile() || stat.size < 1024) return false
  } catch {
    return false
  }
  return probeVideo(file)
}

/** 预估下载体积并校验大小上限，用于决定同步等待还是后台下载 */
export function estimateVideoDownload(play, videoInfo, config = {}) {
  const videoConfig = config.video || {}
  const maxSizeMB = clampNumber(videoConfig.maxSizeMB, 50, 5, 200)
  const maxBytes = maxSizeMB * 1024 * 1024
  const duration = Number(videoInfo.pageDuration || videoInfo.duration) || 0
  if (!play?.data) throw new Error("播放数据为空")
  const selection = selectStreams(play.data, duration, maxBytes)
  return { estimatedBytes: selection.estimatedBytes || 0, maxBytes, selection }
}

/** 下载并合并视频；同一实际音视频流使用固定文件名，本地有效文件直接复用 */
async function downloadVideoRaw(play, videoInfo, config = {}) {
  const videoConfig = config.video || {}
  const maxSizeMB = clampNumber(videoConfig.maxSizeMB, 50, 5, 200)
  const maxBytes = maxSizeMB * 1024 * 1024
  const timeout = clampNumber(videoConfig.timeout, 180000, 30000, 600000)
  const token = createToken()
  const created = new Set()
  const duration = Number(videoInfo.pageDuration || videoInfo.duration) || 0
  if (!play?.data) throw new Error("播放数据为空")

  const selection = selectStreams(play.data, duration, maxBytes)
  const fileName = resourceFileName(videoInfo, selection, play.data)
  const finalPath = path.join(videoDir, fileName)
  const sendName = `${sanitizeName(videoInfo.title)}.mp4`

  if (await isValidVideoFile(finalPath)) {
    const stat = await fsp.stat(finalPath)
    return { file: finalPath, name: sendName, size: stat.size, fromCache: true }
  }
  await fsp.rm(finalPath, { force: true }).catch(() => {})
  await fsp.mkdir(videoWorkDir, { recursive: true })

  const outputPath = path.join(videoWorkDir, `${token}.part.mp4`)
  created.add(outputPath)

  try {
    if (selection.type === "dash") {
      const videoPath = path.join(videoWorkDir, `${token}-video.m4s`)
      const audioPath = selection.audioUrls.length ? path.join(videoWorkDir, `${token}-audio.m4s`) : ""
      created.add(videoPath)
      if (audioPath) created.add(audioPath)

      const tasks = [downloadStream(selection.videoUrls, videoPath, { cookie: play.cookie, timeout, maxBytes })]
      if (audioPath) tasks.push(downloadStream(selection.audioUrls, audioPath, { cookie: play.cookie, timeout, maxBytes }))
      const results = await Promise.allSettled(tasks)
      const failed = results.find(result => result.status === "rejected")
      if (failed) throw failed.reason

      await mergeDash(videoPath, audioPath, outputPath, timeout)
    } else {
      const segmentFiles = []
      for (const [index, segment] of selection.segments.entries()) {
        const file = path.join(videoWorkDir, `${token}-part-${index}.mp4`)
        created.add(file)
        segmentFiles.push(file)
        await downloadStream(segment.urls, file, { cookie: play.cookie, timeout, maxBytes })
      }
      await concatDurl(segmentFiles, outputPath, timeout)
    }

    const stat = await fsp.stat(outputPath)
    if (!stat.size) throw new Error("生成的视频文件为空")
    if (stat.size > maxBytes) throw tooLargeError(stat.size, maxBytes)
    if (!(await isValidVideoFile(outputPath))) throw new Error("生成的视频文件未通过校验")

    const inputs = [...created].filter(file => file !== outputPath)
    await Promise.allSettled(inputs.map(file => fsp.rm(file, { force: true })))

    if (await isValidVideoFile(finalPath)) {
      await fsp.rm(outputPath, { force: true }).catch(() => {})
      const finalStat = await fsp.stat(finalPath)
      return { file: finalPath, name: sendName, size: finalStat.size, fromCache: true }
    }

    try {
      await fsp.rename(outputPath, finalPath)
    } catch {
      await fsp.copyFile(outputPath, finalPath)
      await fsp.rm(outputPath, { force: true })
    }
    const finalStat = await fsp.stat(finalPath)
    return { file: finalPath, name: sendName, size: finalStat.size, fromCache: false }
  } catch (err) {
    await Promise.allSettled([...created].map(file => fsp.rm(file, { force: true })))
    throw err
  }
}

const videoPending = new Map()

/** 相同视频的并发下载合并为一次；文件本身由磁盘缓存复用 */
export function downloadVideo(play, videoInfo, config = {}) {
  const quality = clampNumber(config.video?.quality, 80, 16, 127)
  const maxSizeMB = clampNumber(config.video?.maxSizeMB, 50, 5, 200)
  const account = loadAccount()
  const pendingKey = `${videoInfo.bvid}:${videoInfo.cid}:${quality}:${maxSizeMB}:${account?.uid || "anon"}`
  if (videoPending.has(pendingKey)) return videoPending.get(pendingKey)
  const promise = downloadVideoRaw(play, videoInfo, config).finally(() => videoPending.delete(pendingKey))
  videoPending.set(pendingKey, promise)
  return promise
}

export { errorText }
