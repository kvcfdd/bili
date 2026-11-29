import QRCode from "qrcode"
import { QR_STATUS } from "../lib/constants.js"
import { generateLoginQr, pollLoginQr, fetchNav, logoutAccount, extractLoginCookies } from "../lib/bili-api.js"
import { loadAccount, saveAccount, clearAccount } from "../lib/account.js"
import { refreshAccountIfNeeded, resetRefreshState } from "../lib/account-refresh.js"
import { biliErrorText, errorText, isBiliLoginError } from "../lib/errors.js"

/** 当前正在进行的扫码登录，同一时间只保留一个 */
let currentSession = null
const LOGIN_POLL_INTERVAL = 5000
const LOGIN_TIMEOUT = 180000

const RE_SCAN_LOGIN = /^#(?:bili|B站)\s*(?:扫码)?(?:登录|登陆)$/i
const RE_LOGOUT = /^#(?:bili|B站)\s*(?:(?:退出|注销|删除|清除)(?:登录|登陆)|登出)$/i
const RE_LOGIN_STATUS = /^#(?:bili|B站)\s*(?:登录|登陆)?状态$/i

function sleep(ms) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

async function safeReply(e, message) {
  try {
    if (message && e?.reply) await e.reply(message)
  } catch (err) {
    logger.error("[bili-plugin] 发送消息失败", err)
  }
}

/** 结束一个扫码会话，按需给用户发送结果 */
function finishSession(session, e, message) {
  if (!session || session.finished) return
  session.finished = true
  session.qrBuffer = null
  if (currentSession === session) currentSession = null
  if (message) void safeReply(e, message)
}

export class BiliLogin extends plugin {
  constructor() {
    super({
      name: "bili-登录",
      dsc: "B站扫码登录与账号管理",
      event: "message",
      priority: 5000,
      rule: [
        { reg: RE_SCAN_LOGIN, fnc: "scanLogin", permission: "master" },
        { reg: RE_LOGOUT, fnc: "logout", permission: "master" },
        { reg: RE_LOGIN_STATUS, fnc: "status", permission: "master" },
      ],
    })
  }

  /** 扫码登录 */
  async scanLogin(e) {
    const timeout = LOGIN_TIMEOUT
    const pollInterval = LOGIN_POLL_INTERVAL

    if (currentSession && !currentSession.finished) {
      if (Date.now() < currentSession.expiresAt) {
        if (!currentSession.scanned && currentSession.qrBuffer) {
          await safeReply(e, segment.image(currentSession.qrBuffer))
          return
        }
        const left = Math.max(1, Math.ceil((currentSession.expiresAt - Date.now()) / 1000))
        await safeReply(e, `已经扫码，请在手机上确认登录。当前二维码还剩 ${left} 秒。`)
        return
      }
      finishSession(currentSession, e, null)
    }

    let qr
    try {
      qr = await generateLoginQr()
    } catch (err) {
      logger.error("[bili-plugin] 获取登录二维码失败", err)
      await safeReply(e, `获取 B 站登录二维码失败：${errorText(err)}`)
      return
    }

    let qrBuffer
    try {
      qrBuffer = await QRCode.toBuffer(qr.url, { type: "png", width: 360, margin: 2, errorCorrectionLevel: "M" })
    } catch (err) {
      logger.error("[bili-plugin] 生成二维码图片失败", err)
      await safeReply(e, "生成 B 站登录二维码图片失败，请稍后重试。")
      return
    }

    const session = {
      key: qr.key,
      url: qr.url,
      qrBuffer,
      startedAt: Date.now(),
      expiresAt: Date.now() + timeout,
      scanned: false,
      failures: 0,
      finished: false,
    }
    currentSession = session

    await safeReply(e, segment.image(qrBuffer))
    logger.mark("[bili-plugin] 已生成登录二维码，等待扫码")

    void pollLogin(e, session, pollInterval).catch(err => {
      logger.error("[bili-plugin] 扫码登录轮询异常", err)
      finishSession(session, e, `扫码登录流程异常：${errorText(err)}`)
    })
  }

  /** 退出登录 */
  async logout(e) {
    const account = loadAccount()
    if (!account) {
      await safeReply(e, "当前未登录 B 站")
      return
    }

    const name = account.uname ? `${account.uname}（UID ${account.uid}）` : account.uid ? `UID ${account.uid}` : "当前账号"
    let result = null
    try {
      result = await logoutAccount(account.cookies)
    } catch (err) {
      logger.warn(`[bili-plugin] 请求 B 站退出登录失败：${errorText(err)}`)
    }

    clearAccount()
    resetRefreshState()
    if (currentSession) finishSession(currentSession, e, null)

    if (result?.ok) await safeReply(e, `已退出 B 站登录并清除本地 Cookie：${name}`)
    else if (result?.expired) await safeReply(e, `登录状态已失效，已清除本地 Cookie：${name}`)
    else await safeReply(e, `已清除本地 Cookie：${name}${result?.message ? `（服务器退出请求失败：${result.message}）` : ""}`)
    logger.mark("[bili-plugin] 已清除 B 站登录 Cookie")
  }

  /** 查看登录状态；Cookie 失效时先尝试自动续期一次 */
  async status(e) {
    const account = loadAccount()
    if (!account) {
      await safeReply(e, "当前未登录 B 站，发送 #bili登录 扫码登录")
      return
    }

    const loginTime = account.loginAt ? new Date(account.loginAt).toLocaleString("zh-CN", { hour12: false }) : "未知"
    let nav = null
    let navError = ""
    let refreshError = ""
    try {
      nav = await fetchNav(account.cookies)
    } catch (err) {
      navError = errorText(err)
    }

    if (nav && !nav.ok && isBiliLoginError(nav.code) && account.refreshToken) {
      const refreshed = await refreshAccountIfNeeded()
      if (refreshed.ok && refreshed.refreshed) {
        Object.assign(account, refreshed.account)
        try {
          nav = await fetchNav(account.cookies)
        } catch (err) {
          navError = errorText(err)
          nav = null
        }
      } else if (!refreshed.ok) {
        refreshError = refreshed.message
      }
    }

    if (nav?.ok) {
      account.uid = String(nav.data.mid || account.uid || "")
      account.uname = nav.data.uname || account.uname || ""
      account.level = nav.data.level_info?.current_level ?? account.level ?? 0
      account.updatedAt = Date.now()
      try {
        saveAccount(account)
      } catch (err) {
        logger.warn(`[bili-plugin] 更新账号缓存失败：${errorText(err)}`)
      }
      const lines = ["B 站登录状态：正常", `昵称：${account.uname || "未知"}`, `UID：${account.uid || "未知"}`, `等级：LV${account.level || 0}`, `登录时间：${loginTime}`]
      lines.push(`续期令牌：${account.refreshToken ? "已保存" : "缺失（无法自动续期）"}`)
      if (account.lastRefreshAt) lines.push(`最近续期：${new Date(account.lastRefreshAt).toLocaleString("zh-CN", { hour12: false })}`)
      await safeReply(e, lines.join("\n"))
      return
    }

    if (nav && !nav.ok) {
      const hint = nav.hint || biliErrorText(nav.code, nav.message)
      if (isBiliLoginError(nav.code)) {
        const extra = refreshError ? `\n自动续期失败：${refreshError}` : ""
        await safeReply(e, `B 站登录状态：已失效\n登录时间：${loginTime}\n${hint}${extra}`)
      } else {
        await safeReply(e, `B 站登录状态：无法确认\n${hint}\n登录时间：${loginTime}`)
      }
      return
    }

    await safeReply(e, `B 站登录状态：检查失败\n${navError || "网络异常"}\n登录时间：${loginTime}`)
  }
}

/** 轮询扫码状态，直到成功、失效或出错 */
async function pollLogin(e, session, interval) {
  while (!session.finished && Date.now() < session.expiresAt) {
    await sleep(interval)
    if (session.finished) return

    let result
    try {
      result = await pollLoginQr(session.key)
      if (session.finished) return
      session.failures = 0
    } catch (err) {
      session.failures++
      logger.warn(`[bili-plugin] 查询扫码状态失败（第 ${session.failures} 次）：${errorText(err)}`)
      if (session.failures >= 5) {
        finishSession(session, e, "多次查询 B 站扫码状态失败，请检查网络后重新发送 #bili登录")
        return
      }
      continue
    }

    const { code, message, data } = result
    if (code !== 0) {
      finishSession(session, e, `B 站登录失败：${message || `接口返回 ${code}`}`)
      return
    }

    switch (data.code) {
      case QR_STATUS.success:
        await handleLoginSuccess(e, session, result)
        return
      case QR_STATUS.scanned:
        if (!session.scanned) {
          session.scanned = true
          await safeReply(e, "已扫码，请在手机上确认登录")
        }
        break
      case QR_STATUS.notScanned:
        break
      case QR_STATUS.expired:
        finishSession(session, e, "登录二维码已失效，请重新发送 #bili登录")
        return
      default:
        finishSession(session, e, `B 站登录失败：${data.message || `状态码 ${data.code}`}`)
        return
    }
  }

  if (!session.finished) finishSession(session, e, "登录二维码已失效，请重新发送 #bili登录")
}

/** 扫码成功：保存 Cookie 并尽量补全账号信息 */
async function handleLoginSuccess(e, session, result) {
  if (session.finished) return
  const login = extractLoginCookies(result)
  if (!login.cookies.SESSDATA) {
    logger.error("[bili-plugin] 登录回调未包含 SESSDATA", Object.keys(login.cookies))
    finishSession(session, e, "B 站登录成功回调中未找到 SESSDATA，请重新扫码")
    return
  }

  const now = Date.now()
  const account = {
    version: 1,
    uid: "",
    uname: "",
    level: 0,
    cookies: login.cookies,
    refreshToken: login.refreshToken,
    sessdataExpiresAt: login.sessdataExpiresAt,
    loginAt: now,
    updatedAt: now,
    source: "qrcode",
  }

  let nav = null
  try {
    nav = await fetchNav(login.cookies)
  } catch (err) {
    logger.warn(`[bili-plugin] 登录成功，但获取账号信息失败：${errorText(err)}`)
  }
  if (session.finished) return
  if (nav?.ok) {
    account.uid = String(nav.data.mid || "")
    account.uname = nav.data.uname || ""
    account.level = nav.data.level_info?.current_level || 0
  }

  try {
    saveAccount(account)
  } catch (err) {
    logger.error("[bili-plugin] 保存账号数据失败", err)
    finishSession(session, e, `B 站登录成功，但保存 Cookie 失败：${errorText(err)}`)
    return
  }

  resetRefreshState()
  finishSession(session, e, null)
  const lines = ["B 站登录成功，Cookie 已保存"]
  if (account.uname || account.uid) lines.push(`账号：${account.uname || "未知"}（UID ${account.uid || "未知"}）`)
  if (account.level) lines.push(`等级：LV${account.level}`)
  if (!nav?.ok) lines.push(`账号信息获取失败：${nav?.message || "网络异常"}`)
  await safeReply(e, lines.join("\n"))
  logger.mark(`[bili-plugin] B 站扫码登录成功${account.uid ? `，UID：${account.uid}` : ""}`)
}
