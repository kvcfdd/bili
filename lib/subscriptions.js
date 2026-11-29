import fs from "node:fs"
import path from "node:path"
import { dataDir } from "./paths.js"

const subscriptionsFile = path.join(dataDir, "subscriptions.json")

function emptyData() {
  return { version: 1, subs: [] }
}

export function subKey(sub) {
  return `${String(sub.selfId || "unknown")}:${sub.targetType}:${String(sub.targetId)}:${String(sub.uid)}`
}

/** 规范化订阅数据，兼容手工编辑或旧数据 */
function normalizeSub(raw) {
  if (!raw || typeof raw !== "object") return null
  const targetType = raw.targetType === "group" || raw.targetType === "private" ? raw.targetType : ""
  const targetId = String(raw.targetId || "")
  const uid = String(raw.uid || "")
  const selfId = String(raw.selfId || raw.botId || "")
  if (!targetType || !targetId || !uid || !selfId) return null
  return {
    key: `${selfId}:${targetType}:${targetId}:${uid}`,
    selfId,
    targetType,
    targetId,
    uid,
    name: String(raw.name || uid),
    face: String(raw.face || ""),
    lastTs: Number(raw.lastTs) || 0,
    lastId: String(raw.lastId || ""),
    lastCheckAt: Number(raw.lastCheckAt) || 0,
    lastPushAt: Number(raw.lastPushAt) || 0,
    addedAt: Number(raw.addedAt) || 0,
    addedBy: String(raw.addedBy || ""),
    seenIds: Array.isArray(raw.seenIds) ? [...new Set(raw.seenIds.map(String).filter(Boolean))].slice(-200) : [],
  }
}

/** 读取动态订阅 */
export function loadSubscriptions() {
  try {
    if (!fs.existsSync(subscriptionsFile)) return emptyData()
    const data = JSON.parse(fs.readFileSync(subscriptionsFile, "utf8"))
    const list = Array.isArray(data?.subs) ? data.subs.map(normalizeSub).filter(Boolean) : []
    const unique = new Map()
    for (const sub of list) unique.set(sub.key, sub)
    return { version: 1, subs: [...unique.values()] }
  } catch (err) {
    logger.error("[bili-plugin] 读取动态订阅失败", err)
    return emptyData()
  }
}

/** 保存动态订阅，先写临时文件再替换 */
export function saveSubscriptions(data) {
  fs.mkdirSync(dataDir, { recursive: true })
  const list = Array.isArray(data?.subs) ? data.subs.map(normalizeSub).filter(Boolean) : []
  const tempFile = path.join(dataDir, `.subscriptions.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`)
  fs.writeFileSync(tempFile, JSON.stringify({ version: 1, subs: list }, null, 2), "utf8")
  try {
    fs.renameSync(tempFile, subscriptionsFile)
  } catch {
    fs.copyFileSync(tempFile, subscriptionsFile)
    fs.rmSync(tempFile, { force: true })
  }
  try {
    fs.chmodSync(subscriptionsFile, 0o600)
  } catch {}
}

/** 当前机器人在当前聊天的订阅 */
export function getChatSubscriptions(data, selfId, targetType, targetId) {
  return data.subs.filter(sub => String(sub.selfId) === String(selfId) && sub.targetType === targetType && String(sub.targetId) === String(targetId))
}

/** 查找当前机器人、当前聊天、指定 UP 的订阅 */
export function findSubscription(data, selfId, targetType, targetId, uid) {
  return data.subs.find(sub => String(sub.selfId) === String(selfId) && sub.targetType === targetType && String(sub.targetId) === String(targetId) && String(sub.uid) === String(uid)) || null
}

/** 添加订阅，重复时返回 false */
export function addSubscription(sub) {
  const data = loadSubscriptions()
  const key = subKey(sub)
  if (data.subs.some(item => item.key === key)) return false
  const normalized = normalizeSub({ ...sub, key })
  if (!normalized) return false
  data.subs.push(normalized)
  saveSubscriptions(data)
  return true
}

/** 删除当前机器人在当前聊天对指定 UP 的订阅，未找到时返回 false */
export function removeSubscription(selfId, targetType, targetId, uid) {
  const data = loadSubscriptions()
  const key = `${String(selfId)}:${targetType}:${String(targetId)}:${String(uid)}`
  const before = data.subs.length
  data.subs = data.subs.filter(sub => sub.key !== key)
  if (data.subs.length === before) return false
  saveSubscriptions(data)
  return true
}

/** 更新单个订阅字段，避免推送任务覆盖期间新增或删除的订阅 */
export function patchSubscription(key, patch) {
  const data = loadSubscriptions()
  const sub = data.subs.find(item => item.key === key)
  if (!sub) return false
  Object.assign(sub, patch)
  saveSubscriptions(data)
  return true
}
