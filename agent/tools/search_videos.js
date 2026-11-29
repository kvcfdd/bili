import { searchVideos } from "../../lib/dynamics.js"
import { biliErrorText } from "../../lib/errors.js"
import { formatCount, truncate } from "../../lib/format.js"

const DEFAULT_LIMIT = 5
const MAX_LIMIT = 10

export default {
  name: "bili_search_videos",
  description: "按关键词搜索 B 站视频，返回标题、UP、播放量、时长、BV 号和链接；发送时调用 bili_send_video。",
  parameters: {
    type: "object",
    properties: {
      keyword: { type: "string", description: "视频标题、UP 主或关键词。" },
      limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT, description: "返回数量，默认 5。" },
    },
    required: ["keyword"],
  },
  async execute(args, ctx) {
    const event = ctx?.event
    if (!event?.self_id || !event?.user_id) return { text: "无法获取当前对话上下文。" }

    const keyword = String(args?.keyword || "")
      .trim()
      .replace(/\s+/g, " ")
    if (!keyword) return { text: "请提供视频搜索关键词。" }
    if (keyword.length > 50) return { text: "搜索关键词过长，请控制在 50 个字符以内。" }

    const limit = Math.min(Math.max(Number(args?.limit) || DEFAULT_LIMIT, 1), MAX_LIMIT)
    const result = await searchVideos(keyword, limit)
    if (!result.ok) return { text: `搜索视频失败：${biliErrorText(result.code, result.message, "请稍后重试")}` }
    if (!result.videos.length) return { text: `没有找到「${keyword}」相关的 B 站视频。` }

    const lines = [`搜索「${keyword}」找到以下 B 站视频：`]
    for (const video of result.videos) {
      const meta = [`UP：${truncate(video.author || "未知", 30)}`]
      if (video.play) meta.push(`播放：${formatCount(video.play)}`)
      if (video.danmaku) meta.push(`弹幕：${formatCount(video.danmaku)}`)
      if (video.duration) meta.push(`时长：${video.duration}`)
      lines.push(`- ${truncate(video.title, 60)}`)
      lines.push(`  ${meta.join(" · ")}`)
      lines.push(`  BV：${video.bvid}`)
      lines.push(`  链接：${video.link}`)
    }
    lines.push("发送时调用 bili_send_video，video 传对应的 BV 号或链接。")
    return { text: lines.join("\n") }
  },
}
