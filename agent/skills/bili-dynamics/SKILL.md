---
name: bili-dynamics
description: 查看或修改当前bot + 当前聊天的B站UP主动态推送。需要增加或删除当前聊天的B站UP主动态推送时使用。
allowed-tools: bili_list_dynamic_subs bili_query_account bili_set_dynamic_push
---

# B站动态推送

作用域是当前bot在当前聊天的订阅。只有bot_owner、群主或群管理员能开启/关闭，其他成员只能查看。

- 查看：调用 `bili_list_dynamic_subs`，按「名称（UID）」返回。
- 开启：确定 UID 后调用 `bili_set_dynamic_push(uid, true)`。用户给昵称时先用 `bili_query_account` 查 UID；出现多个候选时让用户选择，不要猜。
- 关闭：用户给 UID，或从订阅列表匹配到 UID 后，调用 `bili_set_dynamic_push(uid, false)`。

规则：只用 UID 操作，不使用列表序号；不要编造 UID；如实转述工具结果；首订不补历史动态。
