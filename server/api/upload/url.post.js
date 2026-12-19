import { readUploadJson } from '../../utils/media.js'
import db from '../../utils/db.js'
import { hashApiKey } from '../../utils/apiKeyHash.js'
import { getClientIP } from '../../utils/mediaService.js'
import { importMediaFromUrl, MAX_URL_IMPORT_BATCH } from '../../utils/urlImport.js'
import { getUploadPolicy, processingToFlat } from '../../utils/uploadPolicy.js'
import { checkRateLimit } from '../../utils/rateLimit.js'
import { isBlacklisted } from '../../utils/ipBlacklist.js'

export default defineEventHandler(async (event) => {
  try {
    // API Key 仅接受请求头传递（避免 query 进入日志/历史记录）
    const apiKey = getHeader(event, 'x-api-key')
    let owner = null
    let uploadedByType = 'url'
    let apiKeyId = null

    if (apiKey) {
      const keyDoc = await db.apikeys.findOne({ key: hashApiKey(apiKey), enabled: true })
      if (!keyDoc) {
        throw createError({ statusCode: 401, message: 'API Key 无效或已禁用' })
      }
      if (!keyDoc.ownerUserId) {
        throw createError({ statusCode: 400, message: '该 API Key 尚未绑定用户，无法导入私有媒体' })
      }

      const ownerUser = await db.users.findOne({ _id: keyDoc.ownerUserId, status: { $ne: 'disabled' } })
      if (!ownerUser) {
        throw createError({ statusCode: 403, message: 'API Key 绑定的用户不存在或已被禁用' })
      }

      owner = getMediaOwnerFromUser(ownerUser)
      uploadedByType = 'url-api-key'
      apiKeyId = keyDoc._id
    } else {
      const user = await requireAuthUser(event)
      owner = getMediaOwnerFromUser(user)
    }

    const clientIP = getClientIP(event)
    if (await isBlacklisted(clientIP)) {
      throw createError({ statusCode: 403, message: '您的 IP 已被禁止上传' })
    }
    const policy = await getUploadPolicy()
    const rl = await checkRateLimit('urlimport', clientIP, { limit: policy.limits.urlImportPerMin })
    if (!rl.allowed) {
      throw createError({ statusCode: 429, message: `导入请求过于频繁，请 ${rl.retryAfter ?? 60} 秒后重试` })
    }

    const body = await readUploadJson(event, 128 * 1024, { idleTimeoutMs: 15000, totalTimeoutMs: 30000 })
    const { url, returnBase64 = false } = body

    if (!url) {
      throw createError({ statusCode: 400, message: '请提供媒体 URL' })
    }

    const isArrayUrl = Array.isArray(url)
    const rawUrls = isArrayUrl ? url : [url]
    if (rawUrls.some(u => typeof u !== 'string')) {
      throw createError({ statusCode: 400, message: 'URL 必须是字符串' })
    }
    // 先按原始数量截断防超长重复数组，再去重
    if (rawUrls.length > MAX_URL_IMPORT_BATCH) {
      throw createError({ statusCode: 400, message: `单次最多导入 ${MAX_URL_IMPORT_BATCH} 个 URL` })
    }
    const urls = [...new Set(rawUrls.map(u => u.trim()).filter(Boolean))]
    if (urls.length === 0) {
      throw createError({ statusCode: 400, message: '请提供至少一个媒体 URL' })
    }

    // 统一读取 uploadPolicy（新单一事实源）
    const uploadConfig = processingToFlat(policy.processing)
    const moderationEnabled = policy.contentSafety?.enabled === true

    const results = []
    const errors = []
    const abortController = new AbortController()
    const onDisconnect = () => {
      if (!event.node.res.writableEnded) abortController.abort()
    }
    event.node.res.once('close', onDisconnect)

    try {
      for (let i = 0; i < urls.length; i++) {
        if (abortController.signal.aborted) break
        const currentUrl = urls[i]
        if (i > 0) {
          await new Promise(resolve => setTimeout(resolve, 300))
          if (abortController.signal.aborted) break
        }

        try {
          const responseData = await importMediaFromUrl({
            event,
            url: currentUrl,
            owner,
            ownerRole: owner?.role || USER_ROLES.USER,
            uploadedByType,
            // 管理员 URL 导入不再硬编码 public，与 multipart 上传一致走默认可见性
            visibility: body.visibility === 'public' ? 'public' : 'private',
            uploadConfig,
            enableModeration: moderationEnabled,
            returnBase64,
            apiKeyId,
            signal: abortController.signal
          })

          results.push({ success: true, data: responseData })
        } catch (error) {
          if (abortController.signal.aborted) break
          errors.push({
            success: false,
            error: error.statusCode ? error.message : '导入失败，请稍后重试'
          })
        }
      }
    } finally {
      event.node.res.off('close', onDisconnect)
    }

    if (isArrayUrl) {
      return {
        success: true,
        message: `处理完成：${results.length} 个成功，${errors.length} 个失败`,
        data: {
          results,
          errors,
          total: urls.length,
          successCount: results.length,
          errorCount: errors.length
        }
      }
    }

    if (results.length > 0) {
      return {
        success: true,
        message: '导入成功',
        data: results[0].data
      }
    }

    throw createError({ statusCode: 400, message: errors[0]?.error || '导入失败' })
  } catch (error) {
    if (error.statusCode) {
      throw error
    }

    console.error('[Upload] URL 导入失败:', error)
    throw createError({
      statusCode: 500,
      message: '导入失败，请稍后重试'
    })
  }
})
