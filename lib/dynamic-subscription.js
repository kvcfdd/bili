import { getConfig } from "./config.js"
import { loadAccount } from "./account.js"
import { fetchUserCard, fetchDynamics, parseDynamicItem } from "./dynamics.js"
import { loadSubscriptions, addSubscription, removeSubscription, getChatSubscriptions, findSubscription } from "./subscriptions.js"
import { biliErrorText } from "./errors.js"

export function parseBiliUid(input) {
  const text = String(input || "").trim()
  if (!text) return ""
  const cleaned = text.replace(/^(?:uid|up主|up)\s*[:：]?\s*/i, "").replace(/^[:：]\s*/, "")
  return /^\d{1,20}$/.test(cleaned) ? cleaned : ""
}

function maxSubscriptions() {
  return Math.min(Math.max(Number(getConfig().push?.maxSubscriptionsPerChat) || 30, 1), 200)
}

export function formatSubscriptionList(subs) {
  if (!subs.length) return "当前聊天还没有订阅任何 UP。"
  const lines = [`当前聊天动态订阅（${subs.length}）：`]
  subs.forEach((sub, index) => lines.push(`${index + 1}. ${sub.name || sub.uid}（UID ${sub.uid}）`))
  return lines.join("\n")
}

export function listChatSubscriptions(selfId, targetType, targetId) {
  const subs = getChatSubscriptions(loadSubscriptions(), selfId, targetType, targetId)
  return { subs, text: formatSubscriptionList(subs) }
}

/**
 * 给当前机器人在当前聊天添加指定 UP 的动态推送订阅。
 * 自动校验 UID、数量上限、重复订阅，并以最新动态作为基线。
 */
export async function addChatSubscription({ selfId, targetType, targetId, uid, addedBy = "" }) {
  const parsed = parseBiliUid(uid)
  if (!parsed) return { ok: false, code: "INVALID", text: "请提供有效的 UP 主数字 UID。" }
  if (!selfId) return { ok: false, code: "NO_BOT", text: "无法获取当前机器人账号。" }

  const data = loadSubscriptions()
  const chatSubs = getChatSubscriptions(data, selfId, targetType, targetId)
  const limit = maxSubscriptions()
  if (chatSubs.length >= limit) return { ok: false, code: "LIMIT", text: `当前聊天订阅数量已达上限（${limit} 个），请先取消部分订阅。` }

  const existing = chatSubs.find(sub => String(sub.uid) === parsed)
  if (existing) return { ok: false, code: "DUPLICATE", text: `当前聊天已经订阅了 ${existing.name || parsed}（UID ${parsed}）` }

  const [cardResult, feedResult] = await Promise.allSettled([fetchUserCard(parsed), fetchDynamics(parsed)])
  const card = cardResult.status === "fulfilled" ? cardResult.value : { ok: false, code: "NETWORK", message: "账号信息请求异常" }
  const feed = feedResult.status === "fulfilled" ? feedResult.value : { ok: false, code: "NETWORK", message: "动态列表请求异常" }

  if (!card.ok && card.code === -404) return { ok: false, code: "NOT_FOUND", text: `未找到该 UP 主（UID ${parsed}），请检查 UID 是否正确。` }

  const items = (feed.ok ? feed.items || [] : []).map(item => parseDynamicItem(item)).filter(Boolean)
  const latest = items.reduce((newest, item) => (!newest || item.author.pubTs > newest.author.pubTs ? item : newest), null)
  const name = String(card.ok ? card.data.name : latest?.author?.name || "") || parsed
  const face = String(card.ok ? card.data.face : latest?.author?.face || "")
  const cardError = card.ok ? "" : biliErrorText(card.code, card.message)
  const feedError = feed.ok ? "" : biliErrorText(feed.code, feed.message)
  if (!card.ok && !feed.ok) return { ok: false, code: "FETCH", text: `暂时无法查询该 UP：${cardError} / ${feedError}\n请稍后重试。` }

  const now = Math.floor(Date.now() / 1000)
  const lastTs = latest?.author?.pubTs || now - 1
  let added = false
  try {
    added = addSubscription({
      selfId: String(selfId),
      targetType,
      targetId,
      uid: parsed,
      name,
      face,
      lastTs,
      lastId: latest?.id || "",
      addedAt: now,
      addedBy: String(addedBy || ""),
      seenIds: items.map(item => item.id).filter(Boolean).slice(0, 200),
    })
  } catch (err) {
    logger.error("[bili-plugin] 保存动态订阅失败", err)
    return { ok: false, code: "SAVE", text: "保存订阅失败，请检查日志或稍后重试。" }
  }
  if (!added) return { ok: false, code: "DUPLICATE", text: `当前聊天已经订阅了该 UP（UID ${parsed}）` }

  const lines = [`已订阅：${name}（UID ${parsed}）`, "将从之后发布的新动态开始推送，不会补推历史动态。"]
  if (!feed.ok) lines.push(`注意：暂时无法读取动态列表（${feedError}），后续检查会继续尝试。`)
  else if (!items.length) lines.push("当前没有获取到可见动态（可能是该账号暂无动态或接口风控），后续检查会继续尝试。")
  if (!card.ok) lines.push(`账号信息获取失败：${cardError}`)
  const account = loadAccount()
  const loggedIn = account && (!account.sessdataExpiresAt || account.sessdataExpiresAt > Date.now())
  if (!loggedIn) lines.push("提示：当前未登录 B 站，建议先 #bili登录，以减少风控概率。")

  return { ok: true, code: 0, uid: parsed, name, text: lines.join("\n") }
}

/** 取消当前机器人在当前聊天对指定 UP 的动态推送订阅 */
export function removeChatSubscription({ selfId, targetType, targetId, uid }) {
  const parsed = parseBiliUid(uid)
  if (!parsed) return { ok: false, code: "INVALID", text: "请提供有效的 UP 主数字 UID。" }
  if (!selfId) return { ok: false, code: "NO_BOT", text: "无法获取当前机器人账号。" }

  const existing = findSubscription(loadSubscriptions(), selfId, targetType, targetId, parsed)
  if (!existing) return { ok: false, code: "NOT_FOUND", text: `当前聊天没有订阅 UID ${parsed} 的动态` }
  try {
    removeSubscription(selfId, targetType, targetId, parsed)
  } catch (err) {
    logger.error("[bili-plugin] 删除动态订阅失败", err)
    return { ok: false, code: "SAVE", text: "取消订阅失败，请检查日志或稍后重试。" }
  }
  return { ok: true, code: 0, uid: parsed, text: `已取消订阅：${existing.name || parsed}（UID ${parsed}）` }
}
