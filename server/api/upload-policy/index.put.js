import { requireAdmin } from '../../utils/auth.js'
import { getUploadPolicy, saveUploadPolicy } from '../../utils/uploadPolicy.js'

export default defineEventHandler(async (event) => {
  await requireAdmin(event)
  const body = await readBody(event)
  const current = await getUploadPolicy()
  const next = { ...current, ...body, revision: body.revision ?? current.revision }
  for (const field of ['sizeLimits', 'limits', 'processing', 'contentSafety']) {
    next[field] = { ...current[field], ...body[field] }
  }
  const providers = { ...current.contentSafety.providers }
  for (const [name, patch] of Object.entries(body.contentSafety?.providers || {})) {
    providers[name] = { ...providers[name], ...patch }
  }
  next.contentSafety.providers = providers
  const saved = await saveUploadPolicy(next)
  return { success: true, message: '上传策略已保存', data: saved }
})
