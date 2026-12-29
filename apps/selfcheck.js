import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { pathToFileURL } from "node:url"
import { getConfig, configInfo, isPushEnabled } from "../lib/config.js"
import { loadAccount } from "../lib/account.js"
import { loadSubscriptions } from "../lib/subscriptions.js"
import { getOnlineBot } from "../lib/bot-status.js"
import { fetchCookieInfo, fetchNav } from "../lib/bili-api.js"
import { getLastPushRun } from "../lib/push.js"
import { biliErrorText } from "../lib/errors.js"
import { formatSize } from "../lib/format.js"
import { dataDir, pluginRoot, videoDir } from "../lib/paths.js"

const execFileAsync = promisify(execFile)
const RE_SELF_CHECK = /^#(?:bili|B站)\s*自检(?:\s+(.*))?$/i

function formatTime(ms) {
  if (!ms) return "未知"
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return "未知"
  return date.toLocaleString("zh-CN", { hour12: false })
}

function botOnline(selfId) {
  return Boolean(getOnlineBot(selfId))
}

async function scanVideoCache() {
  const result = { files: 0, bytes: 0, oldest: 0, tmpFiles: 0 }
  try {
    const entries = await fsp.readdir(videoDir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name === ".tmp") {
        try {
          result.tmpFiles = (await fsp.readdir(path.join(videoDir, entry.name))).length
        } catch {}
        continue
      }
      if (!entry.isFile()) continue
      try {
        const stat = await fsp.stat(path.join(videoDir, entry.name))
        result.files++
        result.bytes += stat.size
        if (!result.oldest || stat.mtimeMs < result.oldest) result.oldest = stat.mtimeMs
      } catch {}
    }
  } catch {}
  return result
}

async function checkBinary(name) {
  try {
    const { stdout } = await execFileAsync(name, ["-version"], { timeout: 3000, windowsHide: true })
    return String(stdout || "").split(/\r?\n/)[0].trim() || "可用"
  } catch (err) {
    if (err?.code === "ENOENT") return "未安装或不在 PATH"
    return `检查失败：${String(err?.message || err).slice(0, 80)}`
  }
}

async function scanAgentAssets() {
  const result = { manifest: false, tools: [], skills: 0 }
  const agentDir = path.join(pluginRoot, "agent")

  try {
    result.manifest = Boolean((await fsp.readFile(path.join(agentDir, "plugin.yaml"), "utf8")).trim())
  } catch {}

  try {
    const entries = await fsp.readdir(path.join(agentDir, "tools"), { withFileTypes: true })
    const files = entries
      .filter(entry => entry.isFile() && entry.name.endsWith(".js"))
      .map(entry => entry.name)
      .sort()
    for (const name of files) {
      try {
        const mod = await import(pathToFileURL(path.join(agentDir, "tools", name)).href)
        const tool = mod.default
        if (!tool || typeof tool.execute !== "function") {
          result.tools.push(`${name}: 缺少默认导出或 execute`)
          continue
        }
        let enabled = true
        if (typeof tool.enabled === "function") {
          try {
            enabled = Boolean(tool.enabled())
          } catch {
            enabled = false
          }
        }
        result.tools.push(`${tool.name || name}: ${enabled ? "启用" : "停用"}${tool.permission ? ` / ${tool.permission}` : ""}`)
      } catch (err) {
        result.tools.push(`${name}: 载入失败（${String(err?.message || err).slice(0, 60)}）`)
      }
    }
  } catch {}

  try {
    const entries = await fsp.readdir(path.join(agentDir, "skills"), { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      try {
        await fsp.access(path.join(agentDir, "skills", entry.name, "SKILL.md"))
        result.skills++
      } catch {}
    }
  } catch {}

  return result
}

function accountSection(account) {
  if (!account) return ["账号：未登录（发送 #bili登录 扫码）"]
  const lines = ["账号：已登录"]
  lines.push(`昵称：${account.uname || "未知"}（UID ${account.uid || "未知"}）`)
  lines.push(`Cookie：${account.cookies?.SESSDATA ? "已保存" : "缺少 SESSDATA"} / ${account.cookies?.bili_jct ? "bili_jct 已保存" : "缺少 bili_jct"}`)
  lines.push(`续期令牌：${account.refreshToken ? `已保存（${String(account.refreshToken).length} 字符）` : "缺失，无法自动续期"}`)
  lines.push(`登录时间：${formatTime(account.loginAt)}`)
  if (account.lastRefreshAt) lines.push(`最近续期：${formatTime(account.lastRefreshAt)}`)
  if (account.sessdataExpiresAt) lines.push(`SESSDATA 到期：${formatTime(account.sessdataExpiresAt)}${account.sessdataExpiresAt <= Date.now() ? "（已过期）" : ""}`)
  return lines
}

function subscriptionSection(subs) {
  if (!subs.length) return ["订阅：暂无"]
  const byBot = new Map()
  const uids = new Set()
  let stale = 0
  const now = Math.floor(Date.now() / 1000)
  for (const sub of subs) {
    uids.add(String(sub.uid))
    const id = String(sub.selfId || "")
    if (!byBot.has(id)) byBot.set(id, 0)
    byBot.set(id, byBot.get(id) + 1)
    if (!sub.lastCheckAt || now - Number(sub.lastCheckAt) > 3600) stale++
  }
  const offlineBots = [...byBot].filter(([id]) => !botOnline(id))
  const lines = ["订阅：", `总数：${subs.length} 条 / ${uids.size} 个 UP`, `覆盖 Bot：${byBot.size} 个${offlineBots.length ? `，其中 ${offlineBots.length} 个离线` : "，全部在线"}`]
  let shown = 0
  for (const [id, count] of byBot) {
    if (shown++ >= 8) {
      lines.push(`  ……另有 ${byBot.size - 8} 个 Bot`)
      break
    }
    lines.push(`  Bot ${id}：${count} 条${botOnline(id) ? "" : "（离线，等待上线）"}`)
  }
  if (stale) lines.push(`超过 1 小时未检查：${stale} 条`)
  return lines
}

async function videoSection() {
  const cache = await scanVideoCache()
  if (!cache.files && !cache.tmpFiles) return ["视频缓存：空"]
  const lines = [`视频缓存：${cache.files} 个文件 / ${formatSize(cache.bytes)}`]
  if (cache.oldest) lines.push(`最旧文件：${formatTime(cache.oldest)}`)
  if (cache.tmpFiles) lines.push(`临时残留：${cache.tmpFiles} 个（.tmp）`)
  return lines
}

async function agentSection() {
  const assets = await scanAgentAssets()
  const lines = [`Agent：plugin.yaml ${assets.manifest ? "已配置" : "缺失或为空"} / 技能 ${assets.skills} 个`]
  if (assets.tools.length) lines.push(`工具：${assets.tools.join("；")}`)
  else lines.push("工具：无")
  return lines
}

function pushSection() {
  const last = getLastPushRun()
  if (!last) return ["最近推送：本次进程尚未检查"]
  const stats = last.stats || {}
  const lines = [`最近推送：${formatTime(last.at)}`]
  if (stats.empty) {
    lines.push("结果：没有订阅")
  } else {
    lines.push(`结果：检查 ${stats.checked || 0} / 推送 ${stats.sent || 0} / 获取失败 ${stats.fetchFailed || 0} / 发送失败 ${stats.sendFailed || 0} / 离线等待 ${stats.offline || 0}`)
  }
  if (stats.errors?.length) lines.push(`错误：${stats.errors.slice(0, 3).join("；")}`)
  return lines
}

function configSection() {
  const config = getConfig()
  const info = configInfo()
  const lines = [`配置文件：${info.userConfig.exists ? `已生成（${formatSize(info.userConfig.size)}）` : "未生成，使用默认值"}`]
  lines.push(`定时推送：${isPushEnabled(config.push?.enable) ? "开启" : "关闭"} / cron ${config.push?.cron || "默认"}（修改后需重启生效）`)
  lines.push(`动态宫格拼图：${isPushEnabled(config.push?.imageGrid) ? "开启" : "关闭"}`)
  lines.push(`视频下载：上限 ${config.video?.maxSizeMB || 50} MB / 并发 ${config.video?.maxConcurrent || 1}`)
  return lines
}

async function networkSection(account) {
  if (!account) return ["接口：未登录，跳过"]
  try {
    const lines = []
    const nav = await fetchNav(account.cookies)
    if (nav.ok) lines.push(`接口：正常（${nav.data.uname || "未知"} / LV${nav.data.level_info?.current_level ?? 0}）`)
    else lines.push(`接口：${biliErrorText(nav.code, nav.message, "检查失败")}`)

    const info = await fetchCookieInfo(account.cookies)
    if (info.ok) lines.push(`Cookie 检查：${info.needRefresh ? "B站建议续期（接口返回登录失效时会自动续期）" : "有效"}`)
    else if (info.code !== -101) lines.push(`Cookie 检查：${biliErrorText(info.code, info.message, "检查失败")}`)
    return lines
  } catch (err) {
    return [`接口：检查失败（${String(err.message || err).slice(0, 100)}）`]
  }
}

export class BiliSelfCheck extends plugin {
  constructor() {
    super({
      name: "bili-自检",
      dsc: "B站插件状态自检",
      event: "message",
      priority: 5000,
      rule: [{ reg: RE_SELF_CHECK, fnc: "check", permission: "master" }],
    })
  }

  async check(e) {
    const arg = RE_SELF_CHECK.exec(e.msg)?.[1] || ""
    const withNetwork = /网络|online|net/i.test(arg)
    const account = loadAccount()
    const subs = loadSubscriptions()
    let version = "未知"
    try {
      version = JSON.parse(fs.readFileSync(path.join(pluginRoot, "package.json"), "utf8")).version || version
    } catch {}

    const lines = ["【B站插件自检】", `插件版本：${version} / Node ${process.version}`, `插件目录：${pluginRoot}`, `数据目录：${dataDir}`, "", ...configSection(), "", ...accountSection(account), ...subscriptionSection(subs.subs), ...pushSection(), "", ...(await videoSection()), ...(await agentSection())]
    lines.push("", `FFmpeg：${await checkBinary("ffmpeg")}`, `FFprobe：${await checkBinary("ffprobe")}`)
    if (withNetwork) lines.push("", ...(await networkSection(account)))

    const text = lines.join("\n")
    try {
      await e.reply(text.length > 3000 ? `${text.slice(0, 3000)}…` : text)
    } catch (err) {
      logger.error("[bili-plugin] 发送自检结果失败", err)
    }
  }
}
