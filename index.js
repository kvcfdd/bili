import fs from "node:fs"
import path from "node:path"
import { pluginRoot } from "./lib/paths.js"
import { ensureConfig } from "./lib/config.js"
import { BiliLogin } from "./apps/login.js"
import { BiliDynamic } from "./apps/dynamic.js"
import { BiliUser } from "./apps/user.js"
import { BiliSelfCheck } from "./apps/selfcheck.js"

let version = "0.1.0"
try {
  version = JSON.parse(fs.readFileSync(path.join(pluginRoot, "package.json"), "utf8")).version || version
} catch {}

ensureConfig()

export const apps = { BiliLogin, BiliDynamic, BiliUser, BiliSelfCheck }
