import fs from "node:fs"
import path from "node:path"
import { dataDir } from "./paths.js"

const accountFile = path.join(dataDir, "account.json")

/** Cookie 字典转请求头 */
export function cookieString(cookies = {}) {
  return Object.entries(cookies)
    .filter(([name, value]) => name && value)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ")
}

/** 读取已保存的账号，未登录时返回 null */
export function loadAccount() {
  try {
    if (!fs.existsSync(accountFile)) return null
    const account = JSON.parse(fs.readFileSync(accountFile, "utf8"))
    if (!account?.cookies || !account.cookies.SESSDATA) return null
    return account
  } catch (err) {
    logger.error("[bili-plugin] 读取账号数据失败", err)
    return null
  }
}

/** 保存账号数据：先写临时文件再替换，避免写入中断导致文件损坏 */
export function saveAccount(account) {
  fs.mkdirSync(dataDir, { recursive: true })
  const tempFile = `${accountFile}.tmp`
  fs.writeFileSync(tempFile, JSON.stringify(account, null, 2), "utf8")
  try {
    fs.renameSync(tempFile, accountFile)
  } catch {
    fs.copyFileSync(tempFile, accountFile)
    fs.rmSync(tempFile, { force: true })
  }
  try {
    fs.chmodSync(accountFile, 0o600)
  } catch {}
}

/** 删除已保存的账号 */
export function clearAccount() {
  try {
    fs.rmSync(accountFile, { force: true })
    return true
  } catch (err) {
    logger.error("[bili-plugin] 删除账号数据失败", err)
    return false
  }
}
