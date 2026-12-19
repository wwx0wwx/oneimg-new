import { importUrls } from '../../../shared/importEvents.js'
import { readUploadJson } from '../../utils/media.js'
import { getClientIP } from '../../utils/mediaService.js'
import { importMediaFromUrl, MAX_URL_IMPORT_BATCH } from '../../utils/urlImport.js'
import { getUploadPolicy, processingToFlat } from '../../utils/uploadPolicy.js'
import { checkRateLimit } from '../../utils/rateLimit.js'
import { isBlacklisted } from '../../utils/ipBlacklist.js'

async function downloadAndSaveMedia({ event, url, uploadConfig, owner, ownerRole, mediaConfig, enableModeration, signal }) {
  return await importMediaFromUrl({
    event,
    url,
    owner,
    ownerRole,
    uploadedByType: 'url',
    visibility: mediaConfig.defaultUserVisibility || 'private',
    uploadConfig,
    enableModeration,
    signal
  })
}

export default defineEventHandler(async (event) => {
  try {
    const user = await requireAuthUser(event)
    const owner = getMediaOwnerFromUser(user)
    const ownerRole = resolveUploadRole(user)

    // 先检查黑名单再计限速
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
    const { urls } = body

    if (!urls || !Array.isArray(urls) || urls.length === 0) {
      throw createError({ statusCode: 400, message: '请提供媒体 URL 列表' })
    }

    if (urls.some(u => typeof u !== 'string')) throw createError({ statusCode: 400, message: 'URL 必须是字符串' })
    const validUrls = importUrls(urls.join('\n'))
    if (validUrls.length === 0) {
      throw createError({ statusCode: 400, message: '请提供有效的媒体 URL' })
    }
    // 服务端强制批量上限，前端限制可被绕过
    if (validUrls.length > MAX_URL_IMPORT_BATCH) {
      throw createError({ statusCode: 400, message: `单次最多导入 ${MAX_URL_IMPORT_BATCH} 个 URL` })
    }

    // 统一读取 uploadPolicy（新单一事实源）
    const uploadConfig = processingToFlat(policy.processing)
    const mediaConfig = { defaultUserVisibility: body.visibility === 'public' ? 'public' : 'private' }
    const moderationEnabled = policy.contentSafety?.enabled === true

    setHeader(event, 'Content-Type', 'text/event-stream')
    setHeader(event, 'Cache-Control', 'no-cache')
    setHeader(event, 'Connection', 'keep-alive')
    setHeader(event, 'X-Accel-Buffering', 'no')

    const responseStream = event.node.res
    const abortController = new AbortController()
    const onDisconnect = () => {
      if (!responseStream.writableEnded) abortController.abort()
    }
    event.node.res.once('close', onDisconnect)

    const sendEvent = (eventType, data) => {
      if (responseStream.writableEnded || responseStream.destroyed) return
      const eventData = JSON.stringify(data)
      responseStream.write(`event: ${eventType}\n`)
      responseStream.write(`data: ${eventData}\n\n`)
    }

    sendEvent('start', {
      total: validUrls.length,
      message: '开始导入媒体'
    })

    const results = []
    let successCount = 0
    let failCount = 0

    for (let i = 0; i < validUrls.length; i++) {
      if (abortController.signal.aborted) break
      const url = validUrls[i]
      const index = i + 1

      sendEvent('progress', {
        index,
        total: validUrls.length,
        url,
        status: 'downloading',
        message: `正在导入第 ${index}/${validUrls.length} 个媒体项`
      })

      try {
        const result = await downloadAndSaveMedia({
          event,
          url,
          uploadConfig,
          owner,
          ownerRole,
          mediaConfig,
          enableModeration: moderationEnabled,
          signal: abortController.signal
        })
        successCount++
        results.push({ url, success: true, data: result })

        sendEvent('progress', {
          index,
          total: validUrls.length,
          url,
          status: 'success',
          message: `第 ${index}/${validUrls.length} 个媒体项导入成功`,
          data: result
        })
      } catch (error) {
        if (abortController.signal.aborted) break
        failCount++
        const errorMessage = error.statusCode ? (error.message || '导入失败') : '导入失败，请稍后重试'
        results.push({ url, success: false, error: errorMessage })

        sendEvent('progress', {
          index,
          total: validUrls.length,
          url,
          status: 'error',
          message: `第 ${index}/${validUrls.length} 个媒体项导入失败: ${errorMessage}`,
          error: errorMessage
        })
      }

      if (i < validUrls.length - 1 && !abortController.signal.aborted) {
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }

    event.node.res.off('close', onDisconnect)
    if (!abortController.signal.aborted) {
      sendEvent('complete', {
        total: validUrls.length,
        successCount,
        failCount,
        message: `导入完成：成功 ${successCount} 个，失败 ${failCount} 个`,
        results
      })
      responseStream.end()
    }
  } catch (error) {
    if (!event.node.res.headersSent) {
      if (error.statusCode) {
        throw error
      }

      console.error('[Upload] 批量 URL 导入失败:', error)
      throw createError({
        statusCode: 500,
        message: '导入失败，请稍后重试'
      })
    }

    const responseStream = event.node.res
    const errorData = JSON.stringify({
      error: error.message || '导入失败',
      message: '导入过程中发生错误'
    })
    responseStream.write(`event: error\n`)
    responseStream.write(`data: ${errorData}\n\n`)
    responseStream.end()
  }
})
