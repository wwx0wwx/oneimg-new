import https from 'https'
import http from 'http'
import { getRandomHeaders } from './fetchHeaders.js'
import { getUploadPolicy } from './uploadPolicy.js'
import { createMediaRecord, validateMediaByConfig, getClientIP, getMaxFileSizeForRole } from './mediaService.js'
import { getMediaTypeByMime } from './media.js'
import { resolveOutboundAddr } from './netGuard.js'
import { nameFromUrl } from '../../shared/mediaFormats.js'
import { sendUploadNotification } from '../notification/index.js'

const URL_IMPORT_TIMEOUT = 15000
const URL_IMPORT_TOTAL_TIMEOUT = 60000
const MAX_REMOTE_FILE_SIZE = 100 * 1024 * 1024
// 服务端批量导入上限（与前端一致，防止绕过前端限制）
export const MAX_URL_IMPORT_BATCH = 20

/**
 * 固定 IP 流式下载：
 * - DNS 校验得到的 IP 直接作为连接地址（lookup 钩子返回该 IP）
 * - 不跟随重定向（3xx 视为错误）
 * - 拒绝非 identity 的 Content-Encoding（避免原始压缩流污染及解压炸弹）
 * - 支持 AbortSignal（客户端断开时立即终止）
 */
function downloadWithPinnedIp(url, ip, family, headers, maxBytes, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('导入已取消'))
      return
    }

    const client = url.protocol === 'https:' ? https : http
    const pinnedLookup = (_host, opts, cb) => {
      if (typeof opts === 'function') return opts(null, ip, family)
      if (opts && opts.all) return cb(null, [{ address: ip, family }])
      return cb(null, ip, family)
    }

    let settled = false
    const fail = (err) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const succeed = (val) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(val)
    }

    const req = client.request(url, {
      lookup: pinnedLookup,
      headers
    }, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400) {
        res.resume()
        fail(new Error(`目标返回重定向（${res.statusCode}），已拒绝跟随`))
        return
      }
      if (res.statusCode !== 200) {
        res.resume()
        fail(new Error(`HTTP ${res.statusCode}`))
        return
      }

      const contentEncoding = String(res.headers['content-encoding'] || '').trim().toLowerCase()
      if (contentEncoding && contentEncoding !== 'identity') {
        res.resume()
        fail(new Error(`不支持的远程响应编码：${contentEncoding}`))
        return
      }

      const contentType = res.headers['content-type'] || ''
      const contentLength = Number(res.headers['content-length'] || 0)
      if (contentLength > maxBytes) {
        res.resume()
        fail(new Error(`远程媒体大小超过限制（最大 ${Math.round(maxBytes / 1024 / 1024)}MB）`))
        return
      }

      const chunks = []
      let received = 0
      res.on('data', (chunk) => {
        received += chunk.length
        if (received > maxBytes) {
          req.destroy()
          fail(new Error(`远程媒体大小超过限制（最大 ${Math.round(maxBytes / 1024 / 1024)}MB）`))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => succeed({ buffer: Buffer.concat(chunks), contentType }))
      res.on('error', fail)
    })

    const onAbort = () => {
      req.destroy()
      fail(new Error('导入已取消'))
    }
    const deadlineTimer = setTimeout(() => {
      req.destroy()
      fail(new Error('下载超时'))
    }, URL_IMPORT_TOTAL_TIMEOUT)
    deadlineTimer.unref?.()

    const cleanup = () => {
      clearTimeout(deadlineTimer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })

    req.setTimeout(URL_IMPORT_TIMEOUT, () => {
      req.destroy()
      fail(new Error('下载超时'))
    })
    req.on('error', fail)
    req.end()
  })
}

export async function importMediaFromUrl({ event, url, owner, ownerRole, uploadedByType, visibility, uploadConfig, enableModeration = false, returnBase64 = false, apiKeyId = null, signal = null }) {
  let mediaUrl
  try {
    mediaUrl = new URL(url)
    if (!['http:', 'https:'].includes(mediaUrl.protocol)) {
      throw new Error('协议不支持')
    }
  } catch {
    throw createError({ statusCode: 400, message: '无效的 URL 格式' })
  }

  // 校验并固定连接 IP（私网/回环/映射地址/无法解析均拒绝）
  const { ip, family } = await resolveOutboundAddr(mediaUrl.hostname)

  const mediaConfig = await getUploadPolicy()
  let buffer
  let contentType
  try {
    const result = await downloadWithPinnedIp(
      mediaUrl, ip, family,
      getRandomHeaders(mediaUrl),
      Math.min(MAX_REMOTE_FILE_SIZE, getMaxFileSizeForRole(mediaConfig, ownerRole)),
      signal
    )
    buffer = result.buffer
    contentType = result.contentType
  } catch (error) {
    throw createError({ statusCode: 400, message: `无法下载媒体: ${error.message}` })
  }

  const mediaType = getMediaTypeByMime(contentType)
  if (mediaType === 'unknown') {
    throw createError({ statusCode: 400, message: 'URL 指向的不是支持的图片或视频资源' })
  }

  const file = {
    buffer,
    originalFilename: nameFromUrl(mediaUrl, contentType),
    mimetype: contentType.split(';')[0] || '',
    size: buffer.length
  }

  await validateMediaByConfig({
    file,
    role: ownerRole,
    config: mediaConfig,
    allowAnonymousUpload: false
  })

  const { response: mediaResponse } = await createMediaRecord({
    event,
    file,
    owner,
    uploadedByType,
    visibility,
    uploadConfig,
    enableModeration,
    sourceUrl: url,
    apiKeyId
  })

  sendUploadNotification({ ...mediaResponse, url: mediaResponse.fullUrl },
    { name: owner.name, type: mediaType, ip: getClientIP(event) }).catch(() => {})
  if (returnBase64 && mediaType === 'image') {
    mediaResponse.base64 = buffer.toString('base64')
  }

  return mediaResponse
}
