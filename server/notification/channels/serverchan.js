/**
 * Server酱渠道：发送与连通性测试（固定域名 sctapi.ftqq.com，15s 超时）。
 */
import { isValidImageUrl } from '../template.js'

const SERVERCHAN_API = 'https://sctapi.ftqq.com'

const escapeMd = (v = '') => String(v).replace(/([\\_*`\[\]()])/g, '\\$1')

async function postServerChan(sendKey, params) {
  // sendKey 进入 URL 路径，严格白名单校验（防注入）
  if (!/^[A-Za-z0-9_]+$/.test(String(sendKey))) {
    throw new Error('无效的 SendKey 格式')
  }
  const response = await fetch(`${SERVERCHAN_API}/${sendKey}.send`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: params,
    signal: AbortSignal.timeout(15000)
  })
  const data = await response.json()
  if (data.code !== 0) {
    const err = new Error(data.message || 'Server酱发送失败')
    err.raw = data
    throw err
  }
  return data
}

export async function send(config, payload) {
  const { serverchan } = config

  if (!serverchan.sendKey) {
    console.warn('[Notification] Server酱 SendKey 未配置')
    return { success: false, error: 'Server酱 SendKey 未配置' }
  }

  try {
    console.log('[Notification] Server酱通知预发送:', payload.title)

    const imageUrl = payload.data?.url || payload.data?.imageUrl
    const hasValidImageUrl = isValidImageUrl(imageUrl)

    // 先转义动态字段再拼接固定 Markdown 结构，避免破坏图片预览语法且防止注入 **bold**
    const parts = [escapeMd(payload.message)]
    if (hasValidImageUrl && payload.data?.uploaderType !== 'video') {
      const safeUrl = String(imageUrl).replace(/\(/g, '%28').replace(/\)/g, '%29')
      parts.push(`![图片预览](${safeUrl})`)
    }

    if (payload.data && Object.keys(payload.data).length > 0) {
      const lines = ['### 详细信息']
      for (const [key, value] of Object.entries(payload.data)) {
        if (key === 'url' || key === 'imageUrl') continue
        const displayValue = typeof value === 'object' ? JSON.stringify(value) : value
        lines.push(`- **${escapeMd(key)}**: ${escapeMd(String(displayValue))}`)
      }
      parts.push(lines.join('\n'))
    }

    await postServerChan(serverchan.sendKey, new URLSearchParams({
      text: escapeMd(payload.title),
      desp: parts.join('\n\n')
    }))

    console.log('[Notification] Server酱通知发送成功:', payload.title)
    return { success: true }
  } catch (error) {
    console.error('[Notification] Server酱发送失败:', error.raw || error)
    return { success: false, error: error.message }
  }
}

export async function test(serverchanConfig) {
  try {
    if (!serverchanConfig.sendKey) {
      return { success: false, error: '请提供 Server酱 SendKey' }
    }

    const content = `这是一条测试通知，用于验证 Server酱 配置是否正确。\n\n发送时间: ${new Date().toISOString()}`
    await postServerChan(serverchanConfig.sendKey, new URLSearchParams({
      text: '测试通知',
      desp: content
    }))
    return { success: true, message: '测试通知发送成功' }
  } catch (error) {
    console.error('[Notification] Server酱测试失败:', error.raw || error)
    return { success: false, error: error.message }
  }
}
