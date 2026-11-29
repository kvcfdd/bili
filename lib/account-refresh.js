import { loadAccount, saveAccount } from "./account.js"
import { refreshLoginCookies } from "./bili-api.js"
import { biliErrorText } from "./errors.js"

let refreshing = null
let lastFailureAt = 0
let lastFailure = null

/** 登录/登出后重置失败冷却，避免旧账号的失败结果影响新登录 */
export function resetRefreshState() {
  lastFailure = null
  lastFailureAt = 0
}

/**
 * 用 refresh_token 续期当前账号的 Cookie。
 * 只在接口明确返回登录失效时调用，不做定时检查；同一时间只跑一个续期流程，
 * 失败后在 60 秒内复用失败结果，避免多处并发请求同时打 B 站。
 */
export function refreshAccountIfNeeded() {
  if (refreshing) return refreshing
  if (lastFailure && Date.now() - lastFailureAt < 60_000) return Promise.resolve(lastFailure)

  const account = loadAccount()
  if (!account) return Promise.resolve({ ok: false, code: "NO_ACCOUNT", message: "当前未登录 B 站" })
  if (!account.refreshToken) return Promise.resolve({ ok: false, code: "NO_REFRESH_TOKEN", message: "没有 refresh_token，请重新扫码登录" })

  refreshing = (async () => {
    try {
      const result = await refreshLoginCookies(account)
      if (!result.ok) {
        const failure = { ok: false, code: result.code, message: biliErrorText(result.code, result.message, "Cookie 续期失败") }
        lastFailure = failure
        lastFailureAt = Date.now()
        globalThis.logger?.warn?.(`[bili-plugin] B站 Cookie 自动续期失败：${failure.message}`)
        return failure
      }

      // 续期期间用户可能已经登出，不能把旧账号重新写回去
      if (!loadAccount()) return { ok: false, code: "NO_ACCOUNT", message: "账号已登出，放弃保存续期结果" }

      const now = Date.now()
      const updated = {
        ...account,
        cookies: { ...account.cookies, ...result.cookies },
        refreshToken: result.refreshToken || account.refreshToken,
        sessdataExpiresAt: result.sessdataExpiresAt || null,
        lastRefreshAt: now,
        updatedAt: now,
      }
      try {
        saveAccount(updated)
      } catch (err) {
        const failure = { ok: false, code: "SAVE", message: `续期成功但保存失败：${String(err.message || err).slice(0, 120)}` }
        lastFailure = failure
        lastFailureAt = Date.now()
        globalThis.logger?.error?.("[bili-plugin] B站 Cookie 续期后保存失败", err)
        return failure
      }

      lastFailure = null
      lastFailureAt = 0
      globalThis.logger?.mark?.("[bili-plugin] B站登录 Cookie 已自动续期")
      return { ok: true, refreshed: true, message: "Cookie 已续期", account: updated }
    } catch (err) {
      const failure = { ok: false, code: "UNEXPECTED", message: `续期异常：${String(err.message || err).slice(0, 120)}` }
      lastFailure = failure
      lastFailureAt = Date.now()
      return failure
    }
  })().finally(() => {
    refreshing = null
  })

  return refreshing
}
