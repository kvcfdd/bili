import { createHash } from "node:crypto"
import { BILI_URL, DEFAULT_USER_AGENT } from "./constants.js"
import { getConfig, getPushImageLimit } from "./config.js"
import { loadAccount, cookieString } from "./account.js"
import { refreshAccountIfNeeded } from "./account-refresh.js"
import { errorText, isBiliLoginError, isBiliRiskError } from "./errors.js"
import { createTtlCache } from "./ttl-cache.js"

/** WBI 签名用的字符重排表 */
const MIXIN_KEY_ENC_TAB = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52]

/** 动态列表接口的固定参数 */
const DYNAMIC_FEATURES = "itemOpusStyle,listOnlyfans,opusBigCover,onlyfansVote"
const DM_PARAMS = {
  dm_img_list: "[]",
  dm_img_str: "V2ViR0wgMS",
  dm_cover_img_str: "QU5HTEUgKEludGVsLCBJbnRlbChSKSBIRCBHcmFwaGljcyBEaXJlY3QzRDExIHZzXzVfMCBwc181XzApLCBvciBzaW1pbGFyR29vZ2xlIEluYy4gKEludGVsKQ",
  dm_img_inter: "{ds:[],wh:[0,0,0],of:[0,0,0]}",
}

const TEMP_COOKIE_TTL = 6 * 60 * 60 * 1000
const WBI_KEY_TTL = 60 * 60 * 1000

let tempCookieCache = null
let wbiKeyCache = null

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

function md5(text) {
  return createHash("md5").update(text).digest("hex")
}

function baseHeaders() {
  return {
    "User-Agent": DEFAULT_USER_AGENT,
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "zh-CN,zh;q=0.9",
    Referer: "https://www.bilibili.com/",
    Origin: "https://www.bilibili.com",
  }
}

function randomToken(length) {
  return Array.from({ length }, () =>
    Math.floor(Math.random() * 16)
      .toString(16)
      .toUpperCase(),
  ).join("")
}

function makeUuid() {
  return `${randomToken(8)}-${randomToken(4)}-${randomToken(4)}-${randomToken(4)}-${randomToken(12)}${String(Date.now() % 100000).padStart(5, "0")}infoc`
}

function makeBlsid() {
  return `${randomToken(8)}_${Date.now().toString(16).toUpperCase()}`
}

function normalizeUrl(url) {
  if (!url) return ""
  const text = String(url).trim()
  if (!text) return ""
  if (text.startsWith("//")) return `https:${text}`
  if (text.startsWith("http://")) return `https://${text.slice(7)}`
  return text
}

function normalizeTimestamp(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return 0
  return Math.floor(number > 1000000000000 ? number / 1000 : number)
}

function toDimension(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0
}

/** 记录截取和去重前的张数，转发动态也沿用这组图片信息。 */
function extractImages(list, key) {
  const items = Array.isArray(list) ? list : list ? [list] : []
  const images = []
  const imageSizes = []
  for (const item of items) {
    const url = normalizeUrl(typeof item === "string" ? item : item?.[key] || item?.url || item?.src || "")
    if (!url || images.includes(url)) continue
    images.push(url)
    if (items.length === 9) imageSizes.push({ width: toDimension(item?.width), height: toDimension(item?.height) })
    if (images.length === 9) break
  }
  return { images, imageSizes, imageCount: items.length }
}

/** 请求 JSON 接口 */
async function requestJson(url, { headers = {}, includeCookie = true, cookie, timeout = 15000 } = {}) {
  const finalHeaders = { ...baseHeaders(), ...headers }
  if (includeCookie) {
    const cookieValue = cookie === undefined ? await buildCookie() : cookie
    if (cookieValue) finalHeaders.Cookie = cookieValue
  }
  let response
  try {
    response = await fetch(url, { headers: finalHeaders, signal: AbortSignal.timeout(timeout) })
  } catch (err) {
    return { ok: false, code: "NETWORK", message: errorText(err) }
  }
  const text = await response.text().catch(() => "")
  if (response.status === 412) return { ok: false, code: -412, message: "HTTP 412 风控" }
  if (!response.ok) return { ok: false, code: response.status, message: `HTTP ${response.status}` }
  try {
    return { ok: true, json: JSON.parse(text) }
  } catch {
    return { ok: false, code: "PARSE", message: "接口返回非 JSON 内容" }
  }
}

/** 获取临时设备 Cookie，未登录时也能提高接口可用性 */
async function getTempCookies(force = false) {
  if (!force && tempCookieCache && Date.now() - tempCookieCache.fetchedAt < TEMP_COOKIE_TTL) return tempCookieCache.cookies
  const result = await requestJson(BILI_URL.finger, { includeCookie: false, headers: { Referer: "https://www.bilibili.com/" }, timeout: 10000 })
  const data = result.json?.data
  if (!result.ok || !data?.b_3 || !data?.b_4) return tempCookieCache?.cookies || {}
  const cookies = {
    buvid3: data.b_3,
    buvid4: data.b_4,
    _uuid: makeUuid(),
    b_nut: String(Math.floor(Date.now() / 1000)),
    b_lsid: makeBlsid(),
  }
  tempCookieCache = { cookies, fetchedAt: Date.now() }
  return cookies
}

/** 登录 Cookie + 临时设备 Cookie，登录 Cookie 优先；已明确过期时不携带 */
async function buildCookie(force = false) {
  const temp = await getTempCookies(force)
  const account = loadAccount()
  const expired = account?.sessdataExpiresAt && account.sessdataExpiresAt <= Date.now()
  return cookieString({ ...temp, ...(expired ? {} : account?.cookies || {}) })
}

function invalidateRisk() {
  tempCookieCache = null
  wbiKeyCache = null
}

/** 获取 WBI 签名密钥，失败时尽量使用旧缓存 */
async function getWbiKeys(force = false, cookieValue) {
  if (!force && wbiKeyCache && Date.now() - wbiKeyCache.fetchedAt < WBI_KEY_TTL) return wbiKeyCache
  const cookie = cookieValue === undefined ? await buildCookie(force) : cookieValue
  let result = await requestJson(BILI_URL.nav, { cookie, headers: { Referer: "https://www.bilibili.com/" }, timeout: 10000 })
  let wbi = result.json?.data?.wbi_img
  if (!result.ok || !wbi?.img_url || !wbi?.sub_url) {
    result = await requestJson(BILI_URL.nav, { includeCookie: false, headers: { Referer: "https://www.bilibili.com/" }, timeout: 10000 })
    wbi = result.json?.data?.wbi_img
  }
  if (!result.ok || !wbi?.img_url || !wbi?.sub_url) {
    if (wbiKeyCache) return wbiKeyCache
    throw new Error(result.message || "获取 WBI 签名密钥失败")
  }
  const pickKey = url => {
    const text = String(url)
    return text.slice(text.lastIndexOf("/") + 1, text.lastIndexOf("."))
  }
  wbiKeyCache = { imgKey: pickKey(wbi.img_url), subKey: pickKey(wbi.sub_url), fetchedAt: Date.now() }
  return wbiKeyCache
}

function encodeValue(value) {
  return encodeURIComponent(String(value).replace(/[!'()*]/g, ""))
}

function buildQuery(params) {
  return Object.keys(params)
    .sort()
    .map(key => `${encodeValue(key)}=${encodeValue(params[key])}`)
    .join("&")
}

async function signParams(params, force = false, cookieValue) {
  const { imgKey, subKey } = await getWbiKeys(force, cookieValue)
  const mixinKey = MIXIN_KEY_ENC_TAB.map(index => (imgKey + subKey)[index])
    .join("")
    .slice(0, 32)
  const signed = { ...params, wts: Math.floor(Date.now() / 1000) }
  const query = buildQuery(signed)
  signed.w_rid = md5(query + mixinKey)
  return signed
}

/** 接口明确返回登录失效时，续期 Cookie 后重试一次 */
async function withAuthRetry(loader) {
  const first = await loader()
  if (first?.ok || !isBiliLoginError(first?.code)) return first
  const refreshed = await refreshAccountIfNeeded()
  if (!refreshed.ok) return first
  return loader()
}

/** 获取指定 UP 的动态列表 */
async function fetchDynamicsRaw(uid) {
  const config = getConfig()
  const retries = clampNumber(config.push?.fetchRetries, 1, 0, 3)
  const limit = clampNumber(config.push?.fetchLimit, 10, 1, 20)
  let lastResult = null

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await sleep(600 + Math.random() * 900)
    try {
      const force = attempt > 0
      const cookie = await buildCookie(force)
      const params = await signParams(
        {
          host_mid: String(uid),
          offset: "",
          timezone_offset: -480,
          platform: "web",
          features: DYNAMIC_FEATURES,
          web_location: "333.999",
          ...DM_PARAMS,
        },
        force,
        cookie,
      )
      const url = `${BILI_URL.dynamicSpace}?${buildQuery(params)}`
      const result = await requestJson(url, { cookie, headers: { Referer: `https://space.bilibili.com/${uid}/dynamic`, Origin: "https://space.bilibili.com" } })
      if (!result.ok) {
        lastResult = { ok: false, code: result.code, message: result.message || "获取动态失败", items: [] }
        if (isBiliRiskError(result.code)) invalidateRisk()
        continue
      }
      const json = result.json
      if (json.code === -352) {
        lastResult = { ok: false, code: -352, message: json.message || "-352 风控", items: [] }
        invalidateRisk()
        continue
      }
      if (json.code !== 0) return { ok: false, code: json.code, message: json.message || "获取动态失败", items: [] }
      const items = Array.isArray(json.data?.items) ? json.data.items.slice(0, limit) : []
      if (items.length) return { ok: true, code: 0, items }
      lastResult = { ok: true, code: 0, items: [], empty: true, message: "接口返回空动态列表" }
    } catch (err) {
      lastResult = { ok: false, code: "NETWORK", message: errorText(err), items: [] }
    }
  }

  return lastResult || { ok: false, code: "UNKNOWN", message: "获取动态失败", items: [] }
}

/** 获取指定 UP 的动态列表；登录失效时自动续期并重试一次 */
export function fetchDynamics(uid) {
  return withAuthRetry(() => fetchDynamicsRaw(uid))
}

/** 获取 UP 主基本信息，用于订阅时校验 UID 与补全昵称 */
async function fetchUserCardRaw(uid) {
  let lastError = null
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await sleep(500)
    try {
      const cookie = await buildCookie(attempt > 0)
      const result = await requestJson(`${BILI_URL.userCard}?mid=${encodeURIComponent(uid)}`, { cookie, headers: { Referer: `https://space.bilibili.com/${uid}` }, timeout: 10000 })
      if (!result.ok) {
        lastError = { ok: false, code: result.code, message: result.message || "获取账号信息失败" }
        continue
      }
      const json = result.json
      if (json.code !== 0) return { ok: false, code: json.code, message: json.message || "获取账号信息失败" }
      const card = json.data?.card
      if (!card?.mid) return { ok: false, code: "EMPTY", message: "账号不存在或不可见" }
      return {
        ok: true,
        data: {
          uid: String(card.mid || uid),
          name: String(card.name || ""),
          face: normalizeUrl(card.face || ""),
          fans: Number(card.fans ?? json.data?.follower) || 0,
          sign: String(card.sign || ""),
          sex: String(card.sex || ""),
          level: Number(card.level_info?.current_level) || 0,
          attention: Number(card.attention) || 0,
          likeNum: Number(json.data?.like_num) || 0,
          archiveCount: Number(json.data?.archive_count) || 0,
          articleCount: Number(json.data?.article_count) || 0,
          official: String(card.official_verify?.desc || card.Official?.title || "").trim(),
          nameplate: String(card.nameplate?.name || ""),
          vip: card.vip?.status ? String(card.vip.label?.text || "大会员") : "",
        },
      }
    } catch (err) {
      lastError = { ok: false, code: "NETWORK", message: errorText(err) }
    }
  }
  return lastError || { ok: false, code: "UNKNOWN", message: "获取账号信息失败" }
}

/** 去掉搜索结果里的高亮标签并还原常见 HTML 实体 */
function cleanHtml(text) {
  return String(text || "")
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .trim()
}

/** WBI 搜索通用请求，返回接口原始条目 */
async function searchRaw(searchType, keyword, limit, label) {
  const max = clampNumber(limit, 5, 1, 10)
  let lastResult = null

  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await sleep(600 + Math.random() * 900)
    try {
      const force = attempt > 0
      const cookie = await buildCookie(force)
      const params = await signParams(
        {
          search_type: searchType,
          keyword: String(keyword),
          page: 1,
        },
        force,
        cookie,
      )
      const url = `${BILI_URL.search}?${buildQuery(params)}`
      const result = await requestJson(url, {
        cookie,
        headers: { Referer: `https://search.bilibili.com/all?keyword=${encodeURIComponent(keyword)}`, Origin: "https://search.bilibili.com" },
      })
      if (!result.ok) {
        lastResult = { ok: false, code: result.code, message: result.message || `搜索${label}失败`, list: [] }
        if (isBiliRiskError(result.code)) invalidateRisk()
        continue
      }
      const json = result.json
      if (json.code === -352) {
        lastResult = { ok: false, code: -352, message: json.message || "-352 风控", list: [] }
        invalidateRisk()
        continue
      }
      if (json.code !== 0) return { ok: false, code: json.code, message: json.message || `搜索${label}失败`, list: [] }
      const list = Array.isArray(json.data?.result) ? json.data.result : []
      return { ok: true, code: 0, list: list.slice(0, max) }
    } catch (err) {
      lastResult = { ok: false, code: "NETWORK", message: errorText(err), list: [] }
    }
  }
  return lastResult || { ok: false, code: "UNKNOWN", message: `搜索${label}失败`, list: [] }
}

/** 按昵称搜索 B 站用户 */
async function searchUsersRaw(keyword, limit = 5) {
  const result = await searchRaw("bili_user", keyword, limit, "账号")
  if (!result.ok) return { ok: false, code: result.code, message: result.message, users: [] }
  const users = result.list
    .map(item => ({
      uid: String(item.mid || ""),
      name: cleanHtml(item.uname || ""),
      sign: cleanHtml(item.usign || ""),
      fans: Number(item.fans) || 0,
      videos: Number(item.videos) || 0,
      level: Number(item.level) || 0,
      face: normalizeUrl(item.upic || ""),
      official: cleanHtml(item.official_verify?.desc || item.verify_info || ""),
    }))
    .filter(user => user.uid && user.name)
  return { ok: true, code: 0, users }
}

function normalizeDurationText(value) {
  const text = String(value || "").trim()
  if (!text) return ""
  const parts = text.split(":").map(Number)
  if (parts.length < 2 || parts.length > 3 || parts.some(part => !Number.isFinite(part) || part < 0)) return text
  let [hours, minutes, seconds] = parts.length === 3 ? parts : [0, ...parts]
  if (!hours && minutes >= 60) {
    hours = Math.floor(minutes / 60)
    minutes %= 60
  }
  const pad = number => String(number).padStart(2, "0")
  return hours ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`
}

/** 按关键词搜索 B 站视频 */
async function searchVideosRaw(keyword, limit = 5) {
  const result = await searchRaw("video", keyword, limit, "视频")
  if (!result.ok) return { ok: false, code: result.code, message: result.message, videos: [] }
  const videos = result.list
    .map(item => ({
      bvid: String(item.bvid || ""),
      aid: String(item.aid || ""),
      title: cleanHtml(item.title || ""),
      author: cleanHtml(item.author || ""),
      uid: String(item.mid || ""),
      play: Number(item.play) || 0,
      danmaku: Number(item.video_review) || 0,
      duration: normalizeDurationText(item.duration),
      pic: normalizeUrl(item.pic || ""),
      pubdate: Number(item.pubdate) || 0,
      link: item.bvid ? `https://www.bilibili.com/video/${item.bvid}` : "",
    }))
    .filter(video => video.bvid && video.title)
  return { ok: true, code: 0, videos }
}

/** 获取视频详细信息与分 P 列表 */
async function fetchVideoInfoRaw(input) {
  const text = String(input || "").trim()
  const bvMatch = text.match(/bv([0-9A-Za-z]{10})/i)
  const bvid = bvMatch ? `BV${bvMatch[1]}` : ""
  const avMatch = text.match(/av(\d+)/i)
  const aid = bvid ? "" : avMatch?.[1] || (/^\d+$/.test(text) ? text : "")
  if (!bvid && !aid) return { ok: false, code: "INVALID", message: "无效的视频 BV/av 号" }

  const query = bvid ? `bvid=${encodeURIComponent(bvid)}` : `aid=${encodeURIComponent(aid)}`
  let lastError = null

  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await sleep(500)
    try {
      const cookie = await buildCookie(attempt > 0)
      const result = await requestJson(`${BILI_URL.videoView}?${query}`, { cookie, headers: { Referer: "https://www.bilibili.com/" }, timeout: 10000 })
      if (!result.ok) {
        lastError = { ok: false, code: result.code, message: result.message || "获取视频信息失败" }
        continue
      }
      const json = result.json
      if (json.code === -404) return { ok: false, code: -404, message: "视频不存在或已删除" }
      if (json.code !== 0) return { ok: false, code: json.code, message: json.message || "获取视频信息失败" }
      const data = json.data
      if (!data?.bvid) return { ok: false, code: "EMPTY", message: "视频信息为空" }

      const pages = Array.isArray(data.pages)
        ? data.pages.map(page => ({
            page: Number(page.page) || 0,
            cid: String(page.cid || ""),
            part: String(page.part || ""),
            duration: Number(page.duration) || 0,
          }))
        : []
      const firstPage = pages[0] || null
      return {
        ok: true,
        data: {
          bvid: String(data.bvid),
          aid: String(data.aid || ""),
          title: String(data.title || "").trim(),
          desc: String(data.desc || "").trim(),
          pic: normalizeUrl(data.pic || ""),
          duration: Number(data.duration) || 0,
          pageDuration: firstPage?.duration || Number(data.duration) || 0,
          pubdate: Number(data.pubdate) || 0,
          cid: firstPage?.cid || String(data.cid || ""),
          page: firstPage?.page || 1,
          part: firstPage?.part || String(data.title || ""),
          pages,
          owner: {
            uid: String(data.owner?.mid || ""),
            name: String(data.owner?.name || ""),
            face: normalizeUrl(data.owner?.face || ""),
          },
          stat: {
            view: Number(data.stat?.view) || 0,
            danmaku: Number(data.stat?.danmaku) || 0,
            like: Number(data.stat?.like) || 0,
            coin: Number(data.stat?.coin) || 0,
            favorite: Number(data.stat?.favorite) || 0,
            share: Number(data.stat?.share) || 0,
            reply: Number(data.stat?.reply) || 0,
          },
        },
      }
    } catch (err) {
      lastError = { ok: false, code: "NETWORK", message: errorText(err) }
    }
  }
  return lastError || { ok: false, code: "UNKNOWN", message: "获取视频信息失败" }
}

/** 获取视频播放地址，返回 DASH 或 durl 数据以及下载所需 Cookie */
async function fetchPlayUrlRaw(bvid, cid, qn = 80) {
  let lastError = null

  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await sleep(600)
    try {
      const cookie = await buildCookie(attempt > 0)
      const query = new URLSearchParams({
        bvid: String(bvid),
        cid: String(cid),
        qn: String(clampNumber(qn, 80, 16, 127)),
        fnval: "4048",
        fnver: "0",
        fourk: "1",
      })
      const result = await requestJson(`${BILI_URL.playUrl}?${query}`, {
        cookie,
        headers: { Referer: `https://www.bilibili.com/video/${bvid}`, Origin: "https://www.bilibili.com" },
        timeout: 15000,
      })
      if (!result.ok) {
        lastError = { ok: false, code: result.code, message: result.message || "获取播放地址失败", data: null, cookie }
        if (isBiliRiskError(result.code)) invalidateRisk()
        continue
      }
      const json = result.json
      if (json.code === -352) {
        lastError = { ok: false, code: -352, message: json.message || "-352 风控", data: null, cookie }
        invalidateRisk()
        continue
      }
      if (json.code !== 0) return { ok: false, code: json.code, message: json.message || "获取播放地址失败", data: null, cookie }
      const data = json.data
      if (!data || (!data.dash && !data.durl)) return { ok: false, code: "EMPTY", message: "未获取到视频播放地址", data: null, cookie }
      return { ok: true, code: 0, data, cookie }
    } catch (err) {
      lastError = { ok: false, code: "NETWORK", message: errorText(err), data: null, cookie: "" }
    }
  }
  return lastError || { ok: false, code: "UNKNOWN", message: "获取播放地址失败", data: null, cookie: "" }
}

function parseLiveInfo(content) {
  if (!content) return null
  try {
    const data = typeof content === "string" ? JSON.parse(content) : content
    const info = data?.live_play_info || data
    if (!info || typeof info !== "object") return null
    const title = String(info.title || "").trim()
    const cover = normalizeUrl(info.cover || info.cover_url || "")
    const link = normalizeUrl(info.link || info.jump_url || "")
    if (!title && !cover && !link) return null
    return {
      title,
      cover,
      link,
      area: [info.parent_area_name, info.area_name].filter(Boolean).join(" / "),
      startTs: normalizeTimestamp(info.live_start_time),
      watched: info.watched_show?.num ?? "",
    }
  } catch {
    return null
  }
}

/** 将 B 站动态条目转为统一的推送数据结构 */
export function parseDynamicItem(item, depth = 0) {
  if (!item || typeof item !== "object" || depth > 2) return null
  const modules = item.modules || {}
  const author = modules.module_author || {}
  const dynamic = modules.module_dynamic || {}
  const major = dynamic.major || {}
  const id = String(item.id_str || item.id || "")
  if (!id) return null

  const baseLink = `https://t.bilibili.com/${id}`
  const majorType = String(major.type || "")
  let title = ""
  let text = String(dynamic.desc?.text || "").trim()
  let media = extractImages([])
  let link = baseLink
  let video = null
  let article = null
  let live = null
  let opus = null

  if (majorType === "MAJOR_TYPE_OPUS" && major.opus) {
    const data = major.opus
    title = String(data.title || "").trim()
    const summary = String(data.summary?.text || "").trim()
    if (summary) text = summary
    media = extractImages(data.pics, "url")
    link = normalizeUrl(data.jump_url) || link
    opus = { title, summary: text, jumpUrl: link }
  } else if (majorType === "MAJOR_TYPE_ARCHIVE" && major.archive) {
    const data = major.archive
    title = String(data.title || "").trim()
    const desc = String(data.desc || "").trim()
    if (desc) text = desc
    media = extractImages(data.cover)
    link = normalizeUrl(data.jump_url) || (data.bvid ? `https://www.bilibili.com/video/${data.bvid}` : link)
    video = { bvid: String(data.bvid || ""), title, desc: text, cover: media.images[0] || "", duration: String(data.duration_text || ""), play: data.stat?.play ?? "", danmaku: data.stat?.danmaku ?? "" }
  } else if (majorType === "MAJOR_TYPE_DRAW" && major.draw) {
    media = extractImages(major.draw.items, "src")
  } else if (majorType === "MAJOR_TYPE_ARTICLE" && major.article) {
    const data = major.article
    title = String(data.title || "").trim()
    if (data.desc) text = String(data.desc).trim()
    media = extractImages(data.covers)
    link = normalizeUrl(data.jump_url) || link
    article = { title, desc: text, cover: media.images[0] || "" }
  } else if (major.live_rcmd) {
    const info = parseLiveInfo(major.live_rcmd.content)
    if (info) {
      title = info.title || title
      live = info
      link = info.link || link
      if (info.cover) media = extractImages(info.cover)
    }
  } else if (major.live) {
    const data = major.live
    const info = parseLiveInfo(data)
    const titleText = String(data.title || "").trim()
    if (titleText) title = titleText
    const cover = normalizeUrl(data.cover || data.cover_url || info?.cover || "")
    if (cover) media = extractImages(cover)
    const jump = normalizeUrl(data.jump_url || data.link || info?.link || "")
    if (jump) link = jump
    if (info || titleText) live = info || { title: titleText, cover, link, area: "", startTs: 0, watched: "" }
  } else if (major.ugc_season) {
    const data = major.ugc_season
    title = String(data.title || "").trim()
    const desc = String(data.desc || "").trim()
    if (desc) text = desc
    const cover = normalizeUrl(data.cover || "")
    if (cover) media = extractImages(cover)
    link = normalizeUrl(data.jump_url) || link
  } else {
    const archive = major.archive
    const opusData = major.opus
    const draw = major.draw
    const articleData = major.article
    if (archive) {
      title = String(archive.title || "").trim()
      const desc = String(archive.desc || "").trim()
      if (desc) text = desc
      media = extractImages(archive.cover)
      link = normalizeUrl(archive.jump_url) || link
      video = { bvid: String(archive.bvid || ""), title, desc: text, cover: media.images[0] || "", duration: String(archive.duration_text || ""), play: archive.stat?.play ?? "", danmaku: archive.stat?.danmaku ?? "" }
    } else if (opusData) {
      title = String(opusData.title || "").trim()
      const summary = String(opusData.summary?.text || "").trim()
      if (summary) text = summary
      media = extractImages(opusData.pics, "url")
      link = normalizeUrl(opusData.jump_url) || link
    } else if (articleData) {
      title = String(articleData.title || "").trim()
      if (articleData.desc) text = String(articleData.desc).trim()
      media = extractImages(articleData.covers)
      link = normalizeUrl(articleData.jump_url) || link
      article = { title, desc: text, cover: media.images[0] || "" }
    } else if (draw) {
      media = extractImages(draw.items, "src")
    }
  }

  let origin = null
  if (item.orig) origin = parseDynamicItem(item.orig, depth + 1)
  if (origin && !media.images.length) media = { images: origin.images, imageSizes: origin.imageSizes, imageCount: origin.imageCount }

  text = text.replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim()
  title = title.replace(/\r/g, "").trim()
  const authorName = String(author.name || "").trim()
  const moduleStat = modules.module_stat || null
  const statCount = value => Number(value && typeof value === "object" ? value.count : value) || 0
  const stat = moduleStat
    ? {
        like: statCount(moduleStat.like),
        comment: statCount(moduleStat.comment),
        forward: statCount(moduleStat.forward),
      }
    : null
  return {
    id,
    type: String(item.type || ""),
    majorType,
    author: {
      uid: String(author.mid || ""),
      name: authorName,
      face: normalizeUrl(author.face || ""),
      pubTs: normalizeTimestamp(author.pub_ts),
      pubTime: String(author.pub_time || ""),
    },
    title,
    text,
    ...media,
    link,
    video,
    article,
    live,
    opus,
    origin,
    stat,
    isTop: !!author.is_top,
  }
}

const SEPARATOR = "--------------------"

function formatTime(timestamp) {
  if (!timestamp) return ""
  // B 站动态时间统一按北京时间展示，避免服务器时区不同导致偏移
  const date = new Date((Number(timestamp) + 8 * 3600) * 1000)
  if (Number.isNaN(date.getTime())) return ""
  const pad = value => String(value).padStart(2, "0")
  return `${date.getUTCFullYear()}年${date.getUTCMonth() + 1}月${date.getUTCDate()}日 ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`
}

function truncate(text, limit) {
  const content = String(text || "").trim()
  if (content.length <= limit) return content
  return `${content.slice(0, limit)}…`
}

function typeLabel(dynamic) {
  if (dynamic.type === "DYNAMIC_TYPE_FORWARD") return "转发动态"
  if (dynamic.live) return "直播动态"
  if (dynamic.video) return "视频动态"
  if (dynamic.article) return "专栏动态"
  if (dynamic.type === "DYNAMIC_TYPE_DRAW" || dynamic.images.length) return "图文动态"
  if (dynamic.type === "DYNAMIC_TYPE_WORD") return "文字动态"
  return "动态"
}

/**
 * 生成推送文本和图片列表，text 与 images 分开返回，由调用方拼装消息段
 */
export function formatDynamic(dynamic, config = {}) {
  const push = config.push || {}
  const contentLimit = clampNumber(push.contentLimit, 500, 100, 2000)
  const imageLimit = getPushImageLimit(push)
  const name = dynamic.author.name || `UID ${dynamic.author.uid}`
  const lines = [`B站【${name}】${typeLabel(dynamic)}推送：`]

  const content = []
  if (dynamic.live) {
    if (dynamic.live.title) content.push(`直播：${truncate(dynamic.live.title, contentLimit)}`)
    const meta = []
    if (dynamic.live.area) meta.push(dynamic.live.area)
    if (dynamic.live.watched) meta.push(`${dynamic.live.watched} 人看过`)
    if (meta.length) content.push(meta.join(" · "))
  } else if (dynamic.video) {
    if (dynamic.video.title) content.push(`视频：${truncate(dynamic.video.title, contentLimit)}`)
    if (dynamic.video.desc && dynamic.video.desc !== dynamic.video.title) {
      content.push("简介：")
      content.push(truncate(dynamic.video.desc, contentLimit))
    }
    const meta = []
    if (dynamic.video.play) meta.push(`播放 ${dynamic.video.play}`)
    if (dynamic.video.danmaku) meta.push(`弹幕 ${dynamic.video.danmaku}`)
    if (dynamic.video.duration) meta.push(`时长 ${dynamic.video.duration}`)
    if (meta.length) content.push(meta.join(" · "))
  } else {
    if (dynamic.title) content.push(`标题：${truncate(dynamic.title, contentLimit)}`)
    if (dynamic.text && dynamic.text !== dynamic.title) {
      content.push("正文：")
      content.push(truncate(dynamic.text, contentLimit))
    }
  }

  if (dynamic.origin) {
    const origin = dynamic.origin
    content.push("———— 转发内容 ————")
    const originName = origin.author.name || "原动态"
    if (origin.title || origin.text || origin.video?.title) content.push(`@${originName}：`)
    else content.push(`@${originName}`)
    if (origin.title) content.push(`标题：${truncate(origin.title, contentLimit)}`)
    if (origin.text && origin.text !== origin.title) content.push(truncate(origin.text, contentLimit))
    if (origin.video?.title && origin.video.title !== origin.title) content.push(`视频：${truncate(origin.video.title, contentLimit)}`)
  }

  if (content.length) lines.push(SEPARATOR, content.join("\n"))

  const publishTime = formatTime(dynamic.author.pubTs)
  if (publishTime) {
    lines.push(SEPARATOR)
    lines.push(`投稿：${publishTime}`)
  }

  const stat = dynamic.stat
  if (stat) {
    lines.push(SEPARATOR)
    lines.push(`${stat.like || 0}点赞 • ${stat.comment || 0}评论 • ${stat.forward || 0}转发`)
  }

  const link = dynamic.id ? `https://m.bilibili.com/dynamic/${dynamic.id}` : dynamic.link
  if (link) {
    lines.push(SEPARATOR)
    lines.push(`链接：${link}`)
  }

  return {
    text: lines.join("\n"),
    images: dynamic.images.slice(0, imageLimit),
  }
}

const userCardCache = createTtlCache({ max: 200 })
const userSearchCache = createTtlCache({ max: 100 })
const videoSearchCache = createTtlCache({ max: 100 })
const videoInfoCache = createTtlCache({ max: 200 })
const playUrlCache = createTtlCache({ max: 100 })

function videoInfoCacheKey(input) {
  const text = String(input || "").trim()
  const bv = text.match(/bv([0-9A-Za-z]{10})/i)
  if (bv) return `BV${bv[1]}`
  const av = text.match(/av(\d+)/i)
  if (av) return `av${av[1]}`
  if (/^\d+$/.test(text)) return `av${text}`
  return text
}

/** 用户卡片缓存 10 分钟，相同 UID 的并发请求合并 */
export function fetchUserCard(uid) {
  const key = String(uid || "").trim()
  return userCardCache.get(key, 10 * 60 * 1000, () => withAuthRetry(() => fetchUserCardRaw(key)), result => result?.ok)
}

/** 昵称搜索缓存 5 分钟 */
export function searchUsers(keyword, limit = 5) {
  const key = `${String(keyword || "").trim()}:${limit}`
  return userSearchCache.get(key, 5 * 60 * 1000, () => withAuthRetry(() => searchUsersRaw(keyword, limit)), result => result?.ok)
}

/** 视频搜索缓存 5 分钟 */
export function searchVideos(keyword, limit = 5) {
  const key = `${String(keyword || "").trim()}:${limit}`
  return videoSearchCache.get(key, 5 * 60 * 1000, () => withAuthRetry(() => searchVideosRaw(keyword, limit)), result => result?.ok)
}

/** 视频信息缓存 10 分钟 */
export function fetchVideoInfo(input) {
  const key = videoInfoCacheKey(input)
  return videoInfoCache.get(key, 10 * 60 * 1000, () => withAuthRetry(() => fetchVideoInfoRaw(input)), result => result?.ok)
}

/** 播放地址缓存 5 分钟，避免重复发送同一视频时再次请求 */
export function fetchPlayUrl(bvid, cid, qn = 80) {
  const account = loadAccount()
  const key = `${account?.uid ? `uid:${account.uid}` : "anon"}:${String(bvid)}:${String(cid)}:${qn}`
  return playUrlCache.get(key, 5 * 60 * 1000, () => withAuthRetry(() => fetchPlayUrlRaw(bvid, cid, qn)), result => result?.ok)
}
