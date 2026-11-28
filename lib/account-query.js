import { fetchUserCard, searchUsers } from "./dynamics.js"
import { formatCount, truncate } from "./format.js"

const MAX_SHOW = 5

export function normalizeAccountQuery(input) {
  return String(input || "")
    .trim()
    .replace(/^uid\s*(?:[:：]\s*)?(?=\d{1,20}\s*$)/i, "")
    .replace(/^[:：]\s*/, "")
    .replace(/\s+/g, " ")
}

function isUidQuery(query) {
  return /^\d{1,20}$/.test(query)
}

export function accountQueryUsage() {
  return ["请提供 B 站昵称或 UID，例如：", "#bili查账号 946974"].join("\n")
}

export function formatUserDetail(user) {
  const name = user.name || "未知"
  const uid = String(user.uid || "")
  const lines = ["【B站账号信息】", `昵称：${name}`, `UID：${uid}`]
  if (user.level) lines.push(`等级：LV${user.level}`)
  if (user.fans !== undefined && user.fans !== null) lines.push(`粉丝：${formatCount(user.fans)}`)
  if (user.likeNum) lines.push(`获赞：${formatCount(user.likeNum)}`)
  if (user.attention) lines.push(`关注：${formatCount(user.attention)}`)
  const videos = Number(user.archiveCount ?? user.videos) || 0
  const articles = Number(user.articleCount) || 0
  if (videos || articles) {
    const works = []
    if (videos) works.push(`${videos} 个视频`)
    if (articles) works.push(`${articles} 篇专栏`)
    lines.push(`投稿：${works.join(" · ")}`)
  }
  if (user.sex && user.sex !== "保密") lines.push(`性别：${user.sex}`)
  if (user.official) lines.push(`认证：${truncate(user.official, 120)}`)
  if (user.nameplate) lines.push(`称号：${truncate(user.nameplate, 60)}`)
  if (user.vip) lines.push(`会员：${truncate(user.vip, 60)}`)
  if (user.sign) lines.push(`签名：${truncate(String(user.sign).replace(/\s+/g, " "), 200)}`)
  lines.push(`主页：https://space.bilibili.com/${uid}`)
  return { text: lines.join("\n"), face: user.face || "" }
}

export function formatSearchList(query, users) {
  const lines = [`搜索「${query}」找到以下账号：`]
  users.slice(0, MAX_SHOW).forEach((user, index) => {
    const parts = [`${index + 1}. ${user.name}（UID ${user.uid}）`]
    if (user.fans) parts.push(`粉丝 ${formatCount(user.fans)}`)
    if (user.level) parts.push(`LV${user.level}`)
    if (user.official) parts.push(truncate(user.official, 30))
    lines.push(parts.join(" · "))
  })
  lines.push("使用对应 UID 可继续查询详细信息。")
  return lines.join("\n")
}

function detailResult(user) {
  const { text, face } = formatUserDetail(user)
  return { ok: true, type: "detail", user, text, face }
}

/** 按昵称或数字 UID 查询账号，返回可直接展示的文本 */
export async function queryAccount(input, options = {}) {
  const query = normalizeAccountQuery(input)
  if (!query) return { ok: false, text: "请提供 B 站昵称或数字 UID。" }
  if (query.length > 50) return { ok: false, text: "查询内容过长，请填写昵称或数字 UID。" }
  if (/bilibili\.com|space\./i.test(query)) return { ok: false, text: "请直接输入昵称或数字 UID，不支持空间链接。" }

  if (isUidQuery(query)) {
    const card = await fetchUserCard(query)
    if (card.ok) return detailResult(card.data)
    if (card.code === -404 || card.code === "EMPTY") return { ok: false, text: `未找到 UID ${query} 对应的 B 站账号。` }
    const hint = card.code === -352 || card.code === -412 ? "可能触发风控，建议稍后重试或先发送 #bili登录。" : "请稍后重试。"
    return { ok: false, text: `查询账号失败：${card.message || card.code}\n${hint}` }
  }

  const limit = Math.min(Math.max(Number(options.limit) || MAX_SHOW, 1), MAX_SHOW)
  const search = await searchUsers(query, limit)
  if (!search.ok) return { ok: false, text: `搜索账号失败：${search.message || search.code}\n可以直接使用 UID 查询。` }
  const users = search.users || []
  if (!users.length) return { ok: false, text: `没有找到昵称「${query}」相关的 B 站账号。` }

  const top = users[0]
  const topExact = top.name.trim().toLowerCase() === query.toLowerCase()
  if (topExact || users.length === 1) {
    const card = await fetchUserCard(top.uid)
    return detailResult(card.ok ? card.data : top)
  }

  return { ok: true, type: "list", users, text: formatSearchList(query, users) }
}
