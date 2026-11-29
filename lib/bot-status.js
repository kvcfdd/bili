/**
 * 判断订阅记录里的 Bot 是否真的在线。
 * OneBot 断线后不会立刻从 Bot 全局删除，单看 Bot[uin] 会误判；
 * 有 ws 时以 readyState === 1（OPEN）为准，没有 ws 的适配器按存在即在线处理。
 */
export function getOnlineBot(selfId) {
  const id = String(selfId || "")
  if (!id) return null
  let bot = null
  try {
    bot = Bot?.[id] || null
  } catch {
    return null
  }
  if (!bot) return null
  if (bot.adapter?.stopped === true) return null
  const ws = bot.ws
  if (ws && typeof ws.readyState === "number" && ws.readyState !== 1) return null
  return bot
}
