import { v4 as uuidv4 } from 'uuid'
import sharp from 'sharp'
import db, { mediaGeneration } from './db.js'
import { createHash } from 'node:crypto'
import {
  UPLOADED_BY_TYPES,
  MAX_INPUT_PIXELS,
  getExtension,
  normalizeExtension,
  getMediaTypeByExtension,
  getMimeTypeByExtension,
  sanitizeOriginalName,
  saveUploadedFile, probeVideo,
  getImageMetadata,
  processImageWithConfig,
  toMediaRecord,
  derivePresentation,
  deleteMediaFile,
  buildMediaLink
} from './media.js'
import { USER_ROLES, canManageMedia, canViewMedia, isAdminUser } from './auth.js'
import { createModerationTask } from './moderationQueue.js'
import { isBlacklisted } from './ipBlacklist.js'

/**
 * 客户端 IP 获取：仅当 TRUST_PROXY=1 时才解析 X-Forwarded-For。
 * 无条件信任 XFF 的风险：源站端口暴露时可伪造 XFF 绕过限速/恶意拉黑他人。
 */
export function getClientIP(event) {
  const trustProxy = process.env.TRUST_PROXY === '1'
  return getRequestIP(event, { xForwardedFor: trustProxy }) || 'unknown'
}

export async function resolveSiteUrl(event) {
  const appSettingsDoc = await db.settings.findOne({ key: 'appSettings' })
  let siteUrl = appSettingsDoc?.value?.siteUrl || ''
  if (!siteUrl) {
    // 回退到请求头推断（首次部署未配置 siteUrl 时使用）。
    // x-forwarded-proto 仅在 TRUST_PROXY=1 时可信；生产环境强烈建议在后台配置固定 siteUrl。
    const protocolRaw = process.env.TRUST_PROXY === '1'
      ? (getHeader(event, 'x-forwarded-proto') || 'http')
      : (event?.node?.req?.socket?.encrypted ? 'https' : 'http')
    const protocol = ['http', 'https'].includes(protocolRaw) ? protocolRaw : 'http'
    const host = String(getHeader(event, 'host') || 'localhost').replace(/[^a-zA-Z0-9.:-]/g, '')
    siteUrl = `${protocol}://${host}`
    if (process.env.NODE_ENV === 'production') {
      console.warn('[SiteUrl] 未配置 siteUrl，正在使用请求头推断（建议在后台设置中配置固定站点 URL）')
    }
  }
  return siteUrl.replace(/\/+$/, '')
}

export function buildMediaResponse(record, siteUrl = '') {
  const media = toMediaRecord(record)
  const { url, coverUrl, poster } = derivePresentation(media)
  return {
    id: media._id,
    uuid: media.uuid,
    filename: media.filename,
    originalName: media.originalName,
    format: normalizeExtension(media.format),
    mediaType: media.mediaType,
    mimeType: media.mimeType,
    size: media.size,
    width: media.width || 0,
    height: media.height || 0,
    duration: media.duration || 0,
    visibility: media.visibility,
    ownerId: media.ownerId,
    ownerName: media.ownerName,
    ownerRole: media.ownerRole,
    uploadedBy: media.ownerName,
    uploadedByType: media.uploadedByType,
    apiKeyId: media.apiKeyId || null,
    uploadedAt: media.uploadedAt,
    url,
    viewUrl: siteUrl + '/view/' + media.uuid,
    fullUrl: buildMediaLink({ ...media, url }, siteUrl),
    coverUrl,
    poster,
    isDeleted: media.isDeleted || false,
    isNsfw: media.isNsfw || false,
    moderationStatus: media.moderationStatus,
    moderationScore: media.moderationResult?.score || 0
  }
}

// 角色对应大小上限（兼容 uploadPolicy.sizeLimits 与历史扁平形状）
export function getMaxFileSizeForRole(config, role = USER_ROLES.ANONYMOUS) {
  if (config?.sizeLimits) {
    if (role === USER_ROLES.ADMIN) return config.sizeLimits.admin
    if (role === USER_ROLES.USER) return config.sizeLimits.user
    return config.sizeLimits.anonymous
  }
  if (role === USER_ROLES.ADMIN) return config.adminMaxFileSize
  if (role === USER_ROLES.USER) return config.userMaxFileSize
  return config.anonymousMaxFileSize
}

// 宽容的 MIME 归一化（部分客户端/远端服务会返回非规范写法）
function normalizeMime(mime = '') {
  const normalized = String(mime || '').toLowerCase().split(';')[0].trim()
  if (normalized === 'image/jpg') return 'image/jpeg'
  if (normalized === 'image/x-icon' || normalized === 'image/vnd.microsoft.icon') return 'image/x-icon'
  return normalized
}

/**
 * 内容嗅探：识别文件真实格式（magic bytes / 容器头）。
 * - 图片：sharp 解析 metadata.format（svg 识别为 'svg'；apng 归入 'png'；
 *   ico sharp 不支持，按 ICO magic 00 00 01 00 手动识别）
 * - 视频：容器头（mp4/mov = offset 4 处 'ftyp'；webm = EBML 头 0x1A45DFA3）
 * 返回 normalizeExtension 后的格式，无法识别返回 null。
 */
export async function sniffMediaFormat(buffer, mediaType) {
  if (!buffer || buffer.length === 0) return null

  if (mediaType === 'image') {
    try {
      // 注意 metadata() 返回 Promise，必须 await；限制像素上限防解压炸弹
      const meta = await sharp(buffer, { animated: true, limitInputPixels: MAX_INPUT_PIXELS }).metadata()
      if (meta.format === 'heif' && meta.compression === 'av1') return 'avif'
      if (meta?.format) return normalizeExtension(meta.format)
    } catch {
      // 支持 24 位与 32 位未压缩 BMP
      if (buffer.length >= 54 && buffer.toString('ascii', 0, 2) === 'BM') {
        const bpp = buffer.readUInt16LE(28)
        const offset = buffer.readUInt32LE(10)
        const headerSize = buffer.readUInt32LE(14)
        const width = buffer.readInt32LE(18)
        const height = buffer.readInt32LE(22)
        const planes = buffer.readUInt16LE(26)
        const compression = buffer.readUInt32LE(30)
        if (buffer.readUInt32LE(2) <= buffer.length && offset >= 54 && offset < buffer.length &&
            headerSize >= 40 && width > 0 && height !== 0 && planes === 1 &&
            (bpp === 24 || bpp === 32) && compression === 0) {
          const rowBytes = Math.ceil((width * (bpp / 8)) / 4) * 4
          if (offset + rowBytes * Math.abs(height) <= buffer.length) return 'bmp'
        }
      }
      // sharp 无法解析：ico/cur 特例（sharp 不支持）
      if (buffer.length > 4 && buffer[0] === 0 && buffer[1] === 0 && buffer[2] === 1 && buffer[3] === 0) return 'ico'
      if (buffer.length > 4 && buffer[0] === 0 && buffer[1] === 0 && buffer[2] === 2 && buffer[3] === 0) return 'ico'
      // SVG 严格校验：剥离 BOM / XML 声明 / 注释后根元素必须为 <svg，拒绝 HTML 文档伪装
      const headRaw = buffer.subarray(0, 1024).toString('utf8').replace(/^\uFEFF/, '')
      const lowerRaw = headRaw.toLowerCase()
      if (lowerRaw.includes('<!doctype html') || /<html[\s>]/i.test(headRaw)) return null
      const stripped = headRaw
        .replace(/^\s*(<\?xml[\s\S]*?\?>\s*)?/i, '')
        .replace(/^(<!--[\s\S]*?-->\s*)*/, '')
        .replace(/^(<!doctype\s+svg[^>]*>\s*)?/i, '')
        .trimStart()
      if (/^<svg(?:\s|>|\/)/i.test(stripped)) return 'svg'
      return null
    }
    return null
  }

  if (mediaType === 'video') {
    // ISO BMFF（mp4/mov）：前 4 字节 size + 'ftyp' + major brand 白名单（拒绝 heic/avif/m4a 等）
    if (buffer.length > 12 && buffer.toString('ascii', 4, 8) === 'ftyp') {
      const brand = buffer.toString('ascii', 8, 12)
      if (brand === 'qt  ') return 'mov'
      const MP4_BRANDS = new Set(['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'm4v ', 'dash', '3gp4', '3gp5', '3gp6', '3gp7', '3g2a', 'MSNV'])
      if (MP4_BRANDS.has(brand)) return 'mp4'
      return null
    }
    // Matroska/WebM：EBML magic 1A 45 DF A3
    if (buffer.length > 4 && buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) return 'webm'
    return null
  }

  return null
}

export async function validateMediaByConfig({ file, role = USER_ROLES.ANONYMOUS, config, allowAnonymousUpload }) {
  const extension = normalizeExtension(getExtension(file.originalFilename || ''))
  const mediaTypeByExt = getMediaTypeByExtension(extension)
  const declaredMime = normalizeMime(file.mimetype || '')
  const expectedMime = getMimeTypeByExtension(extension)

  if (role === USER_ROLES.ANONYMOUS && !allowAnonymousUpload) {
    throw createError({ statusCode: 403, message: '当前未开放匿名公开上传' })
  }

  if (!config.allowedExtensions.includes(extension)) {
    throw createError({ statusCode: 400, message: `不支持的媒体格式：${extension || 'unknown'}` })
  }

  if (mediaTypeByExt === 'unknown') {
    throw createError({ statusCode: 400, message: '无法识别的媒体类型' })
  }

  // MIME 与扩展名精确匹配（此前仅比对"大类"，.png 声明 image/jpeg 也能通过）
  if (declaredMime && declaredMime !== expectedMime) {
    throw createError({ statusCode: 400, message: `文件扩展名与 MIME 类型不匹配（.${extension} 应为 ${expectedMime}）` })
  }

  const maxSize = getMaxFileSizeForRole(config, role)
  if (file.size > maxSize) {
    throw createError({ statusCode: 400, message: `文件大小超过限制（最大 ${Math.round(maxSize / 1024 / 1024)}MB）` })
  }

  // 内容嗅探：真实格式必须与声明扩展名一致，防止任意字节伪装成媒体入库。
  // apng 的 sharp 嗅探结果为 png，视为等价格式。
  const FORMAT_EQUIV = { apng: 'png' }
  const sniffed = await sniffMediaFormat(file.buffer, mediaTypeByExt)
  const sniffedEquiv = sniffed ? (FORMAT_EQUIV[sniffed] || sniffed) : null
  const extensionEquiv = FORMAT_EQUIV[extension] || extension
  if (!sniffed || sniffedEquiv !== extensionEquiv) {
    throw createError({
      statusCode: 400,
      message: `文件内容与声明的格式不符（检测到：${sniffed || '无法识别'}，声明：${extension}）`
    })
  }

  return {
    extension,
    mediaType: mediaTypeByExt,
    maxSize
  }
}

export async function createMediaRecord({
  event,
  file,
  owner,
  uploadedByType,
  visibility,
  uploadConfig,
  enableModeration = false,
  sourceUrl = '',
  apiKeyId = null
}) {
  const siteUrl = await resolveSiteUrl(event)
  const extension = normalizeExtension(getExtension(file.originalFilename || ''))
  const mediaType = getMediaTypeByExtension(extension)
  const originalName = sanitizeOriginalName(file.originalFilename || `${mediaType}.${extension}`, extension)
  const uuid = uuidv4()

  let buffer = file.buffer
  let finalFormat = extension
  let isWebp = false
  let metadata = { width: 0, height: 0 }

  if (mediaType === 'image') {
    const processed = await processImageWithConfig(buffer, extension, uploadConfig)
    buffer = processed.processedBuffer
    finalFormat = processed.finalFormat
    isWebp = processed.isWebp
    metadata = await getImageMetadata(buffer)
  }
  // 展示字段统一经 derivePresentation 推导（poster 一律不指向视频自身）
  const { coverUrl, poster } = derivePresentation({ uuid, format: finalFormat })

  const filename = `${uuid}.${finalFormat}`

  if (!UPLOADED_BY_TYPES.includes(uploadedByType)) {
    throw createError({ statusCode: 400, message: `无效的上传来源类型：${uploadedByType}` })
  }

  const path = await saveUploadedFile(buffer, filename)
  if (mediaType === 'video') metadata = await probeVideo(path)
  if (extension === 'bmp') metadata = { width: buffer.readInt32LE(18), height: Math.abs(buffer.readInt32LE(22)) }
  if (extension === 'ico' && buffer.length >= 8) metadata = { width: buffer[6] || 256, height: buffer[7] || 256 }
  const normalizedOwner = {
    id: owner?.id || null,
    name: owner?.name || '匿名用户',
    role: owner?.role || USER_ROLES.ANONYMOUS
  }

  const record = {
    _id: uuidv4(),
    uuid,
    originalName,
    filename,
    format: finalFormat,
    mimeType: getMimeTypeByExtension(finalFormat),
    mediaType,
    size: buffer.length,
    width: metadata.width || 0,
    height: metadata.height || 0,
    duration: metadata.duration || 0,
    poster,
    coverUrl,
    isWebp,
    isDeleted: false,
    isNsfw: false,
    visibility,
    ownerId: normalizedOwner.id,
    ownerName: normalizedOwner.name,
    ownerRole: normalizedOwner.role,
    uploadedBy: normalizedOwner.name,
    uploadedByType,
    apiKeyId,
    sourceUrl,
    ip: getClientIP(event),
    uploadedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    moderationStatus: enableModeration && mediaType === 'image' ? 'pending' : 'skipped',
    moderationResult: enableModeration && mediaType === 'image' ? null : { skipped: true },
    moderationChecked: !(enableModeration && mediaType === 'image'),
    moderationVersion: 0
  }

  try {
    await db.images.insert(record)
  } catch (error) {
    deleteMediaFile(filename)
    throw error
  }
  if (record.moderationStatus === 'pending') {
    try {
      await createModerationTask(record._id, uuid, filename)
    } catch {
      record.moderationStatus = 'failed'
      await db.images.update({ _id: record._id }, { $set: { moderationStatus: 'failed' } })
    }
  }

  return {
    record,
    response: buildMediaResponse(record, siteUrl)
  }
}

const firstPages = new Map()
export async function listVisibleMedia({ user = null, page = 1, limit = 20 }) {
  // 过滤/排序/分页下推到存储层（避免全表读入内存）。
  // 可见性与 canViewMedia 的语义保持一致：
  // - 匿名：仅公开且未删除/未违规
  // - 普通用户：公开 + 自己的
  // - 管理员：全部未删除未违规
  const base = { isDeleted: false, isNsfw: { $ne: true } }
  let query
  if (!user) {
    // 匿名：审核 pending 的媒体不出现在列表（否则卡片缩略图 403 满屏破图）
    query = { ...base, visibility: { $ne: 'private' }, moderationStatus: { $nin: ['pending', 'failed'] } }
  } else if (isAdminUser(user)) {
    query = base
  } else {
    // 普通用户：自己的 pending 可见；他人的 pending 不可见
    query = {
      ...base,
      $or: [
        { visibility: { $ne: 'private' }, moderationStatus: { $nin: ['pending', 'failed'] } },
        { ownerId: user._id }
      ]
    }
  }

  page = Math.max(1, parseInt(page) || 1)
  limit = Math.min(100, Math.max(1, parseInt(limit) || 20))

  const generation = mediaGeneration()
  const key = JSON.stringify(query)
  const cached = firstPages.get(key)
  const cacheable = page === 1 && limit === 20
  if (cacheable && cached?.generation === generation) return cached.data
  const total = await db.images.count(query)
  const items = await db.images.findPage(query, {
    sort: { uploadedAt: -1, _id: -1 },
    skip: (page - 1) * limit,
    limit
  })

  const data = { total, items: items.map(toMediaRecord) }
  if (cacheable && generation === mediaGeneration()) {
    if (firstPages.size >= 32) firstPages.delete(firstPages.keys().next().value)
    firstPages.set(key, { generation, data })
  }
  return data
}

export async function getMediaByUuid(uuid) {
  if (!uuid) return null
  const item = await db.images.findOne({ uuid })
  return item ? toMediaRecord(item) : null
}

export async function getMediaById(id) {
  if (!id) return null
  const item = await db.images.findOne({ _id: id })
  return item ? toMediaRecord(item) : null
}

export async function assertMediaAccess({ user = null, uuid, allowNsfw = false, allowDeleted = false }) {
  const media = await getMediaByUuid(uuid)
  if (!media) {
    throw createError({ statusCode: 404, message: '媒体不存在' })
  }

  if (!allowDeleted && media.isDeleted) {
    throw createError({ statusCode: 404, message: '媒体不存在' })
  }

  if (!allowNsfw && media.isNsfw) {
    throw createError({ statusCode: 403, message: '该媒体因违规已被禁止访问' })
  }

  if (!canViewMedia(user, media)) {
    throw createError({ statusCode: 403, message: '无权访问该媒体' })
  }

  return media
}

export async function softDeleteMedia({ id, user }) {
  const media = await getMediaById(id)
  if (!media) {
    throw createError({ statusCode: 404, message: '媒体不存在' })
  }

  if (!canManageMedia(user, media)) {
    throw createError({ statusCode: 403, message: '无权删除该媒体' })
  }

  const now = new Date().toISOString()
  const setFields = {
    isDeleted: true,
    deletedAt: now,
    deletedBy: user.username,
    updatedAt: now
  }
  const hasPendingModeration = ['pending', 'failed'].includes(media.moderationStatus)
  if (media.moderationStatus === 'pending') {
    // 软删除待审核媒体时同步将状态转为 failed 并关闭在途任务：
    // 1. 避免队列终止任务后残留 pending 无活跃任务（noTask > 0 导致严格校验/备份失败）；
    // 2. 避免后续从回收站恢复后永久滞留在 pending 且无法在统计页人工处理。
    setFields.moderationStatus = 'failed'
    setFields.moderationChecked = false
    setFields.moderationVersion = Number(media.moderationVersion || 0) + 1
  } else if (media.moderationStatus === 'failed') {
    setFields.moderationVersion = Number(media.moderationVersion || 0) + 1
  }

  await db.images.update(
    { _id: id },
    { $set: setFields }
  )

  if (hasPendingModeration) {
    await db.moderationTasks.update(
      { imageId: id, status: { $in: ['pending', 'processing', 'failed'] } },
      { $set: { status: 'error', claimToken: null, error: '媒体已移入回收站，审核任务终止', updatedAt: now } },
      { multi: true }
    ).catch(() => {})
  }
}

export async function batchSoftDeleteMedia({ ids, user }) {
  let deletedCount = 0
  const errors = []

  for (const id of ids) {
    try {
      await softDeleteMedia({ id, user })
      deletedCount++
    } catch (error) {
      errors.push({ id, message: error.statusCode ? error.message : '删除失败' })
    }
  }

  return { deletedCount, errors }
}

// 快照包含标识及状态版本。执行时只遍历已核对的对象，条件删除与恢复互斥。
export async function purgeSnapshot(kind) {
  const query = kind === 'trash' ? { isDeleted: true } : { isNsfw: true }
  const items = await db.images.findPage(query, { sort: { _id: 1 } })
  const revision = createHash('sha256').update(JSON.stringify([kind,
    items.map(m => [m._id, m.updatedAt, m.deletedAt, m.filename, m.size])
  ])).digest('hex')
  return { items, query, revision }
}

export async function removeMediaVersion(item, query) {
  const match = { ...query, _id: item._id, filename: item.filename }
  if (item.updatedAt) match.updatedAt = item.updatedAt
  if (!await db.images.remove(match)) return false
  try {
    deleteMediaFile(item.filename)
    // 级联清理关联审核任务，避免孤儿记录累积
    await db.moderationTasks.remove({ imageId: item._id }, { multi: true }).catch(() => {})
    return true
  } catch (error) {
    await db.images.insert(item)
    throw error
  }
}

export async function purgeConfirmed(event, kind) {
  const body = await readBody(event)
  const { items, query, revision } = await purgeSnapshot(kind)
  if (revision !== body?.revision) {
    throw createError({ statusCode: 409, message: '清单有变化，请刷新后重新确认' })
  }
  const errors = []
  let deletedCount = 0
  for (const item of items) {
    try {
      if (!await removeMediaVersion(item, query)) { errors.push(item.uuid); continue }
      deletedCount++
    } catch { errors.push(item.uuid) }
  }
  return { success: true, data: { deletedCount, errors },
    message: '已永久删除 ' + deletedCount + ' 项，未完成 ' + errors.length + ' 项' }
}

export async function assertAnonymousUploadAllowed(event) {
  const ip = getClientIP(event)
  if (await isBlacklisted(ip)) {
    throw createError({ statusCode: 403, message: '您的 IP 已被禁止上传' })
  }
  const policy = await getUploadPolicy()
  if (!policy.allowAnonymousUpload) {
    throw createError({ statusCode: 403, message: '当前未开放匿名公开上传' })
  }
  return policy
}

export async function getMediaStats() {
  const allMedia = await db.images.find({})
  const activeMedia = allMedia.filter(item => !item.isDeleted)
  const publicMedia = activeMedia.filter(item => item.visibility === 'public')
  const privateMedia = activeMedia.filter(item => item.visibility === 'private')
  const imageCount = activeMedia.filter(item => item.mediaType !== 'video').length
  const videoCount = activeMedia.filter(item => item.mediaType === 'video').length
  const deletedMedia = allMedia.filter(item => item.isDeleted)
  const totalSize = allMedia.reduce((sum, item) => sum + (item.size || 0), 0)
  const deletedSize = deletedMedia.reduce((sum, item) => sum + (item.size || 0), 0)
  // 仅统计真正送检完成的（moderationStatus=completed），未启用审核时不再虚报
  const moderatedMedia = allMedia.filter(item => item.moderationStatus === 'completed')
  const nsfwMedia = allMedia.filter(item => item.isNsfw)
  const nsfwRate = moderatedMedia.length > 0 ? Number(((nsfwMedia.length / moderatedMedia.length) * 100).toFixed(2)) : 0

  return {
    totalImages: activeMedia.length,
    publicImages: publicMedia.length,
    privateImages: privateMedia.length,
    imageCount,
    videoCount,
    totalSize,
    activeSize: totalSize - deletedSize,
    deletedSize,
    deletedImagesCount: deletedMedia.length,
    moderatedImagesCount: moderatedMedia.length,
    nsfwImagesCount: nsfwMedia.length,
    nsfwRate
  }
}


