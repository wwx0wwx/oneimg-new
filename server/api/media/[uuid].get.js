import { getAuthUser } from '../../utils/auth.js'
import { assertMediaAccess, buildMediaResponse, resolveSiteUrl } from '../../utils/mediaService.js'
export default defineEventHandler(async event => {
  const user = await getAuthUser(event)
  const media = await assertMediaAccess({ user, uuid: getRouterParam(event, 'uuid') })
  const result = buildMediaResponse(media, await resolveSiteUrl(event))
  const { url, fullUrl, viewUrl, uuid, originalName, format, mediaType, visibility, moderationStatus, width, height, size, duration } = result
  return { url, fullUrl, viewUrl, uuid, originalName, format, mediaType, visibility, moderationStatus, width, height, size, duration }
})
