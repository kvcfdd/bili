/** B 站相关接口 */
export const BILI_URL = {
  qrGenerate: "https://passport.bilibili.com/x/passport-login/web/qrcode/generate",
  qrPoll: "https://passport.bilibili.com/x/passport-login/web/qrcode/poll",
  nav: "https://api.bilibili.com/x/web-interface/nav",
  logout: "https://passport.bilibili.com/login/exit/v2",
  finger: "https://api.bilibili.com/x/frontend/finger/spi/",
  userCard: "https://api.bilibili.com/x/web-interface/card",
  search: "https://api.bilibili.com/x/web-interface/wbi/search/type",
  videoView: "https://api.bilibili.com/x/web-interface/view",
  playUrl: "https://api.bilibili.com/x/player/playurl",
  dynamicSpace: "https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space",
}

/** 插件统一使用的 User-Agent */
export const DEFAULT_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"

/** 扫码轮询状态码 */
export const QR_STATUS = {
  success: 0,
  notScanned: 86101,
  scanned: 86090,
  expired: 86038,
}
