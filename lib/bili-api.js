import { BILI_URL, DEFAULT_USER_AGENT } from "./constants.js"
import { cookieString } from "./account.js"

/** 登录回调 URL 中不属于 Cookie 的查询参数 */
const NON_COOKIE_QUERY_KEYS = new Set(["timestamp", "code", "message", "refresh_token", "expires_in", "access_token", "token", "mid", "gourl", "first_domain", "isContinue", "navhide", "callback", "from", "qrcode_key", "source"])

function requestHeaders(extra = {}) {
  return {
    "User-Agent": DEFAULT_USER_AGENT,
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "zh-CN,zh;q=0.9",
    Referer: "https://www.bilibili.com/",
    Origin: "https://www.bilibili.com",
    ...extra,
  }
}

/** 发起请求并解析 JSON */
async function request(url, { method = "GET", headers = {}, body, timeout = 15000 } = {}) {
  const response = await fetch(url, {
    method,
    headers: requestHeaders(headers),
    body,
    redirect: "follow",
    signal: AbortSignal.timeout(timeout),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`HTTP ${response.status}${text ? `：${text.slice(0, 120)}` : ""}`)
  try {
    return { json: JSON.parse(text), response }
  } catch {
    throw new Error(`接口返回了非 JSON 内容：${text.slice(0, 120)}`)
  }
}

/** 获取 Node fetch 返回的 Set-Cookie 列表 */
function getSetCookies(headers) {
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie()
  const raw = headers.get("set-cookie")
  return raw ? [raw] : []
}

/** 申请 Web 端登录二维码 */
export async function generateLoginQr() {
  const { json } = await request(`${BILI_URL.qrGenerate}?source=main-fe-header`)
  if (json.code !== 0 || !json.data?.url || !json.data?.qrcode_key) throw new Error(json.message || `接口返回异常（${json.code}）`)
  return { url: json.data.url, key: json.data.qrcode_key }
}

/** 查询一次扫码状态，保留响应头中的 Set-Cookie 供登录成功时提取 */
export async function pollLoginQr(key) {
  const url = new URL(BILI_URL.qrPoll)
  url.searchParams.set("qrcode_key", key)
  url.searchParams.set("source", "main-fe-header")
  const { json, response } = await request(String(url))
  return {
    code: json.code,
    message: json.message,
    data: json.data || {},
    setCookies: getSetCookies(response.headers),
  }
}

/** 获取当前登录账号信息 */
export async function fetchNav(cookies) {
  const { json } = await request(BILI_URL.nav, { headers: { Cookie: cookieString(cookies) } })
  if (json.code !== 0) return { ok: false, code: json.code, message: json.message || "" }
  if (json.data?.isLogin === false) return { ok: false, code: -101, message: json.message || "账号未登录" }
  return { ok: true, data: json.data || {} }
}

/** 在 B 站服务器退出登录 */
export async function logoutAccount(cookies) {
  const csrf = cookies?.bili_jct
  if (!csrf) return { ok: false, message: "缺少 bili_jct，无法请求退出登录" }
  const response = await fetch(BILI_URL.logout, {
    method: "POST",
    headers: requestHeaders({
      Cookie: cookieString(cookies),
      "Content-Type": "application/x-www-form-urlencoded",
      Referer: "https://passport.bilibili.com/",
      Origin: "https://passport.bilibili.com",
    }),
    body: new URLSearchParams({ biliCSRF: csrf }),
    signal: AbortSignal.timeout(15000),
  })
  const text = await response.text()
  if (text.trim().startsWith("<")) return { ok: false, expired: true, message: "登录状态已失效" }
  try {
    const json = JSON.parse(text)
    if (json.code === 0) return { ok: true }
    return { ok: false, code: json.code, message: json.message || "退出登录失败" }
  } catch {
    return { ok: false, message: `接口返回异常：${text.slice(0, 120)}` }
  }
}

/** 解析单条 Set-Cookie 头 */
function parseSetCookie(header) {
  const parts = String(header).split(";")
  const pair = parts.shift() || ""
  const eq = pair.indexOf("=")
  if (eq <= 0) return null
  const name = pair.slice(0, eq).trim()
  let value = pair.slice(eq + 1).trim()
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
  if (!name || !value || value.toLowerCase() === "deleted") return null

  const attrs = {}
  for (const part of parts) {
    const index = part.indexOf("=")
    if (index === -1) continue
    attrs[part.slice(0, index).trim().toLowerCase()] = part.slice(index + 1).trim()
  }

  let expiresAt = null
  if (attrs["max-age"] && Number.isFinite(Number(attrs["max-age"]))) expiresAt = Date.now() + Number(attrs["max-age"]) * 1000
  else if (attrs.expires) {
    const time = Date.parse(attrs.expires)
    if (!Number.isNaN(time)) expiresAt = time
  }
  return { name, value, expiresAt }
}

/** 从登录回调 URL 中读取原始查询参数，保留百分号编码，符合 Cookie 原始值形态 */
function rawQuery(url) {
  const index = url.indexOf("?")
  if (index === -1) return []
  return url
    .slice(index + 1)
    .split("&")
    .filter(Boolean)
    .map(pair => {
      const eq = pair.indexOf("=")
      if (eq === -1) return [pair, ""]
      return [pair.slice(0, eq), pair.slice(eq + 1)]
    })
}

/** 从扫码成功回调中提取 Cookie 与 refresh_token */
export function extractLoginCookies(pollResult) {
  const cookies = {}
  const expires = {}

  for (const [name, value] of rawQuery(pollResult.data?.url || "")) {
    if (!name || !value || NON_COOKIE_QUERY_KEYS.has(name)) continue
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue
    cookies[name] = value
  }

  for (const header of pollResult.setCookies || []) {
    const cookie = parseSetCookie(header)
    if (!cookie) continue
    cookies[cookie.name] = cookie.value
    if (cookie.expiresAt) expires[cookie.name] = cookie.expiresAt
  }

  return {
    cookies,
    refreshToken: pollResult.data?.refresh_token || "",
    sessdataExpiresAt: expires.SESSDATA || null,
  }
}
