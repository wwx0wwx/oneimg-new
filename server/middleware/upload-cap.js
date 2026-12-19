// 媒体缓冲区有单文件硬上限，同时限制在途请求总量。
let active = 0
export default defineEventHandler(event => {
  if (!event.path.startsWith('/api/upload/')) return
  if (active >= 2) throw createError({ statusCode: 429, message: '正在处理其他媒体，请稍后重试' })
  active++
  event.node.res.once('close', () => { active-- })
})
