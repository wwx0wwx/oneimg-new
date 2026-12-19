import { readFile } from 'fs/promises'
import { existsSync } from 'fs'
import { getMediaPath, getMimeTypeByExtension } from './media.js'
import { pinnedFetch } from './netGuard.js'

// ============ 出站请求共享助手（此前三个适配器各自复制一份） ============

/**
 * 固定 IP 的 multipart POST。返回解析后的 JSON。
 * FormData 使用 form-data 库构建（与外部 API 的兼容性最好），getBuffer 后统一经 pinnedFetch 发送。
 */
async function postMultipart(url, { fieldName, buffer, filename, contentType, headers = {}, timeoutMs = 30000 }) {
  const FormDataLib = (await import('form-data')).default
  const form = new FormDataLib()
  form.append(fieldName, buffer, { filename, contentType })
  const response = await pinnedFetch(url, {
    method: 'POST',
    body: form.getBuffer(),
    headers: { ...form.getHeaders(), ...headers },
    timeoutMs
  })
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`HTTP ${response.status}`)
  }
  try {
    return JSON.parse(response.body.toString('utf8'))
  } catch {
    throw new Error('响应不是有效 JSON')
  }
}


/**
 * 内容审核服务 - 支持多厂商API适配
 */

// 厂商默认配置（统一定义，其他地方引用）
export const MODERATION_PROVIDERS = {
  nsfwdet: {
    name: 'NSFW Detector',
    apiUrl: 'https://nsfwdet.com/api/v1/detect-nsfw',
    // 注意：env 密钥不写入默认配置对象——运行时由 detect() 的 env 回退提供
    apiKey: '',
    threshold: 0.5
  },
  'nsfw_detector': {
    name: 'nsfw_detector',
    apiUrl: '',  // 需在设置中自行配置
    apiKey: '',  // 如需认证可通过 NSFW_DETECTOR_API_KEY 提供
    threshold: 0.8  // 违规阈值，默认80%，nsfw值超过此阈值判定为违规
  }
}

// 获取默认的内容安全配置
export function getDefaultContentSafetyConfig() {
  return {
    enabled: false,
    provider: 'nsfwdet',
    autoBlacklistIp: false,  // 是否自动将违规 IP 加入黑名单
    providers: Object.fromEntries(
      Object.entries(MODERATION_PROVIDERS).map(([key, config]) => [
        key,
        { ...config }
      ])
    )
  }
}

// 厂商适配器注册表
const providerAdapters = {
  /**
   * nsfwdet.com 适配器
   * API: https://nsfwdet.com/api/v1/detect-nsfw
   * Request: multipart/form-data, image file
   * Response: { result: { normal: 0.96, nsfw: 0.04 }, code: 0 }
   */
  nsfwdet: {
    name: MODERATION_PROVIDERS.nsfwdet.name,
    defaultApiUrl: MODERATION_PROVIDERS.nsfwdet.apiUrl,
    defaultApiKey: MODERATION_PROVIDERS.nsfwdet.apiKey,
    defaultThreshold: MODERATION_PROVIDERS.nsfwdet.threshold,

    /**
     * 调用API进行检测
     * @param {Buffer} imageBuffer - 图片二进制数据
     * @param {string} filename - 文件名
     * @param {object} config - 厂商配置
     * @returns {Promise<object>} - { success, isNsfw, score, rawResult, error }
     */
    async detect(imageBuffer, filename, config) {
      try {
        const apiUrl = config.apiUrl || this.defaultApiUrl
        // 密钥优先级：库中配置 > 环境变量（默认配置恒空串，env 不落库）
        const apiKey = config.apiKey || process.env.NSFWDET_API_KEY || this.defaultApiKey

        // 构建 FormData（使用 Node.js 原生支持的方式）
        const FormData = (await import('form-data')).default
        const formData = new FormData()
        formData.append('image', imageBuffer, {
          filename: filename,
          contentType: getMimeTypeByExtension(filename)
        })

        // 构建请求头
        const headers = {
          ...formData.getHeaders()
        }

        // 添加 API Key 请求头
        if (apiKey) {
          headers['X-API-Key'] = apiKey
        }

        // 使用 undici 或 node-fetch 兼容的方式发送请求
        // form-data 库需要转换为 Buffer 才能正确与 fetch 配合使用
        const formBuffer = formData.getBuffer()

        // 发送请求（固定 IP 出站 + 30s 超时）
        let response
        try {
          response = await pinnedFetch(apiUrl, {
            method: 'POST',
            body: formBuffer,
            headers,
            timeoutMs: 30000
          })
        } catch (err) {
          return { success: false, error: `检测请求失败: ${err.message}` }
        }

        if (response.status < 200 || response.status >= 300) {
          return {
            success: false,
            error: `API请求失败: HTTP ${response.status}`
          }
        }

        let result
        try {
          result = JSON.parse(response.body.toString('utf8'))
        } catch {
          return { success: false, error: 'API响应不是有效 JSON' }
        }

        // 解析响应
        if (result.code !== 0) {
          return {
            success: false,
            error: `API返回错误: code=${result.code}`
          }
        }

        const nsfwScore = result.result?.nsfw || 0
        const threshold = config.threshold || this.defaultThreshold

        return {
          success: true,
          isNsfw: nsfwScore >= threshold,
          score: nsfwScore,
          threshold: threshold,
          rawResult: result
        }
      } catch (error) {
        return {
          success: false,
          error: error.message || '检测请求失败'
        }
      }
    }
  },

  /**
   * nsfw_detector 适配器（自建服务）
   * API: 需在设置中自行配置
   * Request: multipart/form-data, file 字段
   * Response: { status: "success", result: { sfw: 0.0014, nsfw: 0.9986 } }
   * 判定：result.nsfw >= threshold（默认 0.8）为违规。
   */
  'nsfw_detector': {
    name: MODERATION_PROVIDERS['nsfw_detector'].name,
    defaultApiUrl: MODERATION_PROVIDERS['nsfw_detector'].apiUrl,
    defaultApiKey: MODERATION_PROVIDERS['nsfw_detector'].apiKey,

    async detect(imageBuffer, filename, config) {
      try {
        const apiUrl = config.apiUrl || this.defaultApiUrl
        // 使用独立环境变量，避免与 nsfwdet 密钥串用泄露
        const apiKey = config.apiKey || process.env.NSFW_DETECTOR_API_KEY || this.defaultApiKey

        if (!apiUrl) {
          return { success: false, error: 'nsfw_detector 服务 API 地址未配置，请在设置中配置' }
        }

        const result = await postMultipart(apiUrl, {
          fieldName: 'file',
          buffer: imageBuffer,
          filename,
          contentType: getMimeTypeByExtension(filename),
          headers: {
            'Accept': 'application/json, text/plain, */*',
            ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
          }
        })

        if (result.status !== 'success') {
          return { success: false, error: `API返回错误状态: ${String(result.status || 'unknown').slice(0, 64)}` }
        }

        // 使用配置的阈值判断是否违规（默认80%）
        const nsfwScore = result.result?.nsfw || 0
        const threshold = config.threshold !== undefined ? config.threshold : 0.8
        return {
          success: true,
          isNsfw: nsfwScore >= threshold,
          score: nsfwScore,
          threshold,
          rawResult: result
        }
      } catch (error) {
        return { success: false, error: error.message || '检测请求失败' }
      }
    }
  }
}

/**
 * 执行内容审核
 * @param {string} imageId - 图片ID
 * @param {string} filename - 文件名
 * @param {object} contentSafetyConfig - 内容安全配置
 * @returns {Promise<object>} - 审核结果
 */
export async function moderateImage(imageId, filename, contentSafetyConfig) {
  if (!contentSafetyConfig?.enabled) {
    return {
      success: true,
      skipped: true,
      reason: '内容安全检测未启用'
    }
  }

  const providerKey = contentSafetyConfig.provider
  // 优先使用用户配置，如果不存在则使用默认配置
  let providerConfig = contentSafetyConfig.providers?.[providerKey]

  // 如果用户配置不存在，使用默认配置
  if (!providerConfig) {
    const defaultConfig = getDefaultContentSafetyConfig()
    providerConfig = defaultConfig.providers?.[providerKey]
  }

  if (!providerConfig) {
    return {
      success: false,
      error: `检测服务 ${providerKey} 配置不存在`
    }
  }

  const adapter = providerAdapters[providerKey]
  if (!adapter) {
    return {
      success: false,
      error: `不支持的检测服务: ${providerKey}`
    }
  }

  // 读取图片文件
  const filePath = getMediaPath(filename)
  if (!existsSync(filePath)) {
    return {
      success: false,
      error: '图片文件不存在'
    }
  }

  try {
    // 出站安全由 pinnedFetch 统一处理（地址校验 + 固定 IP 连接 + 超时），
    // 管理员可配的检测服务地址同样不允许指向内网/回环
    const imageBuffer = await readFile(filePath)
    const result = await adapter.detect(imageBuffer, filename, providerConfig)

    return {
      ...result,
      provider: providerKey,
      imageId: imageId
    }
  } catch (error) {
    return {
      success: false,
      error: error.message || '读取图片文件失败'
    }
  }
}

/**
 * 获取支持的厂商列表
 */
export function getSupportedProviders() {
  return Object.entries(providerAdapters).map(([key, adapter]) => ({
    key,
    name: adapter.name,
    defaultApiUrl: adapter.defaultApiUrl,
    defaultThreshold: adapter.defaultThreshold
  }))
}

/**
 * 验证厂商配置是否有效
 */
export function validateProviderConfig(providerKey, config) {
  const adapter = providerAdapters[providerKey]
  if (!adapter) {
    return { valid: false, error: `不支持的检测服务: ${providerKey}` }
  }

  if (config.threshold !== undefined) {
    if (typeof config.threshold !== 'number' || config.threshold < 0 || config.threshold > 1) {
      return { valid: false, error: '阈值必须是 0-1 之间的数字' }
    }
  }

  return { valid: true }
}

export default {
  moderateImage,
  getSupportedProviders,
  validateProviderConfig,
  getDefaultContentSafetyConfig,
  MODERATION_PROVIDERS
}