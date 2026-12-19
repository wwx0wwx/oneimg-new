import { requireAdmin } from '../../utils/auth.js'
import { saveNotificationConfig, getNotificationConfig, NOTIFICATION_TYPES, NOTIFICATION_METHODS } from '../../notification/index.js'
import { getNotificationConfigMasked, resolveWebhook } from '../../notification/config.js'
import { isMaskedSecret } from '../../utils/secretBox.js'

export default defineEventHandler(async (event) => {
  try {
    await requireAdmin(event)

    const body = await readBody(event)
    const { enabled, method, types, webhook } = body
    const { telegram, email, serverchan } = body

    if (method && !Object.values(NOTIFICATION_METHODS).includes(method)) {
      throw createError({
        statusCode: 400,
        message: `不支持的通知方式: ${method}`
      })
    }

    // 客户端提交的可能是脱敏占位（****）或留空：这些情况保留库中已有密钥，避免掩码覆盖真实值
    const current = await getNotificationConfig()
    const keepOr = (incoming, existing) => (incoming === undefined || isMaskedSecret(incoming) ? existing : incoming)

    // 未传字段保留库中现值（与密钥 keepOr 语义一致，防止部分提交静默关停）
    const keepBool = (incoming, existing) => incoming === undefined ? existing : incoming === true
    const config = {
      enabled: keepBool(enabled, current.enabled),
      method: method || current.method || NOTIFICATION_METHODS.WEBHOOK,
      types: {
        [NOTIFICATION_TYPES.LOGIN]: keepBool(types?.login, current.types.login),
        [NOTIFICATION_TYPES.UPLOAD]: keepBool(types?.upload, current.types.upload),
        [NOTIFICATION_TYPES.NSFW_DETECTED]: keepBool(types?.nsfw, current.types.nsfw)
      },
      webhook: resolveWebhook(webhook, current.webhook),
      telegram: {
        token: keepOr(telegram?.token, current.telegram.token),
        chatId: telegram?.chatId || current.telegram.chatId || ''
      },
      email: {
        service: email?.service || current.email.service || '',
        user: email?.user || current.email.user || '',
        pass: keepOr(email?.pass, current.email.pass),
        to: email?.to || current.email.to || ''
      },
      serverchan: {
        sendKey: keepOr(serverchan?.sendKey, current.serverchan.sendKey)
      }
    }

    const result = await saveNotificationConfig(config)
    if (!result.success) {
      throw createError({
        statusCode: 500,
        message: result.error || '保存配置失败'
      })
    }

    // 响应与 GET 一律脱敏回显（config 中的密钥为明文/解密值，不可直接返回）
    const maskedConfig = await getNotificationConfigMasked()
    return {
      success: true,
      message: '通知配置已保存',
      data: maskedConfig
    }
  } catch (error) {
    if (error.statusCode) {
      throw error
    }

    console.error('[Notification] 保存通知配置失败:', error)
    throw createError({
      statusCode: 500,
      message: '保存通知配置失败'
    })
  }
})
