import db from '../../utils/db.js'
import { requireAdmin } from '../../utils/auth.js'
import { normalizeExtension } from '../../utils/media.js'
import { purgeSnapshot } from '../../utils/mediaService.js'

export default defineEventHandler(async event => {
  await requireAdmin(event)
  const kind = getQuery(event).kind === 'nsfw' ? 'nsfw' : 'trash'
  const { revision, items } = await purgeSnapshot(kind)
  const failed = await db.images.find({ isDeleted: false, moderationStatus: 'failed' })
  const project = m => {
    const ext = normalizeExtension(m.format || '')
    return {
      id: m._id,
      uuid: m.uuid,
      filename: m.filename,
      originalName: m.originalName || m.filename,
      name: m.originalName || m.filename,
      format: ext,
      mediaType: m.mediaType || 'image',
      width: m.width || 0,
      height: m.height || 0,
      uploadedAt: m.uploadedAt || null,
      uploadedByType: m.uploadedByType || 'user',
      isDeleted: !!m.isDeleted,
      deletedAt: m.deletedAt,
      size: m.size,
      previewUrl: m.uuid && ext ? `/api/images/preview/${m.uuid}.${ext}` : ''
    }
  }
  return { revision, items: items.map(project), failed: failed.map(project) }
})
