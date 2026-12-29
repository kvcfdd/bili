import fs from "node:fs"
import path from "node:path"
import YAML from "yaml"
import { configDir } from "./paths.js"

const defaultFile = path.join(configDir, "default_config.yaml")
const userFile = path.join(configDir, "config.yaml")

function readYaml(file) {
  try {
    if (!fs.existsSync(file)) return {}
    const data = YAML.parse(fs.readFileSync(file, "utf8"))
    return data && typeof data === "object" ? data : {}
  } catch (err) {
    logger.error(`[bili-plugin] 读取配置文件失败：${file}`, err)
    return {}
  }
}

/** 首次启动时生成用户配置文件，方便直接编辑 */
export function ensureConfig() {
  if (fs.existsSync(userFile)) return
  try {
    fs.mkdirSync(configDir, { recursive: true })
    fs.copyFileSync(defaultFile, userFile)
    logger.debug(`[bili-plugin] 已生成配置文件：${userFile}`)
  } catch (err) {
    logger.error("[bili-plugin] 生成配置文件失败", err)
  }
}

function isPlainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value)
}

function mergeConfig(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) return override === undefined ? base : override
  const result = { ...base }
  for (const [key, value] of Object.entries(override)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue
    result[key] = isPlainObject(value) && isPlainObject(result[key]) ? mergeConfig(result[key], value) : value
  }
  return result
}

function fileStamp(file) {
  try {
    const stat = fs.statSync(file)
    return `${stat.mtimeMs}:${stat.size}`
  } catch {
    return "missing"
  }
}

let configCache = null

/** 读取配置：默认配置打底，用户配置优先（对象逐层合并），按文件时间戳复用 */
export function getConfig() {
  ensureConfig()
  const stamp = `${fileStamp(defaultFile)}|${fileStamp(userFile)}`
  if (configCache?.stamp === stamp) return configCache.value
  const value = mergeConfig(readYaml(defaultFile), readYaml(userFile))
  configCache = { stamp, value }
  return value
}

/** 配置文件状态，供自检使用 */
export function configInfo() {
  const info = file => {
    try {
      const stat = fs.statSync(file)
      return { exists: true, size: stat.size, mtime: stat.mtimeMs }
    } catch {
      return { exists: false, size: 0, mtime: 0 }
    }
  }
  return { defaultFile, userFile, defaultConfig: info(defaultFile), userConfig: info(userFile) }
}

/** 推送相关开关，兼容布尔、数字和字符串写法 */
export function isPushEnabled(value) {
  return !(value === false || value === 0 || ["0", "false", "off"].includes(String(value).trim().toLowerCase()))
}

/** 单条动态最终发送的图片上限 */
export function getPushImageLimit(push) {
  const limit = Number(push?.imageLimit)
  return Number.isFinite(limit) ? Math.max(0, Math.min(9, Math.trunc(limit))) : 4
}
