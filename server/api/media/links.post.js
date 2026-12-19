import db from '../../utils/db.js'
import { requireAuthUser, canViewMedia } from '../../utils/auth.js'
import { toMediaRecord } from '../../utils/media.js'
import { resolveSiteUrl } from '../../utils/mediaService.js'
import { formatMediaLink, LINK_FORMATS } from '../../../shared/mediaLinks.js'

export default defineEventHandler(async (event) => {
  const user = await requireAuthUser(event)
  const body = await readBody(event)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw createError({ statusCode: 400, message: '请求体格式错误' })
  }
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids.filter(id => typeof id === 'string' && id))] : []
  if (ids.length > 200) {
    throw createError({ statusCode: 400, message: '单次最多提取 200 项链接' })
  }
  const format = LINK_FORMATS.includes(body.format) ? body.format : 'direct'

  if (ids.length === 0) {
    throw createError({ statusCode: 400, message: '请选择要提取的媒体' })
  }

  const origin = await resolveSiteUrl(event)
  const all = await db.images.find({ _id: { $in: ids }, isDeleted: false })
  const byId = new Map(all.map(item => [item._id, item]))
  const visible = ids.map(id => byId.get(id)).filter(Boolean)
    .map(toMediaRecord)
    .filter(item => canViewMedia(user, item))

  return {
    success: true,
    data: {
      items: visible.map(item => ({
        id: item._id,
        text: formatMediaLink(item, format, origin)
      })),
      output: visible.map(item => formatMediaLink(item, format, origin)).join('\n'),
      deniedCount: ids.length - visible.length
    }
  }
})
