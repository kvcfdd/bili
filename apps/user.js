import { queryAccount, normalizeAccountQuery, accountQueryUsage } from "../lib/account-query.js"

const RE_QUERY = /^#(?:bili|B站)\s*查账号\s*(.*)$/i

export class BiliUser extends plugin {
  constructor() {
    super({
      name: "bili-账号查询",
      dsc: "根据昵称或 UID 查询 B 站账号信息",
      event: "message",
      priority: 5000,
      rule: [{ reg: RE_QUERY, fnc: "query" }],
    })
  }

  async query(e) {
    const input = RE_QUERY.exec(e.msg)?.[1] || ""
    if (!normalizeAccountQuery(input)) {
      await e.reply(accountQueryUsage())
      return
    }

    const result = await queryAccount(input)
    if (!result.ok) {
      await e.reply(result.text)
      return
    }
    if (result.type === "detail") {
      const message = [result.text]
      if (result.face) message.push(segment.image(result.face))
      await e.reply(message)
      return
    }
    await e.reply(result.text)
  }
}
