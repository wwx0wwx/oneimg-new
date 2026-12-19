import db from '../../utils/db.js'
import { requireAdmin } from '../../utils/auth.js'
import { createModerationTask } from '../../utils/moderationQueue.js'
import { getUploadPolicy } from '../../utils/uploadPolicy.js'

export default defineEventHandler(async event => {
  await requireAdmin(event)
  const { id, action } = await readBody(event)
  const m = await db.images.findOne({ _id: String(id) })
  if (!m) throw createError({ statusCode: 404, message: '媒体不存在' })
  const updatedAt = new Date().toISOString()
  if (action === 'restore' && m.isDeleted) {
    const result = await db.images.update({ _id: m._id, isDeleted: true },
      { $set: { isDeleted: false, deletedAt: null, deletedBy: null, updatedAt } })
    if (result.numAffected) return { success: true }
  } else if (action === 'retry' && m.moderationStatus === 'failed' && !m.isDeleted) {
    if (!(await getUploadPolicy()).contentSafety.enabled) {
      throw createError({ statusCode: 409, message: '请先启用内容审核' })
    }
    if (await db.moderationTasks.findOne({ imageId: m._id, status: { $in: ['pending', 'processing', 'failed'] } })) {
      throw createError({ statusCode: 409, message: '正在自动重试，请稍后刷新' })
    }
    const result = await db.images.update({ _id: m._id, moderationStatus: 'failed', isDeleted: false },
      { $set: { moderationStatus: 'pending', updatedAt } })
    if (result.numAffected) {
      try {
        await createModerationTask(m._id, m.uuid, m.filename)
        return { success: true }
      } catch (error) {
        await db.images.update({ _id: m._id }, { $set: { moderationStatus: 'failed' } })
        throw error
      }
    }
  }
  throw createError({ statusCode: 409, message: '状态已变化，请刷新' })
})
