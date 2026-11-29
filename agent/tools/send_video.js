import { getConfig } from "../../lib/config.js"
import { fetchVideoInfo, fetchPlayUrl } from "../../lib/dynamics.js"
import { biliErrorText, errorText } from "../../lib/errors.js"
import { resolveVideoInput, estimateVideoDownload, downloadVideo } from "../../lib/video.js"
import { truncate, formatSize } from "../../lib/format.js"

/** 小于该体积时同步等待下载完成，避免 Agent 回复先于视频 */
const SYNC_MAX_BYTES = 20 * 1024 * 1024

let activeDownloads = 0

async function safeReply(event, message) {
  try {
    if (message && event?.reply) await event.reply(message)
  } catch (err) {
    logger.error("[bili-plugin] 视频工具发送消息失败", err)
  }
}

function videoErrorText(err, maxSizeMB) {
  if (err.code === "TOO_LARGE") {
    const estimated = err.estimatedBytes ? formatSize(err.estimatedBytes) : "未知"
    return `视频过大：预计 ${estimated}，当前上限 ${maxSizeMB} MB。可调大 config/config.yaml 中的 video.maxSizeMB，或换更短的视频。`
  }
  return `视频处理失败：${errorText(err, "下载超时")}`
}

async function sendVideoMessage(event, result) {
  const file = String(result.file).replace(/\\/g, "/")
  await event.reply({ type: "video", data: { file } })
}

async function downloadAndSend(event, video, play, config, maxSizeMB) {
  try {
    const result = await downloadVideo(play, video, config)
    await sendVideoMessage(event, result)
  } catch (err) {
    await safeReply(event, videoErrorText(err, maxSizeMB))
    logger.warn(`[bili-plugin] 视频工具后台下载失败：${errorText(err, "下载超时")}`)
  } finally {
    activeDownloads--
  }
}

export default {
  name: "bili_send_video",
  description: "下载 B 站视频并发送到当前聊天。传 BV/av/链接；小于 20MB 时等待发送完成，较大视频后台发送，失败会在聊天中提示。",
  parameters: {
    type: "object",
    properties: {
      video: { type: "string", description: "BV 号、av 号或 B 站视频链接。" },
    },
    required: ["video"],
  },
  async execute(args, ctx) {
    const event = ctx?.event
    if (!event?.reply || !event?.self_id || !event?.user_id) return { text: "无法获取当前对话上下文。" }

    const target = String(args?.video || "").trim()
    if (!target) return { text: "请提供 BV 号、av 号或 B 站视频链接。" }

    const config = getConfig()
    const maxConcurrent = Math.min(Math.max(Number(config.video?.maxConcurrent) || 1, 1), 3)
    if (activeDownloads >= maxConcurrent) return { text: "当前有视频正在下载，请稍后再试。" }

    const maxSizeMB = Math.min(Math.max(Number(config.video?.maxSizeMB) || 50, 5), 200)
    activeDownloads++
    let handedOff = false
    try {
      const bvid = await resolveVideoInput(target)
      if (!bvid) return { text: "无法识别该视频，请提供有效的 BV 号、av 号或 B 站视频链接。" }

      const info = await fetchVideoInfo(bvid)
      if (!info.ok) {
        if (info.code === -404) return { text: "视频不存在或已删除。" }
        return { text: `获取视频信息失败：${biliErrorText(info.code, info.message, "请稍后重试")}` }
      }
      const video = info.data
      if (!video.cid) return { text: "未获取到视频分 P 信息，无法下载。" }

      const qn = Math.min(Math.max(Number(config.video?.quality) || 80, 16), 127)
      const play = await fetchPlayUrl(video.bvid, video.cid, qn)
      if (!play.ok) return { text: `获取播放地址失败：${biliErrorText(play.code, play.message, "请稍后重试")}` }

      const estimate = estimateVideoDownload(play, video, config)
      if (estimate.estimatedBytes > 0 && estimate.estimatedBytes <= SYNC_MAX_BYTES) {
        const result = await downloadVideo(play, video, config)
        await sendVideoMessage(event, result)
        return { text: `已发送《${truncate(video.title, 60)}》到当前聊天。` }
      }

      void downloadAndSend(event, video, play, config, maxSizeMB)
      handedOff = true
      const size = estimate.estimatedBytes ? `约 ${formatSize(estimate.estimatedBytes)}，` : ""
      return { text: `视频${size}超过 20 MB 或无法预估大小，已转入后台下载，完成后会发送到当前聊天。` }
    } catch (err) {
      return { text: videoErrorText(err, maxSizeMB) }
    } finally {
      if (!handedOff) activeDownloads--
    }
  },
}
