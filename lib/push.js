import { getConfig } from "./config.js"
import { loadSubscriptions, patchSubscription } from "./subscriptions.js"
import { fetchDynamics, parseDynamicItem, formatDynamic } from "./dynamics.js"

/** 多条动态合并转发前的提示语 */
const LEAD_TEXT = "有新的B站动态啦~"

let running = false

function clampNumber(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(Math.max(number, min), max)
}

function sleep(ms) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function randomDelay(min, max) {
  return sleep(Math.floor(min + Math.random() * Math.max(1, max - min + 1)))
}

function errorText(err) {
  if (!err) return "未知错误"
  if (err.name === "TimeoutError" || err.name === "AbortError") return "请求超时"
  return String(err.message || err).slice(0, 120)
}

/** 按订阅记录选择发送目标 */
function getTarget(sub) {
  const bot = (sub.selfId && Bot?.[sub.selfId]) || Bot
  return sub.targetType === "group" ? bot.pickGroup(sub.targetId) : bot.pickFriend(sub.targetId)
}

/** 单条动态的普通消息内容 */
function buildDynamicMessage(dynamic, config) {
  const { text, images } = formatDynamic(dynamic, config)
  return [text, ...images.map(url => segment.image(url))]
}

/** 多条动态的合并转发内容，一个动态一个节点 */
function buildForwardMessage(dynamics, config) {
  const nodes = dynamics.map(dynamic => ({
    nickname: dynamic.author.name || "B站动态推送",
    message: buildDynamicMessage(dynamic, config),
  }))
  return Bot.makeForwardMsg(nodes)
}

/**
 * 向一个聊天发送本轮动态：
 * - 1 条：普通消息
 * - 多条：先发提示语，再发合并转发
 * - 合并转发失败时退回逐条发送
 */
async function sendBatch(sub, dynamics, config) {
  const target = getTarget(sub)
  if (dynamics.length === 1) {
    await target.sendMsg(buildDynamicMessage(dynamics[0], config))
    return { sent: 1, failed: 0 }
  }

  try {
    await target.sendMsg(LEAD_TEXT)
  } catch (err) {
    logger.warn("[bili-plugin] 发送新动态提示失败", err)
  }

  try {
    await target.sendMsg(buildForwardMessage(dynamics, config))
    return { sent: dynamics.length, failed: 0 }
  } catch (err) {
    logger.warn("[bili-plugin] 合并转发失败，改为逐条发送", err)
  }

  let sent = 0
  for (const dynamic of dynamics) {
    try {
      await target.sendMsg(buildDynamicMessage(dynamic, config))
      sent++
    } catch (err) {
      logger.error("[bili-plugin] 逐条补发动态失败", err)
    }
  }
  return { sent, failed: dynamics.length - sent }
}

/**
 * 执行一轮动态检查。manual 仅用于调用方区分手动触发，不改变推送逻辑。
 */
export async function runDynamicPush({ manual = false } = {}) {
  if (running) return { skipped: true, message: "动态检查正在进行中，请稍后再试" }
  running = true
  if (manual) logger.debug("[bili-plugin] 手动触发动态检查")

  const stats = { empty: false, checked: 0, sent: 0, fetchFailed: 0, sendFailed: 0, emptyFetches: 0, errors: [] }
  try {
    const config = getConfig()
    const data = loadSubscriptions()
    if (!data.subs.length) return { ...stats, empty: true }

    const byUid = new Map()
    for (const sub of data.subs) {
      const uid = String(sub.uid)
      if (!byUid.has(uid)) byUid.set(uid, [])
      byUid.get(uid).push(sub)
    }

    const push = config.push || {}
    const maxAge = clampNumber(push.maxAge, 21600, 300, 604800)
    const maxPerCheck = clampNumber(push.maxPerCheck, 3, 1, 10)
    const delayMin = clampNumber(push.requestDelayMin, 2000, 0, 60000)
    const delayMax = Math.max(delayMin, clampNumber(push.requestDelayMax, 5000, 0, 60000))
    const now = Math.floor(Date.now() / 1000)
    const pending = new Map()
    let index = 0

    for (const [uid, uidSubs] of byUid) {
      if (index++ > 0) await randomDelay(delayMin, delayMax)

      const result = await fetchDynamics(uid)
      if (!result.ok) {
        stats.fetchFailed++
        stats.errors.push(`${uid}: ${result.message || result.code || "获取失败"}`)
        logger.warn(`[bili-plugin] 获取 UP ${uid} 动态失败：${result.message || result.code}`)
        continue
      }

      if (result.empty) stats.emptyFetches++
      const items = (result.items || []).map(item => parseDynamicItem(item)).filter(Boolean)
      const latest = items.reduce((newest, item) => (!newest || item.author.pubTs > newest.author.pubTs ? item : newest), null)
      const name = latest?.author?.name || ""
      const face = latest?.author?.face || ""
      stats.checked++

      if (!items.length) {
        for (const sub of uidSubs) {
          try {
            patchSubscription(sub.key, { lastCheckAt: now })
          } catch (err) {
            logger.error("[bili-plugin] 更新订阅检查时间失败", err)
          }
        }
        continue
      }

      for (const sub of uidSubs) {
        const lastTs = Number(sub.lastTs) || 0
        let newItems = items.filter(item => item.author.pubTs > lastTs && now - item.author.pubTs <= maxAge).sort((a, b) => a.author.pubTs - b.author.pubTs)
        const totalNew = newItems.length
        if (newItems.length > maxPerCheck) newItems = newItems.slice(-maxPerCheck)

        if (newItems.length) {
          const targetKey = `${sub.targetType}:${sub.targetId}`
          if (!pending.has(targetKey)) pending.set(targetKey, { sub, entries: [] })
          const batch = pending.get(targetKey)
          for (const item of newItems) batch.entries.push({ dynamic: item, subKey: sub.key })
        }

        const patch = { lastCheckAt: now }
        if (latest && latest.author.pubTs > lastTs) {
          patch.lastTs = latest.author.pubTs
          patch.lastId = latest.id
        }
        if (name && sub.name !== name) patch.name = name
        if (face && sub.face !== face) patch.face = face
        try {
          patchSubscription(sub.key, patch)
        } catch (err) {
          logger.error("[bili-plugin] 更新订阅状态失败", err)
        }

        if (totalNew > newItems.length) logger.warn(`[bili-plugin] UP ${uid} 有 ${totalNew} 条新动态，单次仅推送最近 ${newItems.length} 条`)
      }
    }

    for (const [targetKey, batch] of pending) {
      const dynamics = batch.entries.map(entry => entry.dynamic)
      if (!dynamics.length) continue
      try {
        const result = await sendBatch(batch.sub, dynamics, config)
        stats.sent += result.sent
        if (result.failed) {
          stats.sendFailed += result.failed
          stats.errors.push(`${targetKey}: ${result.failed} 条补发失败`)
        }
        if (result.sent > 0) {
          logger.mark(`[bili-plugin] 动态推送成功：${targetKey} <- ${result.sent} 条`)
          for (const subKey of new Set(batch.entries.map(entry => entry.subKey))) {
            try {
              patchSubscription(subKey, { lastPushAt: now })
            } catch (err) {
              logger.error("[bili-plugin] 更新推送时间失败", err)
            }
          }
        }
      } catch (err) {
        stats.sendFailed += dynamics.length
        stats.errors.push(`${targetKey}: ${errorText(err)}`)
        logger.error(`[bili-plugin] 推送动态失败：${targetKey}`, err)
      }
    }

    if (stats.sent || stats.fetchFailed || stats.sendFailed) logger.mark(`[bili-plugin] 动态检查完成：检查 ${stats.checked} 个 UP，推送 ${stats.sent} 条，获取失败 ${stats.fetchFailed} 个，发送失败 ${stats.sendFailed} 条`)
    else logger.debug(`[bili-plugin] 动态检查完成：无新动态（检查 ${stats.checked} 个 UP）`)
    return stats
  } finally {
    running = false
    if (stats.errors.length > 10) stats.errors = stats.errors.slice(0, 10)
  }
}

/** 手动检查结果的文字摘要 */
export function formatPushStats(stats) {
  if (!stats) return "动态检查完成"
  if (stats.skipped) return stats.message || "动态检查正在进行中，请稍后再试"
  if (stats.empty) return "当前没有任何动态订阅"
  const lines = [`动态检查完成：检查 ${stats.checked} 个 UP，推送 ${stats.sent} 条`]
  if (stats.emptyFetches) lines.push(`空结果：${stats.emptyFetches} 个 UP（可能触发风控，稍后重试）`)
  if (stats.fetchFailed) lines.push(`获取失败：${stats.fetchFailed} 个 UP`)
  if (stats.sendFailed) lines.push(`发送失败：${stats.sendFailed} 条`)
  if (stats.errors?.length) lines.push(`最近错误：${stats.errors.slice(0, 3).join("；")}`)
  return lines.join("\n")
}
