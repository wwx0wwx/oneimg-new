import { grantPlayback } from '../../utils/playback.js'
import { requireAuthUser } from '../../utils/auth.js'
import { assertMediaAccess } from '../../utils/mediaService.js'

export default defineEventHandler(async event => {
  const user = await requireAuthUser(event)
  const { uuid } = await readBody(event)
  const media = await assertMediaAccess({ user, uuid: String(uuid) })
  if (media.mediaType !== 'video') throw createError({ statusCode: 400, message: '仅用于视频播放' })
  grantPlayback(event, media.uuid)
  return { success: true }
})
