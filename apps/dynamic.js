import { getConfig } from "../lib/config.js"
import { loadSubscriptions } from "../lib/subscriptions.js"
import { runDynamicPush, formatPushStats } from "../lib/push.js"
import { canManageChat } from "../lib/permissions.js"
import { parseBiliUid, addChatSubscription, removeChatSubscription, listChatSubscriptions } from "../lib/dynamic-subscription.js"

const RE_LIST_ALL = /^#(?:bili|B站)\s*(?:全部|所有)\s*订阅(?:列表)?$/i
const RE_LIST = /^#(?:bili|B站)\s*订阅列表$/i
const RE_SUBSCRIBE = /^#(?:bili|B站)\s*添加\s*订阅\s*(.*)$/i
const RE_UNSUBSCRIBE = /^#(?:bili|B站)\s*(?:取消|删除)\s*订阅\s*(.*)$/i
const RE_CHECK = /^#(?:bili|B站)\s*(?:检查|刷新|立即检查)(?:动态|订阅)?$/i

function normalizeCron(value) {
  const text = String(value || "").trim()
  const parts = text.split(/\s+/).filter(Boolean)
  if ((parts.length === 5 || parts.length === 6) && /^[\d*/,\-\s]+$/.test(text)) return text
  if (text) logger.warn(`[bili-plugin] push.cron 格式无效：${text}，已使用默认值 */15 * * * *`)
  return "*/15 * * * *"
}

async function scheduledPush() {
  try {
    await runDynamicPush()
  } catch (err) {
    logger.error("[bili-plugin] 定时动态检查异常", err)
  }
}

function currentTarget(e) {
  return {
    selfId: String(e.self_id || ""),
    type: e.isGroup ? "group" : "private",
    id: String(e.isGroup ? e.group_id : e.user_id),
  }
}

async function ensureManage(e) {
  if (canManageChat(e)) return true
  await e.reply("只有主人或本群管理员可以管理动态订阅")
  return false
}

function subscribeUsage() {
  return ["请提供 UP 主的数字 UID，例如：", "#bili添加订阅 946974"].join("\n")
}

function unsubscribeUsage() {
  return ["请提供要取消订阅的 UP 主数字 UID，例如：", "#bili取消订阅 946974"].join("\n")
}

function uidError(input, usage) {
  const tip = /bilibili\.com|space\./i.test(String(input || "")) ? "不再支持空间链接，请直接填写数字 UID。" : "无法识别 UID，仅支持数字 UID。"
  return `${tip}\n${usage}`
}

export class BiliDynamic extends plugin {
  constructor() {
    const config = getConfig()
    const push = config.push || {}
    const enabled = !(push.enable === false || push.enable === 0 || ["0", "false", "off"].includes(String(push.enable).trim().toLowerCase()))
    const task = enabled ? [{ name: "bili动态推送", cron: normalizeCron(push.cron), fnc: scheduledPush, log: false }] : []
    super({
      name: "bili-动态推送",
      dsc: "B站UP主动态订阅与推送",
      event: "message",
      priority: 5000,
      task,
      rule: [
        { reg: RE_LIST_ALL, fnc: "listAll", permission: "master" },
        { reg: RE_LIST, fnc: "list" },
        { reg: RE_SUBSCRIBE, fnc: "subscribe" },
        { reg: RE_UNSUBSCRIBE, fnc: "unsubscribe" },
        { reg: RE_CHECK, fnc: "check", permission: "master" },
      ],
    })
  }

  /** 订阅当前聊天到指定 UP */
  async subscribe(e) {
    if (!(await ensureManage(e))) return
    const input = RE_SUBSCRIBE.exec(e.msg)?.[1] || ""
    if (!input.trim()) {
      await e.reply(subscribeUsage())
      return
    }
    const uid = parseBiliUid(input)
    if (!uid) {
      await e.reply(uidError(input, subscribeUsage()))
      return
    }

    const target = currentTarget(e)
    const result = await addChatSubscription({
      selfId: target.selfId,
      targetType: target.type,
      targetId: target.id,
      uid,
      addedBy: String(e.user_id || ""),
    })
    await e.reply(result.text)
    if (result.ok) logger.mark(`[bili-plugin] 新增动态订阅 ${target.selfId}:${target.type}:${target.id} <- ${result.name}(${uid})`)
  }

  /** 取消当前聊天对指定 UP 的订阅 */
  async unsubscribe(e) {
    if (!(await ensureManage(e))) return
    const input = RE_UNSUBSCRIBE.exec(e.msg)?.[1] || ""
    if (!input.trim()) {
      await e.reply(unsubscribeUsage())
      return
    }
    const uid = parseBiliUid(input)
    if (!uid) {
      await e.reply(uidError(input, unsubscribeUsage()))
      return
    }

    const target = currentTarget(e)
    const result = removeChatSubscription({ selfId: target.selfId, targetType: target.type, targetId: target.id, uid })
    await e.reply(result.text)
    if (result.ok) logger.mark(`[bili-plugin] 删除动态订阅 ${target.selfId}:${target.type}:${target.id} -> ${uid}`)
  }

  /** 当前聊天的订阅列表 */
  async list(e) {
    const target = currentTarget(e)
    const result = listChatSubscriptions(target.selfId, target.type, target.id)
    if (!result.subs.length) {
      await e.reply(`${result.text}\n发送 #bili添加订阅 <UID> 添加订阅。`)
      return
    }
    await e.reply(result.text)
  }

  /** 全部订阅，仅主人 */
  async listAll(e) {
    const data = loadSubscriptions()
    if (!data.subs.length) {
      await e.reply("当前没有任何动态订阅")
      return
    }
    const groups = new Map()
    for (const sub of data.subs) {
      const key = `${sub.selfId}:${sub.targetType}:${sub.targetId}`
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(sub)
    }
    const lines = [`全部动态订阅（${data.subs.length} 条）：`]
    for (const [key, subs] of groups) {
      const [botId, type, id] = key.split(":")
      lines.push(`[Bot ${botId} / ${type === "group" ? "群" : "私聊"} ${id}]`)
      for (const sub of subs) lines.push(`  ${sub.name || sub.uid}（UID ${sub.uid}）`)
    }
    if (lines.length > 100) {
      const rest = lines.length - 100
      lines.length = 100
      lines.push(`……还有 ${rest} 行未显示`)
    }
    await e.reply(lines.join("\n"))
  }

  /** 立即检查一次动态，仅主人 */
  async check(e) {
    const data = loadSubscriptions()
    if (!data.subs.length) {
      await e.reply("当前没有任何动态订阅")
      return
    }
    await e.reply("开始检查动态，请稍候...")
    try {
      const stats = await runDynamicPush({ manual: true })
      await e.reply(formatPushStats(stats))
    } catch (err) {
      logger.error("[bili-plugin] 手动检查动态失败", err)
      await e.reply(`检查动态失败：${String(err.message || err).slice(0, 120)}`)
    }
  }
}
