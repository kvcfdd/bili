---
name: bili-video
description: 搜索 B 站视频，并把指定 BV/av/链接的视频发送到当前聊天。需要搜 B 站视频、找视频、发视频时使用。
allowed-tools: bili_search_videos bili_send_video
---

# B站视频

- 搜索：调用 `bili_search_videos(keyword, limit)`，展示标题、UP、BV、时长、链接。
- 发送：调用 `bili_send_video(video)`，只传 BV 号、av 号或视频链接。
- 用户按搜索结果序号选择时，取对应结果的 BV 号，不要把序号传给发送工具。
- 工具预计不超过 20 MB 时同步等待，超过则后台发送；工具返回成功后才能说已发送。
