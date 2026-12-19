import { grantPlayback } from '../../utils/playback.js'
import { requireAuthUser } from '../../utils/auth.js'
import { assertMediaAccess } from '../../utils/mediaService.js'

export default defineEventHandler(async event => {
  const user = await requireAuthUser(event)
  const body = await readBody(event)
  if (!body || typeof body !== 'object' || typeof body.uuid !== 'string' || !body.uuid) {
    throw createError({ statusCode: 400, message: '缺少有效的媒体标识' })
  }
  const media = await assertMediaAccess({ user, uuid: body.uuid })
  if (media.mediaType !== 'video') throw createError({ statusCode: 400, message: '仅用于视频播放' })
  if (media.visibility !== 'private' && !['pending', 'failed'].includes(media.moderationStatus)) {
    return { success: true }
  }
  grantPlayback(event, media.uuid)
  return { success: true }
})
