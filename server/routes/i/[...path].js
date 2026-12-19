import { existsSync, statSync } from 'fs'
import { readFile, writeFile, rename, unlink } from 'fs/promises'
import sharp from 'sharp'
import { playbackUser } from '../../utils/playback.js'
import { createHash } from 'crypto'
import { getAuthUser } from '../../utils/auth.js'
import { MAX_INPUT_PIXELS, getMediaPath, getPreviewCachePath, getMimeTypeByExtension, normalizeExtension } from '../../utils/media.js'
import { assertMediaAccess } from '../../utils/mediaService.js'
import { applyRangeHeader, streamFileResponse } from '../../utils/rangeResponse.js'

const inFlightPreviews = new Map()
let activePreviewBuilds = 0
const MAX_PREVIEW_BUILDS = 2

async function getOrBuildTiffPreview(filePath, filename) {
  const cachePath = getPreviewCachePath(filename)
  if (existsSync(cachePath)) {
    return readFile(cachePath)
  }
  if (inFlightPreviews.has(filename)) {
    return inFlightPreviews.get(filename)
  }
  if (activePreviewBuilds >= MAX_PREVIEW_BUILDS) {
    throw createError({ statusCode: 429, message: '预览正在生成中，请稍后重试' })
  }
  activePreviewBuilds++
  const promise = (async () => {
    const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`
    const buffer = await sharp(filePath, { limitInputPixels: MAX_INPUT_PIXELS })
      .resize({ width: 2048, withoutEnlargement: true })
      .png()
      .toBuffer()
    // 写盘前复核源文件是否仍在：避免预览生成期间原图被永久删除而残留孤儿缓存文件
    if (!existsSync(filePath)) {
      return buffer
    }
    try {
      await writeFile(tmpPath, buffer)
      await rename(tmpPath, cachePath)
      if (!existsSync(filePath)) {
        await unlink(cachePath).catch(() => {})
      }
    } catch (err) {
      await unlink(tmpPath).catch(() => {})
      throw err
    }
    return buffer
  })().finally(() => {
    activePreviewBuilds--
    inFlightPreviews.delete(filename)
  })
  inFlightPreviews.set(filename, promise)
  return promise
}

export default defineEventHandler(async (event) => {
  try {
    let path = getRouterParam(event, 'path')
    if (Array.isArray(path)) path = path.join('/')
    if (!path) throw createError({ statusCode: 404, message: '媒体不存在' })

    const match = path.match(/^([a-f0-9-]+)\.(\w+)$/i)
    if (!match) throw createError({ statusCode: 404, message: '媒体不存在' })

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

    // 公开且已过审媒体使用 private, max-age=0, must-revalidate：
    // 浏览器可本地缓存并经 ETag 命中 304，同时避免 CDN 覆写为长 TTL（如 4h/1y）导致软删除/撤回延迟
    const isPublicApproved = media.visibility !== 'private' && !['pending', 'failed'].includes(media.moderationStatus)
    setHeader(event, 'Cache-Control', isPublicApproved ? 'private, max-age=0, must-revalidate' : 'private, no-store, max-age=0')
    setHeader(event, 'X-Content-Type-Options', 'nosniff')

    if (actualExt === 'tiff' && getQuery(event).preview === '1') {
      const previewEtag = '"' + createHash('sha256').update(media.uuid + media.updatedAt + ':preview').digest('hex') + '"'
      setHeader(event, 'ETag', previewEtag)
      if (getHeader(event, 'if-none-match') === previewEtag) {
        setResponseStatus(event, 304)
        return ''
      }
      const image = await getOrBuildTiffPreview(filePath, media.filename)
      setHeader(event, 'Content-Type', 'image/png')
      setHeader(event, 'Content-Length', String(image.length))
      return image
    }

    setHeader(event, 'Content-Type', media.mimeType || getMimeTypeByExtension(actualExt))
    const etag = '"' + createHash('sha256').update(media.uuid + media.updatedAt).digest('hex') + '"'
    setHeader(event, 'ETag', etag)
    if (getHeader(event, 'if-none-match') === etag) {
      setResponseStatus(event, 304)
      return ''
    }

    const size = statSync(filePath).size
    const { status, options } = applyRangeHeader(event, size, etag)
    if (status === 416) return ''

    // SVG 强制下载 + 限制性 CSP 作为纵深防御
    if (actualExt === 'svg') {
      setHeader(event, 'Content-Disposition', `attachment; filename="${media.uuid}.svg"`)
      setHeader(event, 'Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
    }

    return streamFileResponse(event, filePath, options)
  } catch (error) {
    if (error.statusCode) throw error
    console.error('[Media] 获取媒体失败:', error)
    throw createError({ statusCode: 500, message: '获取媒体失败' })
  }
})
