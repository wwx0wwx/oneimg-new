import sharp from 'sharp'
import { join, extname } from 'path'
import { existsSync, mkdirSync, unlinkSync } from 'fs'
import { writeFile, readdir, stat, unlink } from 'fs/promises'

// 上传目录优先级与 db.js 的数据目录保持一致：
// ONEIMG_DATA_DIR/uploads > 生产默认 /app/uploads > 开发默认 <cwd>/uploads
const dataRoot = process.env.ONEIMG_DATA_DIR
  ? process.env.ONEIMG_DATA_DIR
  : (process.env.NODE_ENV === 'production'
    ? '/app'
    : process.cwd())

const uploadsDir = join(dataRoot, 'uploads')
const previewCacheDir = join(dataRoot, 'cache')

if (!existsSync(uploadsDir)) {
  mkdirSync(uploadsDir, { recursive: true })
}
if (!existsSync(previewCacheDir)) {
  mkdirSync(previewCacheDir, { recursive: true })
}

export const MAX_INPUT_PIXELS = 64 * 1024 * 1024
const UPLOAD_TIMEOUT_MS = 120 * 1000

import { IMAGE_FORMATS, VIDEO_FORMATS, normalizeExtension, MIME_BY_EXT } from '../../shared/mediaFormats.js'
export { ALL_MEDIA_FORMATS, normalizeExtension } from '../../shared/mediaFormats.js'
import Busboy from 'busboy'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

// 上传来源枚举（uploadedByType 字段的合法取值）
export const UPLOADED_BY_TYPES = Object.freeze([
  'public',       // 匿名公开上传
  'user',         // 登录用户上传
  'api-key',      // API Key 上传
  'url',          // 登录用户 URL 导入
  'url-api-key'   // API Key URL 导入
])

// 归一化 uploadedByType：未知/缺失值回落 'user'（历史记录可能存在非常规值）
export function normalizeUploadedByType(value) {
  return UPLOADED_BY_TYPES.includes(value) ? value : 'user'
}

export function getExtension(filename = '') {
  return extname(filename).toLowerCase().replace('.', '')
}

export function getMediaTypeByExtension(ext = '') {
  const normalized = normalizeExtension(ext)
  if (IMAGE_FORMATS.includes(normalized)) return 'image'
  if (VIDEO_FORMATS.includes(normalized)) return 'video'
  return 'unknown'
}

export function getMediaTypeByMime(mime = '') {
  const normalized = String(mime).toLowerCase().split(';')[0].trim()
  if (normalized.startsWith('image/')) return 'image'
  if (normalized.startsWith('video/')) return 'video'
  return 'unknown'
}

export function getMimeTypeByExtension(ext = '') {
  return MIME_BY_EXT[normalizeExtension(ext)] || 'application/octet-stream'
}

export function sanitizeOriginalName(filename = '', fallbackExt = '') {
  const ext = normalizeExtension(getExtension(filename) || fallbackExt || '')
  const basename = String(filename || 'file')
    .replace(/[\\/]+/g, '_')
    .replace(/[^\w\u4e00-\u9fa5.-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120)
  const safeBase = basename || 'file'
  if (safeBase.includes('.') || !ext) {
    return safeBase
  }
  return `${safeBase}.${ext}`
}

export async function saveUploadedFile(buffer, filename) {
  const filepath = join(uploadsDir, filename)
  try {
    await writeFile(filepath, buffer, { flag: 'wx' })
  } catch (error) {
    if (error.code !== 'EEXIST') deleteMediaFile(filename)
    throw error
  }
  return filepath
}

export async function getImageMetadata(buffer) {
  try {
    const metadata = await sharp(buffer, { animated: true, limitInputPixels: MAX_INPUT_PIXELS }).metadata()
    return {
      width: metadata.width || 0,
      height: metadata.height || 0,
      format: normalizeExtension(metadata.format || ''),
      size: buffer.length
    }
  } catch (error) {
    return { width: 0, height: 0, format: 'unknown', size: buffer.length }
  }
}

export async function processImage(buffer, options = {}) {
  const { format = 'webp', quality = 80 } = options
  const targetFormat = normalizeExtension(format)
  return await sharp(buffer, { animated: true, limitInputPixels: MAX_INPUT_PIXELS })
    .toFormat(targetFormat, { quality })
    .toBuffer()
}

export async function processImageWithConfig(buffer, fileExt, config = {}, minSizeKb = 0) {
  let processedBuffer = buffer
  let finalFormat = normalizeExtension(fileExt)
  let isWebp = false

  const fileSizeInKb = buffer.length / 1024
  const shouldProcess = config.enableCompression
    && ['jpg', 'png', 'webp', 'avif', 'tiff'].includes(finalFormat)
    && ((await sharp(buffer, { limitInputPixels: MAX_INPUT_PIXELS }).metadata()).pages || 1) === 1
    && (minSizeKb === 0 || fileSizeInKb > minSizeKb)

  if (shouldProcess) {
    const quality = config.compressionQuality || config.webpQuality || 80
    if (config.convertToWebp || config.compressToWebp) {
      processedBuffer = await processImage(buffer, { format: 'webp', quality })
      finalFormat = 'webp'
      isWebp = true
    } else if (config.convertToPng) {
      processedBuffer = await processImage(buffer, { format: 'png', quality })
      finalFormat = 'png'
    } else {
      processedBuffer = await processImage(buffer, { format: finalFormat, quality })
    }
  }

  return { processedBuffer, finalFormat, isWebp }
}

export async function probeVideo(filepath) {
  try {
    const { stdout } = await promisify(execFile)('ffprobe', [
      '-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm,mp4,m4a,3gp,3g2,mj2',
      '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', filepath
    ], { timeout: 5000, maxBuffer: 16384 })
    const info = JSON.parse(stdout)
    return { ...info.streams?.[0], duration: Number(info.format?.duration) || 0 }
  } catch { return {} }
}

// 按字节限制 JSON 上传，包括没有 Content-Length 的请求；同时设置空闲超时与总超时，防止慢请求长期占满并发槽位。
export async function readUploadJson(event, maxBytes = 128 * 1024, { idleTimeoutMs = 15000, totalTimeoutMs = 60000 } = {}) {
  const req = event.node.req
  const tooBig = () => createError({ statusCode: 413, message: '请求体超过限制，请使用表单上传文件' })
  const timedOut = () => createError({ statusCode: 408, message: '上传超时，请重试' })
  if (Number(req.headers['content-length']) > maxBytes) throw tooBig()

  const raw = await new Promise((resolve, reject) => {
    let size = 0
    let settled = false
    const chunks = []
    let idleTimer = null

    const finish = (err, val) => {
      if (settled) return
      settled = true
      clearTimeout(totalTimer)
      clearTimeout(idleTimer)
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onAbort)
      req.off('close', onClose)
      if (err) reject(err)
      else resolve(val)
    }

    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        req.destroy()
        finish(timedOut())
      }, idleTimeoutMs)
      idleTimer.unref?.()
    }

    const totalTimer = setTimeout(() => {
      req.destroy()
      finish(timedOut())
    }, totalTimeoutMs)
    totalTimer.unref?.()
    resetIdle()

    const onData = (chunk) => {
      resetIdle()
      size += chunk.length
      if (size > maxBytes) {
        req.resume()
        finish(tooBig())
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => finish(null, Buffer.concat(chunks).toString('utf8'))
    const onError = () => finish(createError({ statusCode: 400, message: '读取请求体失败' }))
    const onAbort = () => finish(createError({ statusCode: 400, message: '上传连接已中断' }))
    const onClose = () => {
      if (!req.complete) onAbort()
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAbort)
    req.on('close', onClose)
  })

  try {
    const body = JSON.parse(raw)
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error()
    return body
  } catch {
    throw createError({ statusCode: 400, message: '请提交 JSON 对象' })
  }
}

// 按角色流式计数，仅缓存有效文件。超过大小、字段数或文件数时停止积累。
export async function parseFormData(event, limit) {
  const req = event.node.req
  const maxBytes = Math.min(limit, 100 * 1024 * 1024)
  const invalid = () => createError({ statusCode: 400, message: '请提交一个有效的媒体文件' })
  const tooBig = () => createError({ statusCode: 413, message: '文件大小超过限制' })
  if (Number(req.headers['content-length']) > maxBytes + 65536) throw tooBig()
  let parser
  try {
    parser = Busboy({ headers: req.headers, defParamCharset: 'utf8',
      limits: { files: 1, fields: 8, fieldSize: 4096, fileSize: maxBytes + 1 } })
  } catch { throw invalid() }
  return new Promise((resolve, reject) => {
    let file, visibility, size = 0, received = 0, failure, settled = false
    let idleTimer = null
    const chunks = []
    const abortOnTimeout = () => {
      finish(createError({ statusCode: 408, message: '上传超时，请重试' }))
      req.unpipe(parser)
      parser.destroy()
      req.destroy()
    }
    const timer = setTimeout(abortOnTimeout, UPLOAD_TIMEOUT_MS)
    timer.unref?.()
    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(abortOnTimeout, 30 * 1000)
      idleTimer.unref?.()
    }
    resetIdle()

    const finish = (err, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(idleTimer)
      if (err) reject(err)
      else resolve(val)
    }

    req.on('data', chunk => {
      resetIdle()
      received += chunk.length
      if (received > maxBytes + 65536) {
        req.unpipe(parser)
        parser.destroy()
        req.resume()
        finish(tooBig())
      }
    })
    req.on('aborted', () => {
      parser.destroy()
      finish(invalid())
    })
    req.on('close', () => {
      if (!req.complete) {
        parser.destroy()
        finish(invalid())
      }
    })
    parser.on('error', () => finish(invalid()))
    parser.on('filesLimit', () => { failure = invalid() })
    parser.on('fieldsLimit', () => { failure = invalid() })
    parser.on('field', (key, value) => { if (key === 'visibility') visibility = value })
    parser.on('file', (name, stream, info) => {
      if (name !== 'file' && name !== 'image') failure = invalid()
      file = { originalFilename: info.filename || '', mimetype: info.mimeType }
      stream.on('error', () => finish(invalid()))
      stream.on('limit', () => { failure = tooBig() })
      stream.on('data', chunk => {
        size += chunk.length
        if (!failure) chunks.push(chunk)
      })
    })
    parser.on('close', () => {
      if (failure || !file || !size) finish(failure || invalid())
      else finish(null, { visibility, file: { ...file, size, buffer: Buffer.concat(chunks) } })
    })
    req.pipe(parser)
  })
}

export function getMediaPath(filename) {
  return join(uploadsDir, filename)
}

export function getPreviewCachePath(filename) {
  return join(previewCacheDir, `${filename}.preview.png`)
}

export function deleteMediaFile(filename) {
  const filepath = join(uploadsDir, filename)
  const previewPath = getPreviewCachePath(filename)
  if (existsSync(previewPath)) {
    try { unlinkSync(previewPath) } catch {}
  }
  if (existsSync(filepath)) {
    unlinkSync(filepath)
    return true
  }
  return false
}

// 清理 cache/ 目录中已无原图对应的孤儿预览图，以及超过 1 小时的残留 .tmp 文件
export async function cleanupOrphanPreviewCache() {
  if (!existsSync(previewCacheDir)) return 0
  let removed = 0
  const now = Date.now()
  const entries = await readdir(previewCacheDir).catch(() => [])
  for (const name of entries) {
    const fullPath = join(previewCacheDir, name)
    if (name.endsWith('.tmp')) {
      try {
        const st = await stat(fullPath)
        if (now - st.mtimeMs > 60 * 60 * 1000) {
          await unlink(fullPath)
          removed++
        }
      } catch {}
      continue
    }
    if (name.endsWith('.preview.png')) {
      const sourceName = name.slice(0, -'.preview.png'.length)
      if (!sourceName || !existsSync(join(uploadsDir, sourceName))) {
        try {
          await unlink(fullPath)
          removed++
        } catch {}
      }
    }
  }
  return removed
}



export function inferMediaType(record = {}) {
  if (record.mediaType) return record.mediaType
  return getMediaTypeByExtension(record.format || getExtension(record.filename || ''))
}

export function normalizeVisibility(record = {}) {
  if (record.visibility) return record.visibility
  return record.uploadedByType === 'public' ? 'public' : 'private'
}

export function normalizeOwner(record = {}) {
  return {
    ownerId: record.ownerId || null,
    ownerName: record.ownerName || record.uploadedBy || '匿名用户',
    ownerRole: record.ownerRole || (record.ownerId ? 'user' : 'anonymous')
  }
}

/**
 * 展示字段（url/coverUrl/poster）的唯一推导函数。
 * 此前 toMediaRecord / buildMediaResponse / createMediaRecord 三处各自推导，
 * 历史上 poster 指向视频自身的 bug（B11）正是分叉产物——规则在此单一化：
 * - url = /i/{uuid}.{ext}
 * - coverUrl = 记录值或 url
 * - poster = 记录值或空（视频不设 poster，首帧由浏览器自渲染）
 */
export function derivePresentation(record = {}) {
  const ext = normalizeExtension(record.format || getExtension(record.filename || ''))
  const url = `/i/${record.uuid}.${ext}`
  return {
    url,
    coverUrl: record.coverUrl || url,
    poster: record.poster || ''
  }
}

export function toMediaRecord(record = {}) {
  const ext = normalizeExtension(record.format || getExtension(record.filename || ''))
  const mediaType = inferMediaType(record)
  const visibility = normalizeVisibility(record)
  const owner = normalizeOwner(record)
  const { coverUrl, poster } = derivePresentation(record)

  return {
    ...record,
    mediaType,
    visibility,
    coverUrl,
    mimeType: record.mimeType || getMimeTypeByExtension(ext),
    duration: record.duration || 0,
    poster,
    uploadedByType: normalizeUploadedByType(record.uploadedByType),
    ...owner
  }
}

export function buildMediaLink(media, origin = '') {
  const base = origin ? origin.replace(/\/+$/, '') : ''
  const url = media.url || `/i/${media.uuid}.${normalizeExtension(media.format)}`
  return base ? `${base}${url}` : url
}
