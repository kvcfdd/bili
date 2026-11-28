import path from "node:path"
import { fileURLToPath } from "node:url"

const libDir = path.dirname(fileURLToPath(import.meta.url))

/** 插件根目录 */
export const pluginRoot = path.resolve(libDir, "..")

/** 插件配置目录 */
export const configDir = path.join(pluginRoot, "config")

/** 运行时数据目录 */
export const dataDir = path.join(pluginRoot, "data")

/** 下载视频的持久缓存目录，交由宿主定时维护清理 */
export const videoDir = path.resolve(pluginRoot, "../../data/bili/video")

/** 视频下载过程中的临时工作目录 */
export const videoWorkDir = path.join(videoDir, ".tmp")
