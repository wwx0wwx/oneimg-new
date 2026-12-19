import db from '../../utils/db.js'
import { requireAdmin } from '../../utils/auth.js'
import { purgeSnapshot } from '../../utils/mediaService.js'

export default defineEventHandler(async event => {
  await requireAdmin(event)
  const kind = getQuery(event).kind === 'nsfw' ? 'nsfw' : 'trash'
  const { revision, items } = await purgeSnapshot(kind)
  const failed = await db.images.find({ isDeleted: false, moderationStatus: 'failed' })
  const project = m => ({ id: m._id, name: m.originalName || m.filename, deletedAt: m.deletedAt, size: m.size })
  return { revision, items: items.map(project), failed: failed.map(project) }
})
