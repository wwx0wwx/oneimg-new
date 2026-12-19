import { waitForDatabase } from '../utils/db.js'

// 防止服务刚监听端口时，首屏请求在数据库索引/默认记录初始化完成前抢跑
export default defineEventHandler(async (event) => {
  const path = String(event.path || '')
  if (path.startsWith('/api/') || path.startsWith('/i/')) {
    await waitForDatabase()
  }
})
