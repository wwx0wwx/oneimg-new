import { requireAdmin } from '../../utils/auth.js'
import { sanitizeAnnouncementHtml } from '../../utils/announcement.js'

export default defineEventHandler(async event => {
  await requireAdmin(event)
  const body = await readBody(event)
  return { content: sanitizeAnnouncementHtml(body?.content) }
})
