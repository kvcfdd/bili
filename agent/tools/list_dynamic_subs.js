import { listChatSubscriptions } from "../../lib/dynamic-subscription.js"

export default {
  name: "bili_list_dynamic_subs",
  description: "列出当前bot在当前聊天已订阅的 B 站 UP 动态推送，返回 UP 名称和 UID；用于判断开启或关闭哪个 UP 的推送。",
  parameters: {
    type: "object",
    properties: {},
  },
  async execute(args, ctx) {
    const event = ctx?.event
    if (!event?.self_id || !event?.user_id) return { text: "无法获取当前对话上下文。" }

    const target = event.isGroup ? { type: "group", id: String(event.group_id) } : { type: "private", id: String(event.user_id) }
    const result = listChatSubscriptions(String(event.self_id), target.type, target.id)
    return { text: result.subs.length ? result.text : "当前聊天没有订阅任何 UP 的动态推送。" }
  },
}
