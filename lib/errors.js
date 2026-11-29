/** B 站常见错误码 → 用户可执行提示。code 既可能是数字也可能是字符串（NETWORK/EMPTY 等）。 */
const BILI_ERROR_HINTS = {
  [-101]: "登录已失效，请发送 #bili登录 重新扫码",
  [-111]: "CSRF 校验失败（bili_jct 不正确），请重新登录",
  [-352]: "触发 B 站风控，请稍后重试；仍失败可先 #bili登录",
  [-403]: "访问被限制，可能触发风控，请稍后重试",
  [-404]: "目标不存在或已删除",
  [-412]: "触发 B 站风控（HTTP 412），请稍后重试",
  403: "访问被限制，可能触发风控，请稍后重试",
  404: "目标不存在或已删除",
  12002: "评论区已关闭",
  12015: "访问被限制，可能触发风控，请稍后重试",
  12025: "内容包含敏感词，被 B 站拒绝",
}

/** 取错误码对应的提示；没有映射时返回空串 */
export function biliErrorHint(code) {
  const key = Number(code)
  if (!Number.isFinite(key)) return ""
  return BILI_ERROR_HINTS[key] || ""
}

/**
 * 组合「可执行提示 + 接口原始信息」。
 * 有映射时优先给提示，原始 message 只作为括号补充，避免用户只看到一串 code。
 */
export function biliErrorText(code, message, fallback = "请求失败") {
  const hint = biliErrorHint(code)
  const detail = String(message || "").trim()
  if (hint) return detail && detail !== hint ? `${hint}（${detail}）` : hint
  return detail || fallback
}

/** 网络/未知异常统一转文案；timeout 用于区分请求超时与下载超时 */
export function errorText(err, timeout = "请求超时") {
  if (!err) return "未知错误"
  if (err.name === "TimeoutError" || err.name === "AbortError") return timeout
  return String(err.message || err).slice(0, 160)
}

/** 登录态相关错误 */
export function isBiliLoginError(code) {
  return Number(code) === -101
}

/** 风控相关错误 */
export function isBiliRiskError(code) {
  return [-352, -403, -412, 403, 12015].includes(Number(code))
}
