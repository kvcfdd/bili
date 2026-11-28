import { queryAccount } from "../../lib/account-query.js"

export default {
  name: "bili_query_account",
  description: "根据 B 站昵称或 UID 查询账号信息，返回等级、粉丝、获赞、关注、投稿、认证、签名和主页。",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "B 站昵称或数字 UID。" },
    },
    required: ["query"],
  },
  async execute(args) {
    const query = String(args?.query || "").trim()
    if (!query) return { text: "请提供 B 站昵称或数字 UID。" }
    const result = await queryAccount(query)
    return { text: result.text }
  },
}
