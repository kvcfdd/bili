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
  cookieInfo: "https://passport.bilibili.com/x/passport-login/web/cookie/info",
  cookieRefresh: "https://passport.bilibili.com/x/passport-login/web/cookie/refresh",
  cookieConfirm: "https://passport.bilibili.com/x/passport-login/web/confirm/refresh",
  correspond: "https://www.bilibili.com/correspond/1/",
}

/** Cookie 刷新 correspondPath 使用的 RSA 公钥 */
export const BILI_RSA_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDLgd2OAkcGVtoE3ThUREbio0Eg
Uc/prcajMKXvkCKFCWhJYJcLkcM2DKKcSeFpD/j6Boy538YXnR6VhcuUJOhH2x71
nzPjfdTcqMz7djHum0qSZA0AyCBDABUqCrfNgCiJ00Ra7GmRj+YCK1NJEuewlb40
JNrRuoEUXpabUzGB8QIDAQAB
-----END PUBLIC KEY-----`

/** 插件统一使用的 User-Agent */
export const DEFAULT_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"

/** 扫码轮询状态码 */
export const QR_STATUS = {
  success: 0,
  notScanned: 86101,
  scanned: 86090,
  expired: 86038,
}
