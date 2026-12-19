import net from 'net'
import { requireAdmin } from '../../utils/auth.js'
import { addToBlacklist, normalizeBlacklistIp } from '../../utils/ipBlacklist.js'

export default defineEventHandler(async (event) => {
  try {
    await requireAdmin(event)

    const body = await readBody(event)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw createError({ statusCode: 400, message: '请求体格式错误' })
    }
    const rawIp = typeof body.ip === 'string' ? body.ip.trim() : ''
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 200) : ''

    if (!rawIp) {
      throw createError({
        statusCode: 400,
        message: '请输入 IP 地址'
      })
    }

    const ip = normalizeBlacklistIp(rawIp)
    if (!net.isIP(ip)) {
      throw createError({
        statusCode: 400,
        message: 'IP 地址格式不正确'
      })
    }

    const result = await addToBlacklist(ip, reason || '手动添加')
    if (!result.success) {
      throw createError({
        statusCode: 400,
        message: result.error
      })
    }

    return {
      success: true,
      message: `IP ${ip} 已添加到黑名单`,
      data: result.record
    }
  } catch (error) {
    if (error.statusCode) {
      throw error
    }

    console.error('[Blacklist] 添加黑名单失败:', error)
    throw createError({
      statusCode: 500,
      message: '添加黑名单失败'
    })
  }
})
