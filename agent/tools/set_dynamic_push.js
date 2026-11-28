import { canManageChat } from "../../lib/permissions.js"
import { parseBiliUid, addChatSubscription, removeChatSubscription } from "../../lib/dynamic-subscription.js"

export default {
  name: "bili_set_dynamic_push",
  description: "按 UID 开启或关闭当前bot在当前聊天的 B 站动态推送：enabled=true 订阅该 UP，false 取消订阅。UID 可通过 bili_query_account 或 bili_list_dynamic_subs 获取。",
  parameters: {
    type: "object",
    properties: {
      uid: { type: "string", description: "UP 主的 UID。" },
      enabled: { type: "boolean", description: "true 订阅并开启该 UP 的动态推送，false 取消订阅。" },
    },
    required: ["uid", "enabled"],
  },
  async execute(args, ctx) {
    const event = ctx?.event
    if (!event?.self_id || !event?.user_id) return { text: "无法获取当前对话上下文。" }
    if (!canManageChat(event)) return { text: "只有主人或本群管理员可以操作动态推送。" }

    const uid = parseBiliUid(args?.uid)
    if (!uid) return { text: "请提供有效的 UP 主 UID。" }
    if (typeof args?.enabled !== "boolean") return { text: "请提供 enabled 布尔值：true 开启，false 关闭。" }

    const target = event.isGroup ? { type: "group", id: String(event.group_id) } : { type: "private", id: String(event.user_id) }
    const selfId = String(event.self_id)
    const result = args.enabled
      ? await addChatSubscription({ selfId, targetType: target.type, targetId: target.id, uid, addedBy: String(event.user_id || "") })
      : removeChatSubscription({ selfId, targetType: target.type, targetId: target.id, uid })
    if (result.ok) logger.mark(`[bili-plugin] Agent ${args.enabled ? "开启" : "关闭"}动态推送 ${selfId}:${target.type}:${target.id} -> ${uid}`)
    return { text: result.text }
  },
}
