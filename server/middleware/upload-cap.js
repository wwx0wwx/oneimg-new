// 媒体缓冲区有单文件硬上限；按通道隔离并发槽位，避免匿名慢请求饿死登录/管理员上传。
const LIMITS = {
  public: 2,
  authenticated: 4,
  urlImport: 2
}

const active = {
  public: 0,
  authenticated: 0,
  urlImport: 0
}

function resolveBucket(event) {
  if (event.method !== 'POST') return null
  const path = event.path.split('?')[0]
  if (path === '/api/upload/public') return 'public'
  if (path === '/api/upload/private') return 'authenticated'
  if (path === '/api/upload/url' || path === '/api/upload/urls') return 'urlImport'
  return null
}

export default defineEventHandler(event => {
  const bucket = resolveBucket(event)
  if (!bucket) return
  if (active[bucket] >= LIMITS[bucket]) {
    throw createError({ statusCode: 429, message: '正在处理其他媒体，请稍后重试' })
  }
  active[bucket]++
  let released = false
  const release = () => {
    if (released) return
    released = true
    active[bucket] = Math.max(0, active[bucket] - 1)
  }
  event.node.res.once('close', release)
  event.node.res.once('finish', release)
})
