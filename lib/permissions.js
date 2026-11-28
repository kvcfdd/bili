/** 主人、群主或群管理员可以管理当前聊天的订阅与推送开关 */
export function canManageChat(event) {
  if (!event) return false
  if (event.isMaster) return true
  if (!event.isGroup) return false
  if (event.member?.is_owner || event.member?.is_admin) return true
  return String(event.group?.owner_id || "") === String(event.user_id)
}
