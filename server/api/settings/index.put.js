import db from '../../utils/db.js'
import { DEFAULT_APP_SETTINGS } from '../../utils/appSettingsDefaults.js'
import { requireAdmin } from '../../utils/auth.js'
import { sanitizeAnnouncementHtml } from '../../utils/announcement.js'

export default defineEventHandler(async (event) => {
  try {
    await requireAdmin(event)

    const currentSettings = await db.settings.findOne({ key: 'appSettings' })
    const currentValue = currentSettings?.value || JSON.parse(JSON.stringify(DEFAULT_APP_SETTINGS))

    const body = await readBody(event)
    const updatedValue = { ...currentValue }

    if (body.supportContact !== undefined) updatedValue.supportContact = String(body.supportContact).trim().slice(0, 200)

    if (body.appName !== undefined) {
      updatedValue.appName = String(body.appName || 'OneImg').trim() || 'OneImg'
    }

    if (body.appLogo !== undefined) {
      updatedValue.appLogo = String(body.appLogo || '').trim()
    }

    if (body.backgroundUrl !== undefined) {
      updatedValue.backgroundUrl = String(body.backgroundUrl || '').trim()
    }

    if (body.backgroundBlur !== undefined) {
      let blurValue = parseInt(body.backgroundBlur) || 0
      if (blurValue < 0) blurValue = 0
      if (blurValue > 20) blurValue = 20
      updatedValue.backgroundBlur = blurValue
    }

    if (body.siteUrl !== undefined) {
      let siteUrlValue = String(body.siteUrl || '').trim()
      if (siteUrlValue) {
        try {
          const url = new URL(siteUrlValue)
          if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Error()
        } catch { throw createError({ statusCode: 400, message: '请填写有效的 HTTP 或 HTTPS 站点地址' }) }
        siteUrlValue = siteUrlValue.replace(/\/+$/, '')
      }
      updatedValue.siteUrl = siteUrlValue
    }

    if (body.appDescription !== undefined) {
      updatedValue.appDescription = String(body.appDescription || '').trim() || 'OneImg 是一个面向个人使用的媒体床，统一管理图片与视频。'
    }

    if (body.announcement !== undefined) {
      if (body.announcement === null) {
        updatedValue.announcement = {
          enabled: false,
          content: '',
          displayType: 'modal'
        }
      } else {
        updatedValue.announcement = {
          enabled: body.announcement.enabled !== undefined
            ? !!body.announcement.enabled
            : (currentValue.announcement?.enabled || false),
          content: body.announcement.content !== undefined
            ? sanitizeAnnouncementHtml(String(body.announcement.content || ''))
            : (currentValue.announcement?.content || ''),
          displayType: body.announcement.displayType !== undefined
            ? (['modal', 'banner'].includes(body.announcement.displayType) ? body.announcement.displayType : 'modal')
            : (currentValue.announcement?.displayType || 'modal')
        }
      }
    }

    const keys = Object.keys(updatedValue).filter(key => Object.hasOwn(body, key))
    const patch = Object.fromEntries(keys.map(key => ['value.' + key, updatedValue[key]]))
    await db.settings.update({ key: 'appSettings' },
      { $set: { ...patch, updatedAt: new Date().toISOString() } }, { upsert: true })
    const saved = await db.settings.findOne({ key: 'appSettings' })

    return {
      success: true,
      message: '设置已保存',
      data: saved.value
    }
  } catch (error) {
    if (error.statusCode) {
      throw error
    }

    console.error('[Settings] 更新应用设置失败:', error)
    throw createError({
      statusCode: 500,
      message: '保存设置失败'
    })
  }
})
