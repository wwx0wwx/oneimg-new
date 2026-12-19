import db from '../../utils/db.js'
import { generateToken } from '../../utils/jwt.js'
import { requireAuthUser } from '../../utils/auth.js'

export default defineEventHandler(async (event) => {
  try {
    const user = await requireAuthUser(event)
    const body = await readBody(event)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw createError({ statusCode: 400, message: '请求体格式错误' })
    }
    if (typeof body.username !== 'string') {
      throw createError({ statusCode: 400, message: '用户名格式错误' })
    }
    const username = body.username.trim()

    if (!username) {
      throw createError({
        statusCode: 400,
        message: '请输入新用户名'
      })
    }

    if (username.length < 3 || username.length > 64) {
      throw createError({
        statusCode: 400,
        message: '用户名长度需为 3 到 64 位'
      })
    }

    if (/[\u0000-\u001f\u007f<>]/.test(username)) {
      throw createError({
        statusCode: 400,
        message: '用户名包含不支持的字符'
      })
    }

    if (username === user.username) {
      return {
        success: true,
        message: '用户名未变化',
        data: { username }
      }
    }

    const existingUser = await db.users.findOne({ username })
    if (existingUser) {
      throw createError({ statusCode: 400, message: '用户名已存在' })
    }

    await db.users.update(
      { _id: user._id },
      {
        $set: {
          username,
          updatedAt: new Date().toISOString(),
          // 改名同时撤销旧 token（显式 +1，兼容无该字段的存量用户）
          tokenVersion: (user.tokenVersion || 1) + 1
        }
      }
    )

    // 同步冗余用户名字段，避免媒体列表和 API Key 长期显示旧名
    await Promise.all([
      db.images.update({ ownerId: user._id }, { $set: { ownerName: username, uploadedBy: username } }, { multi: true }),
      db.apikeys.update({ ownerUserId: user._id }, { $set: { ownerUsername: username } }, { multi: true })
    ]).catch(() => {})

    const newToken = await generateToken({
      userId: user._id,
      username,
      role: user.role || 'user'
    })

    return {
      success: true,
      message: '用户名修改成功',
      data: {
        token: newToken,
        username
      }
    }
  } catch (error) {
    if (error.statusCode) {
      throw error
    }

    console.error('[Account] 修改用户名失败:', error)
    throw createError({
      statusCode: 500,
      message: '修改用户名失败'
    })
  }
})
