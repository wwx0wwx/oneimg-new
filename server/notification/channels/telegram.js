/**
 * Telegram 渠道：直接使用原生 fetch 调用 Bot API（移除已废弃的 node-telegram-bot-api / request 依赖）。
 */
import { readFile } from 'fs/promises'
import { existsSync } from 'fs'
import { getMediaPath, getMimeTypeByExtension } from '../../utils/media.js'
import { escapeMarkdown, isValidImageUrl } from '../template.js'

const TELEGRAM_TIMEOUT_MS = 15000

function getApiBase() {
  return (process.env.TELEGRAM_API_URL || 'https://api.telegram.org').replace(/\/+$/, '')
}

async function callTelegram(token, method, body, isFormData = false) {
  const url = `${getApiBase()}/bot${encodeURIComponent(token)}/${method}`
  const res = await fetch(url, {
    method: 'POST',
    headers: isFormData ? undefined : { 'Content-Type': 'application/json' },
    body: isFormData ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS)
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || !data.ok) {
    throw new Error(data.description || `Telegram API HTTP ${res.status}`)
  }
  return data
}

function buildTelegramMessage(payload, includeImageUrl = false) {
  let message = `*${escapeMarkdown(payload.title)}*\n${escapeMarkdown(payload.message)}`

  if (payload.data && Object.keys(payload.data).length > 0) {
    message += '\n\n*详细信息:*'
    for (const [key, value] of Object.entries(payload.data)) {
      if (!includeImageUrl && (key === 'url' || key === 'imageUrl')) continue
      const displayValue = typeof value === 'object' ? JSON.stringify(value) : value
      // code span 内反引号与反斜杠转义即可，避免多余反斜杠破坏渲染
      const safeVal = String(displayValue).replace(/([\\`])/g, '\\$1')
      message += `\n• ${escapeMarkdown(key)}: \`${safeVal}\``
    }
  }

  return message
}

async function readLocalMedia(filename) {
  try {
    const filepath = getMediaPath(filename)
    if (!existsSync(filepath)) return null
    return await readFile(filepath)
  } catch (error) {
    console.warn('[Notification] 读取本地媒体出错:', error.message)
    return null
  }
}

async function sendTextFallback(token, chatId, payload, imageUrl, hasValidImageUrl) {
  let fallbackMessage = buildTelegramMessage(payload, true)
  if (hasValidImageUrl) {
    const safeUrl = String(imageUrl).replace(/\(/g, '%28').replace(/\)/g, '%29')
    fallbackMessage += `\n\n🔗 [查看媒体](${safeUrl})`
  }
  await callTelegram(token, 'sendMessage', {
    chat_id: chatId,
    text: fallbackMessage,
    parse_mode: 'Markdown',
    disable_web_page_preview: false
  })
}

export async function send(config, payload) {
  const { telegram } = config

  if (!telegram.token || !telegram.chatId) {
    console.warn('[Notification] Telegram Token 或 Chat ID 未配置')
    return { success: false, error: 'Telegram Token 或 Chat ID 未配置' }
  }

  try {
    console.log('[Notification] Telegram 通知预发送:', payload.title)

    const chatId = telegram.chatId
    const imageUrl = payload.data?.url || payload.data?.imageUrl
    const hasValidImageUrl = isValidImageUrl(imageUrl)
    const localFilename = payload.data?.filename
    const format = payload.data?.format || (localFilename ? localFilename.split('.').pop() : 'jpg')
    const isVideo = payload.data?.uploaderType === 'video' || ['mp4', 'webm', 'mov'].includes(String(format).toLowerCase())

    let mediaBuffer = null
    if (localFilename && !isVideo) {
      mediaBuffer = await readLocalMedia(localFilename)
    } else if (localFilename && isVideo && (payload.data?.size || 0) <= 20 * 1024 * 1024) {
      mediaBuffer = await readLocalMedia(localFilename)
    }

    if (mediaBuffer) {
      const caption = buildTelegramMessage(payload, false)
      const contentType = getMimeTypeByExtension(format)
      const form = new FormData()
      form.append('chat_id', String(chatId))
      form.append('caption', caption)
      form.append('parse_mode', 'Markdown')
      form.append(isVideo ? 'video' : 'photo', new Blob([mediaBuffer], { type: contentType }), localFilename)

      try {
        await callTelegram(telegram.token, isVideo ? 'sendVideo' : 'sendPhoto', form, true)
      } catch (mediaError) {
        console.warn('[Notification] Telegram 媒体发送失败，回退文本:', mediaError.message)
        await sendTextFallback(telegram.token, chatId, payload, imageUrl, hasValidImageUrl)
      }
    } else if (hasValidImageUrl) {
      await sendTextFallback(telegram.token, chatId, payload, imageUrl, hasValidImageUrl)
    } else {
      await callTelegram(telegram.token, 'sendMessage', {
        chat_id: chatId,
        text: buildTelegramMessage(payload, true),
        parse_mode: 'Markdown'
      })
    }

    console.log('[Notification] Telegram 通知发送成功:', payload.title)
    return { success: true }
  } catch (error) {
    console.error('[Notification] Telegram 发送失败:', error.message)
    return { success: false, error: error.message }
  }
}

export async function test(telegramConfig) {
  try {
    if (!telegramConfig.token || !telegramConfig.chatId) {
      return { success: false, error: '请提供 Token 和 Chat ID' }
    }

    const message = `*测试通知*\n这是一条测试通知，用于验证 Telegram 配置是否正确。\n\n_发送时间: ${new Date().toISOString()}_`
    await callTelegram(telegramConfig.token, 'sendMessage', {
      chat_id: telegramConfig.chatId,
      text: message,
      parse_mode: 'Markdown'
    })
    return { success: true, message: '测试通知发送成功' }
  } catch (error) {
    console.error('[Notification] Telegram 测试失败:', error.message)
    return { success: false, error: error.message }
  }
}
