import bcrypt from 'bcryptjs'
import { v4 as uuidv4 } from 'uuid'
import db from '../../utils/db.js'
import { requireAdmin, sanitizeUser, USER_ROLES } from '../../utils/auth.js'

export default defineEventHandler(async (event) => {
  await requireAdmin(event)
  const body = await readBody(event)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw createError({ statusCode: 400, message: '请求体格式错误' })
  }
  if (typeof body.username !== 'string' || typeof body.password !== 'string') {
    throw createError({ statusCode: 400, message: '用户名和密码格式错误' })
  }
  const username = body.username.trim()
  // 密码不做 trim：首尾空格是密码的一部分（与自助改密行为一致）
  const password = body.password

  if (username.length < 3 || username.length > 64) {
    throw createError({ statusCode: 400, message: '用户名长度需为 3 到 64 位' })
  }
  if (/[\u0000-\u001f\u007f<>]/.test(username)) {
    throw createError({ statusCode: 400, message: '用户名包含不支持的字符' })
  }
  if (password.length < 8 || password.length > 128) {
    throw createError({ statusCode: 400, message: '密码长度需为 8 到 128 位' })
  }

  const exists = await db.users.findOne({ username })
  if (exists) {
    throw createError({ statusCode: 400, message: '用户名已存在' })
  }

  const user = {
    _id: uuidv4(),
    username,
    password: await bcrypt.hash(password, 10),
    role: USER_ROLES.USER,
    status: 'active',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }

  await db.users.insert(user)

  return {
    success: true,
    message: '用户创建成功',
    data: sanitizeUser(user)
  }
})
