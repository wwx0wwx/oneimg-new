import { randomUUID } from 'node:crypto'
import { getCookie, setCookie, deleteCookie } from 'h3'
import { verifyToken, extractToken } from './jwt.js'

// 浏览器原生视频请求不能附带 Bearer。仅给当前浏览器授权已打开的视频，
// 不把登录凭证或播放票据放进可复制的 URL。每次分段读取仍验证账号状态。
const grants = new Map()
const cookie = 'oneimg-play'
function clean() {
  for (const [id, entry] of grants) if (entry.until < Date.now()) grants.delete(id)
}
export function grantPlayback(event, uuid) {
  clean()
  const token = extractToken(event)
  let id = getCookie(event, cookie)
  if (grants.get(id)?.token !== token) {
    id = randomUUID()
    if (grants.size >= 1024) grants.delete(grants.keys().next().value)
    grants.set(id, { token, videos: new Set() })
  }
  const grant = grants.get(id)
  grant.until = Date.now() + 3600000
  if (grant.videos.size >= 512 && !grant.videos.has(uuid)) {
    grant.videos.delete(grant.videos.values().next().value)
  }
  grant.videos.add(uuid)
  const isHttps = !!event.node.req.socket.encrypted
    || (process.env.TRUST_PROXY === '1' && getHeader(event, 'x-forwarded-proto') === 'https')
  setCookie(event, cookie, id, { path: '/', sameSite: 'strict', httpOnly: true,
    secure: isHttps, maxAge: 3600 })
}
export async function playbackUser(event, uuid) {
  const grant = grants.get(getCookie(event, cookie))
  if (!grant || grant.until < Date.now() || !grant.videos.has(uuid)) return null
  return verifyToken(grant.token)
}
export function revokePlayback(event) {
  grants.delete(getCookie(event, cookie))
  deleteCookie(event, cookie, { path: '/' })
}
