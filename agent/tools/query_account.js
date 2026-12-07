import { queryAccount } from "../../lib/account-query.js"

export default {
  name: "bili_query_account",
  description: "根据 B 站昵称查询账号信息，返回UID、等级、粉丝、获赞、关注、投稿、认证、签名和主页。",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "B 站昵称。" },
    },
    required: ["query"],
  },
  async execute(args) {
    const query = String(args?.query || "").trim()
    if (!query) return { text: "请提供 B 站昵称。" }
    const result = await queryAccount(query)
    return { text: result.text }
  },
}
