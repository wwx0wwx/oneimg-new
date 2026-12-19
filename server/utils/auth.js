import { verifyToken, extractToken } from './jwt.js'

export const USER_ROLES = {
  ADMIN: 'admin',
  USER: 'user',
  ANONYMOUS: 'anonymous'
}

export const MEDIA_VISIBILITY = {
  PUBLIC: 'public',
  PRIVATE: 'private'
}

export function normalizeUserRole(role = USER_ROLES.USER) {
  return role === USER_ROLES.ADMIN ? USER_ROLES.ADMIN : USER_ROLES.USER
}

export function sanitizeUser(user = {}) {
  return {
    id: user._id,
    username: user.username,
    role: normalizeUserRole(user.role),
    status: user.status || 'active',
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    lastLoginAt: user.lastLoginAt || null
  }
}

export async function getAuthUser(event) {
  const token = extractToken(event)
  if (!token) return null
  // verifyToken 内部已完成用户查询（含禁用状态与 tokenVersion 撤销校验）
  // 并附带常用用户字段，这里直接复用，避免每个请求查两次库
  const decoded = await verifyToken(token)
  if (!decoded?.userId) return null
  return decoded
}

const PASSWORD_CHANGE_ALLOWLIST = new Set([
  '/api/admin/password',
  '/api/auth/verify',
  '/api/auth/logout',
  '/api/auth/login'
])

export async function requireAuthUser(event, { allowPendingPasswordChange = false } = {}) {
  const user = await getAuthUser(event)
  if (!user) {
    throw createError({ statusCode: 401, message: '未登录或登录已失效' })
  }
  const path = String(event.path || '').split('?')[0]
  if (!allowPendingPasswordChange && user.requirePasswordChange && !PASSWORD_CHANGE_ALLOWLIST.has(path)) {
    throw createError({ statusCode: 403, message: '请先修改初始密码后再继续操作' })
  }
  event.context.authUser = user
  return user
}

export async function requireAdmin(event) {
  const user = await requireAuthUser(event)
  if (normalizeUserRole(user.role) !== USER_ROLES.ADMIN) {
    throw createError({ statusCode: 403, message: '需要管理员权限' })
  }
  return user
}

export function isAdminUser(user = {}) {
  return normalizeUserRole(user.role) === USER_ROLES.ADMIN
}

export function getActorFromUser(user = null) {
  if (!user) {
    return {
      id: null,
      username: '匿名用户',
      role: USER_ROLES.ANONYMOUS
    }
  }

  return {
    id: user._id,
    username: user.username,
    role: normalizeUserRole(user.role)
  }
}

export function getMediaOwnerFromUser(user = null) {
  const actor = getActorFromUser(user)
  return {
    id: actor.id,
    name: actor.username,
    role: actor.role
  }
}

export function canManageMedia(user, media) {
  if (!user || !media) return false
  if (isAdminUser(user)) return true
  return !!media.ownerId && media.ownerId === user._id
}

export function canViewMedia(user, media) {
  if (!media || media.isDeleted || media.isNsfw) return false
  // 审核进行中(pending)或审核失败(failed)：对非所有者/管理员不可见。
  // failed 不 fail-open——提供商故障不能让待审内容重新公开（S1）
  if (media.moderationStatus === 'pending' || media.moderationStatus === 'failed') {
    if (!user) return false
    return isAdminUser(user) || media.ownerId === user._id
  }
  if (media.visibility !== MEDIA_VISIBILITY.PRIVATE) return true
  if (!user) return false
  return isAdminUser(user) || media.ownerId === user._id
}

export function resolveUploadRole(user = null) {
  if (!user) return USER_ROLES.ANONYMOUS
  return isAdminUser(user) ? USER_ROLES.ADMIN : USER_ROLES.USER
}

