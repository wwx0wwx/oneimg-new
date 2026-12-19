import bcrypt from 'bcryptjs'
import db from '../../utils/db.js'
import { requireAdmin, sanitizeUser, USER_ROLES } from '../../utils/auth.js'

export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const id = getRouterParam(event, 'id')
  const body = await readBody(event)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw createError({ statusCode: 400, message: '请求体格式错误' })
  }
  const user = await db.users.findOne({ _id: id })

  if (!user) {
    throw createError({ statusCode: 404, message: '用户不存在' })
  }

  const updateData = { updatedAt: new Date().toISOString() }
  let revokeTokens = false
  let renamedTo = null

  if (body.username !== undefined) {
    if (typeof body.username !== 'string') {
      throw createError({ statusCode: 400, message: '用户名格式错误' })
    }
    const username = body.username.trim()
    if (username.length < 3 || username.length > 64) {
      throw createError({ statusCode: 400, message: '用户名长度需为 3 到 64 位' })
    }
    if (/[\u0000-\u001f\u007f<>]/.test(username)) {
      throw createError({ statusCode: 400, message: '用户名包含不支持的字符' })
    }
    if (username !== user.username) {
      const exists = await db.users.findOne({ username })
      if (exists && exists._id !== id) {
        throw createError({ statusCode: 400, message: '用户名已存在' })
      }
      updateData.username = username
      renamedTo = username
      // 仅实际改名时撤销旧 token
      revokeTokens = true
    }
  }

  if (body.password) {
    if (typeof body.password !== 'string') {
      throw createError({ statusCode: 400, message: '密码格式错误' })
    }
    // 密码不做 trim：首尾空格是密码的一部分（与自助改密行为一致）
    const plainPassword = body.password
    if (plainPassword.length < 8 || plainPassword.length > 128) {
      throw createError({ statusCode: 400, message: '密码长度需为 8 到 128 位' })
    }
    updateData.requirePasswordChange = true
    updateData.password = await bcrypt.hash(plainPassword, 10)
    // 管理员重置密码 → 撤销该用户全部旧 token（显式 +1，兼容存量无字段用户）
    updateData.tokenVersion = (user.tokenVersion || 1) + 1
  }

  if (body.status !== undefined) {
    const nextStatus = body.status === 'disabled' ? 'disabled' : 'active'
    updateData.status = nextStatus
    // 禁用账户时立即递增 tokenVersion，防止日后重新启用时旧 JWT 复活
    if (nextStatus === 'disabled') {
      revokeTokens = true
    }
  }

  if (body.role !== undefined) {
    const nextRole = body.role === USER_ROLES.ADMIN ? USER_ROLES.ADMIN : USER_ROLES.USER
    // 最后一个活跃管理员保护：兼容无 status 字段的存量管理员
    if (user.role === USER_ROLES.ADMIN && nextRole !== USER_ROLES.ADMIN) {
      const activeAdmins = await db.users.count({ role: USER_ROLES.ADMIN, status: { $ne: 'disabled' } })
      if (activeAdmins <= 1) {
        throw createError({ statusCode: 400, message: '不能降级唯一的管理员账户' })
      }
    }
    if (nextRole !== user.role) {
      updateData.role = nextRole
      // 角色变更（提权/降权）同样撤销旧 token
      revokeTokens = true
    }
  }

  if (id === admin._id && updateData.status === 'disabled') {
    throw createError({ statusCode: 400, message: '不能禁用当前管理员账户' })
  }

  if (revokeTokens && updateData.tokenVersion === undefined) {
    updateData.tokenVersion = (user.tokenVersion || 1) + 1
  }
  await db.users.update({ _id: id }, { $set: updateData })
  if (renamedTo) {
    await Promise.all([
      db.images.update({ ownerId: id }, { $set: { ownerName: renamedTo, uploadedBy: renamedTo } }, { multi: true }),
      db.apikeys.update({ ownerUserId: id }, { $set: { ownerUsername: renamedTo } }, { multi: true })
    ]).catch(() => {})
  }
  const updated = await db.users.findOne({ _id: id })


  return {
    success: true,
    message: '用户更新成功',
    data: sanitizeUser(updated)
  }
})
