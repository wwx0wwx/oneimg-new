import { requireAdmin } from '../../utils/auth.js'
import { getUploadPolicy, saveUploadPolicy } from '../../utils/uploadPolicy.js'

export default defineEventHandler(async (event) => {
  await requireAdmin(event)
  const body = await readBody(event)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw createError({ statusCode: 400, message: '请求体格式错误' })
  }
  const current = await getUploadPolicy()
  const next = { ...current, ...body, revision: body.revision }
  for (const field of ['sizeLimits', 'limits', 'processing', 'contentSafety']) {
    if (body[field] && typeof body[field] === 'object' && !Array.isArray(body[field])) {
      next[field] = { ...current[field], ...body[field] }
    } else {
      next[field] = { ...current[field] }
    }
  }
  const providers = { ...current.contentSafety.providers }
  for (const [name, patch] of Object.entries(body.contentSafety?.providers || {})) {
    if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
      providers[name] = { ...providers[name], ...patch }
    }
  }
  next.contentSafety.providers = providers
  const saved = await saveUploadPolicy(next, { requireRevision: true })
  return { success: true, message: '上传策略已保存', data: saved }
})
