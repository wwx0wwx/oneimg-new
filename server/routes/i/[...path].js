import { createReadStream, existsSync } from 'fs'
import sharp from 'sharp'
import { playbackUser } from '../../utils/playback.js'
import { createHash } from 'crypto'
import { getAuthUser } from '../../utils/auth.js'
import { getMediaPath, getMimeTypeByExtension, normalizeExtension } from '../../utils/media.js'
import { assertMediaAccess } from '../../utils/mediaService.js'

export default defineEventHandler(async (event) => {
  try {
    let path = getRouterParam(event, 'path')

    if (Array.isArray(path)) {
      path = path.join('/')
    }

    if (!path) {
      throw createError({ statusCode: 404, message: '媒体不存在' })
    }

    const match = path.match(/^([a-f0-9-]+)\.(\w+)$/i)
    if (!match) {
      throw createError({ statusCode: 404, message: '媒体不存在' })
    }

    const [, uuid, ext] = match
    const user = await getAuthUser(event) || await playbackUser(event, uuid)
    const media = await assertMediaAccess({ user, uuid })
    const requestedExt = normalizeExtension(ext)
    const actualExt = normalizeExtension(media.format)

    if (requestedExt !== actualExt) {
      throw createError({ statusCode: 404, message: '媒体不存在' })
    }

    const filePath = getMediaPath(media.filename)
    if (!existsSync(filePath)) {
      throw createError({ statusCode: 404, message: '媒体文件不存在' })
    }

    setHeader(event, 'Cache-Control', 'private, no-store, max-age=0')
    setHeader(event, 'X-Content-Type-Options', 'nosniff')
    if (actualExt === 'tiff' && getQuery(event).preview === '1') {
      const image = await sharp(filePath).resize({ width: 2048, withoutEnlargement: true }).png().toBuffer()
      setHeader(event, 'Content-Type', 'image/png')
      return image
    }
    setHeader(event, 'Content-Type', media.mimeType || getMimeTypeByExtension(actualExt))
    const etag = '"' + createHash('sha256').update(media.uuid + media.updatedAt).digest('hex') + '"'
    setHeader(event, 'ETag', etag)
    if (getHeader(event, 'if-none-match') === etag) {
      setResponseStatus(event, 304)
      return ''
    }
    const size = media.size
    setHeader(event, 'Accept-Ranges', 'bytes')
    const range = getHeader(event, 'range')
    const useRange = range && (!getHeader(event, 'if-range') || getHeader(event, 'if-range') === etag)
    let options
    if (useRange) {
      const parts = /^bytes=(\d*)-(\d*)$/.exec(range)
      const start = parts?.[1] ? Number(parts[1]) : Math.max(0, size - Number(parts?.[2]))
      const end = parts?.[1] && parts[2] ? Math.min(size - 1, Number(parts[2])) : size - 1
      if (!parts || start > end || start >= size) {
        setHeader(event, 'Content-Range', 'bytes */' + size)
        setResponseStatus(event, 416)
        return ''
      }
      options = { start, end }
      setResponseStatus(event, 206)
      setHeader(event, 'Content-Range', 'bytes ' + start + '-' + end + '/' + size)
    }
    setHeader(event, 'Content-Length', String(options ? options.end - options.start + 1 : size))

    // SVG 可内嵌脚本且与站点同源，直接在浏览器顶层打开会执行任意 JS
    //（可窃取 localStorage 中的 JWT）。强制下载（<img>/<video> 嵌入不受
    // Content-Disposition 影响，画廊缩略图仍正常），并叠加限制性 CSP 作为纵深防御。
    if (actualExt === 'svg') {
      setHeader(event, 'Content-Disposition', `attachment; filename="${media.uuid}.svg"`)
      setHeader(event, 'Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
    }

    return sendStream(event, createReadStream(filePath, options))
  } catch (error) {
    if (error.statusCode) {
      throw error
    }

    console.error('[Media] 获取媒体失败:', error)
    throw createError({
      statusCode: 500,
      message: '获取媒体失败'
    })
  }
})
