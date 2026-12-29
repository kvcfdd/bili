import { getConfig } from "./config.js"
import { loadSubscriptions, patchSubscription } from "./subscriptions.js"
import { fetchDynamics, parseDynamicItem, formatDynamic } from "./dynamics.js"
import { resolveDynamicImages } from "./image-grid.js"
import { getOnlineBot } from "./bot-status.js"
import { biliErrorText } from "./errors.js"

/** 多条动态合并转发前的提示语 */
const LEAD_TEXT = "有新的B站动态啦~"

let running = false
let lastRun = null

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

/** 按订阅记录选择发送目标；Bot 不在线时返回 null */
function getTarget(sub) {
  const bot = getOnlineBot(sub.selfId)
  if (!bot) return null
  return sub.targetType === "group" ? bot.pickGroup(sub.targetId) : bot.pickFriend(sub.targetId)
}

/** 同一轮的合并转发、逐条补发和不同聊天复用已拼好的图片。 */
async function buildDynamicMessage(dynamic, config, mediaCache) {
  let { text, images } = formatDynamic(dynamic, config)
  if (dynamic.imageCount === 9 && images.length) {
    if (!mediaCache.has(dynamic.id)) mediaCache.set(dynamic.id, await resolveDynamicImages(dynamic, config))
    images = mediaCache.get(dynamic.id)
  }
  return [text, ...images.map(item => segment.image(item))]
}

/** OneBot 可能正常返回失败回包，发送失败时不能推进订阅游标。 */
async function sendMessage(target, message) {
  const result = await target.sendMsg(message)
  if (result === false || result?.status === "failed" || (result?.status !== "async" && result?.retcode != null && Number(result.retcode) !== 0)) {
    throw new Error(result?.wording || result?.message || "发送动态失败")
  }
}

/**
 * 向一个聊天发送本轮动态：
 * - 1 条：普通消息
 * - 多条：先发提示语，再发合并转发
 * - 合并转发失败时退回逐条发送
 * 返回实际发送成功的 dynamic.id，供调用方只推进已发送部分的游标。
 */
async function sendBatch(sub, dynamics, config, mediaCache) {
  const target = getTarget(sub)
  if (!target) return { sent: 0, failed: dynamics.length, sentIds: [], offline: true }

  if (dynamics.length > 1) {
    try {
      // 每次只处理一条动态的原图，避免整个聊天的图片同时下载、解码。
      const nodes = []
      for (const dynamic of dynamics) {
        const message = await buildDynamicMessage(dynamic, config, mediaCache)
        nodes.push({ nickname: dynamic.author.name || "B站动态推送", message })
      }
      await sendMessage(target, LEAD_TEXT).catch(err => logger.warn("[bili-plugin] 发送新动态提示失败", err))
      await sendMessage(target, Bot.makeForwardMsg(nodes))
      return { sent: dynamics.length, failed: 0, sentIds: dynamics.map(item => item.id), offline: false }
    } catch (err) {
      logger.warn("[bili-plugin] 合并转发失败，改为逐条发送", err)
    }
  }

  const sentIds = []
  for (const dynamic of dynamics) {
    try {
      const message = await buildDynamicMessage(dynamic, config, mediaCache)
      await sendMessage(target, message)
      sentIds.push(dynamic.id)
    } catch (err) {
      logger.error("[bili-plugin] 发送动态失败", err)
    }
  }
  return { sent: sentIds.length, failed: dynamics.length - sentIds.length, sentIds, offline: false }
}

/**
 * 执行一轮动态检查。manual 仅用于调用方区分手动触发，不改变推送逻辑。
 * 离线 Bot 的订阅会保留游标，等对应 Bot 上线后再补推。
 */
export async function runDynamicPush({ manual = false } = {}) {
  if (running) return { skipped: true, message: "动态检查正在进行中，请稍后再试" }
  running = true
  if (manual) logger.debug("[bili-plugin] 手动触发动态检查")

  const stats = { empty: false, checked: 0, sent: 0, fetchFailed: 0, sendFailed: 0, emptyFetches: 0, offline: 0, errors: [] }
  try {
    const config = getConfig()
    const data = loadSubscriptions()
    if (!data.subs.length) {
      stats.empty = true
      return stats
    }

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
    const mediaCache = new Map()
    let index = 0

    for (const [uid, uidSubs] of byUid) {
      // 只处理订阅 Bot 在线的记录；离线记录保持原游标，等上线后补推
      const onlineSubs = uidSubs.filter(sub => getOnlineBot(sub.selfId))
      const offlineCount = uidSubs.length - onlineSubs.length
      if (offlineCount) stats.offline += offlineCount
      if (!onlineSubs.length) continue

      if (index++ > 0) await randomDelay(delayMin, delayMax)

      const result = await fetchDynamics(uid)
      if (!result.ok) {
        stats.fetchFailed++
        const message = biliErrorText(result.code, result.message, "获取失败")
        stats.errors.push(`${uid}: ${message}`)
        logger.warn(`[bili-plugin] 获取 UP ${uid} 动态失败：${message}`)
        continue
      }

      if (result.empty) stats.emptyFetches++
      const items = (result.items || []).map(item => parseDynamicItem(item)).filter(Boolean)
      const latest = items.reduce((newest, item) => (!newest || item.author.pubTs > newest.author.pubTs ? item : newest), null)
      const name = latest?.author?.name || ""
      const face = latest?.author?.face || ""
      stats.checked++

      if (!items.length) {
        for (const sub of onlineSubs) {
          try {
            patchSubscription(sub.key, { lastCheckAt: now })
          } catch (err) {
            logger.error("[bili-plugin] 更新订阅检查时间失败", err)
          }
        }
        continue
      }

      for (const sub of onlineSubs) {
        const lastTs = Number(sub.lastTs) || 0
        const seen = new Set(sub.seenIds || [])
        let newItems = items.filter(item => item.author.pubTs > lastTs && !seen.has(item.id) && now - item.author.pubTs <= maxAge).sort((a, b) => a.author.pubTs - b.author.pubTs)
        const totalNew = newItems.length
        if (newItems.length > maxPerCheck) newItems = newItems.slice(-maxPerCheck)

        if (newItems.length) {
          const targetKey = `${sub.selfId}:${sub.targetType}:${sub.targetId}`
          if (!pending.has(targetKey)) pending.set(targetKey, { sub, entries: [], overflowSubs: new Set(), latestBySub: new Map() })
          const batch = pending.get(targetKey)
          batch.latestBySub.set(sub.key, latest)
          for (const item of newItems) batch.entries.push({ dynamic: item, subKey: sub.key })
          if (totalNew > newItems.length) {
            batch.overflowSubs.add(sub.key)
            logger.warn(`[bili-plugin] UP ${uid} 有 ${totalNew} 条新动态，本轮先推送最近 ${newItems.length} 条，其余等待下一轮`)
          }
        }

        const patch = { lastCheckAt: now }
        if (name && sub.name !== name) patch.name = name
        if (face && sub.face !== face) patch.face = face
        try {
          patchSubscription(sub.key, patch)
        } catch (err) {
          logger.error("[bili-plugin] 更新订阅状态失败", err)
        }
      }
    }

    for (const [targetKey, batch] of pending) {
      const dynamics = batch.entries.map(entry => entry.dynamic)
      if (!dynamics.length) continue
      const result = await sendBatch(batch.sub, dynamics, config, mediaCache)

      if (result.offline) {
        stats.offline += new Set(batch.entries.map(entry => entry.subKey)).size
        stats.errors.push(`${targetKey}: 订阅 Bot 不在线，等待上线`)
        logger.debug(`[bili-plugin] 订阅 Bot ${batch.sub.selfId} 不在线，动态等待上线后推送：${targetKey}`)
        continue
      }

      stats.sent += result.sent
      stats.sendFailed += result.failed
      if (result.failed) stats.errors.push(`${targetKey}: ${result.failed} 条发送失败`)
      if (result.sent > 0) logger.mark(`[bili-plugin] 动态推送成功：${targetKey} <- ${result.sent} 条`)
      if (!result.sentIds.length) continue

      const sentSet = new Set(result.sentIds)
      const bySub = new Map()
      for (const entry of batch.entries) {
        if (!bySub.has(entry.subKey)) bySub.set(entry.subKey, [])
        bySub.get(entry.subKey).push(entry)
      }

      const currentData = loadSubscriptions()
      for (const [subKey, entries] of bySub) {
        const sentEntries = entries.filter(entry => sentSet.has(entry.dynamic.id))
        if (!sentEntries.length) continue
        const current = currentData.subs.find(item => item.key === subKey)
        if (!current) continue

        const seenIds = new Set(current.seenIds || [])
        for (const entry of sentEntries) seenIds.add(entry.dynamic.id)
        const patch = { lastCheckAt: now, lastPushAt: now, seenIds: [...seenIds].slice(-200) }

        // 只有本轮该订阅的所有候选都发出去、且没有被 maxPerCheck 截断时，才推进 lastTs
        const allQueuedSent = sentEntries.length === entries.length && !batch.overflowSubs.has(subKey)
        if (allQueuedSent) {
          const subLatest = batch.latestBySub?.get(subKey)
          const latestEntryTs = entries.reduce((max, entry) => Math.max(max, entry.dynamic.author.pubTs), 0)
          patch.lastTs = Math.max(Number(current.lastTs) || 0, Number(subLatest?.author?.pubTs) || 0, latestEntryTs)
          if (subLatest?.id) patch.lastId = subLatest.id
        }

        try {
          patchSubscription(subKey, patch)
        } catch (err) {
          logger.error("[bili-plugin] 更新推送状态失败", err)
        }
      }
    }

    if (stats.sent || stats.fetchFailed || stats.sendFailed || stats.offline) logger.mark(`[bili-plugin] 动态检查完成：检查 ${stats.checked} 个 UP，推送 ${stats.sent} 条，获取失败 ${stats.fetchFailed} 个，发送失败 ${stats.sendFailed} 条，离线等待 ${stats.offline} 个订阅`)
    else logger.debug(`[bili-plugin] 动态检查完成：无新动态（检查 ${stats.checked} 个 UP）`)
    return stats
  } finally {
    running = false
    if (stats.errors.length > 10) stats.errors = stats.errors.slice(0, 10)
    lastRun = { at: Date.now(), stats }
  }
}

/** 最近一次动态检查结果，供 #bili自检 使用 */
export function getLastPushRun() {
  return lastRun
}

/** 手动检查结果的文字摘要 */
export function formatPushStats(stats) {
  if (!stats) return "动态检查完成"
  if (stats.skipped) return stats.message || "动态检查正在进行中，请稍后再试"
  if (stats.empty) return "当前没有任何动态订阅"
  const lines = [`动态检查完成：检查 ${stats.checked} 个 UP，推送 ${stats.sent} 条`]
  if (stats.offline) lines.push(`等待上线：${stats.offline} 个订阅（对应 Bot 不在线，上线后在 maxAge 范围内补推）`)
  if (stats.emptyFetches) lines.push(`空结果：${stats.emptyFetches} 个 UP（可能触发风控，稍后重试）`)
  if (stats.fetchFailed) lines.push(`获取失败：${stats.fetchFailed} 个 UP`)
  if (stats.sendFailed) lines.push(`发送失败：${stats.sendFailed} 条`)
  if (stats.errors?.length) lines.push(`最近错误：${stats.errors.slice(0, 3).join("；")}`)
  return lines.join("\n")
}
