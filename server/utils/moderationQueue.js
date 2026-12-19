import db from './db.js'
import { moderateImage } from './moderation.js'
import { v4 as uuidv4 } from 'uuid'
import { addToBlacklist } from './ipBlacklist.js'
import { sendNsfwNotification } from '../notification/index.js'

/**
 * 内容审核任务队列处理器
 *
 * 任务状态:
 * - pending: 等待处理
 * - processing: 处理中
 * - completed: 完成
 * - failed: 失败（可重试）
 * - error: 错误（不可重试）
 */

// 队列处理器状态
let isProcessing = false
let processorInterval = null
let retryTimer = null
const MAX_RETRY_COUNT = 3  // 单个任务最大重试次数
const RETRY_INTERVAL = 60 * 1000  // 重试间隔 1 分钟
const PROCESS_INTERVAL = 5 * 1000  // 正常处理间隔 5 秒

/**
 * 创建审核任务
 * @param {string} imageId - 图片ID
 * @param {string} imageUuid - 图片UUID
 * @param {string} filename - 文件名
 * @returns {Promise<object>} - 创建的任务
 */
export async function createModerationTask(imageId, imageUuid, filename) {
  const task = {
    _id: uuidv4(),
    imageId: imageId,
    imageUuid: imageUuid,
    filename: filename,
    status: 'pending',
    retryCount: 0,
    result: null,
    error: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }

  await db.moderationTasks.insert(task)
  console.log(`[ModerationQueue] 创建审核任务: ${task._id} (图片: ${imageUuid})`)

  // 确保处理器正在运行
  startProcessor()

  return task
}

/**
 * 获取下一个待处理的任务
 */
async function getNextPendingTask() {
  // 先移除重试耗尽的候选，再选取下一项，避免整页终态任务导致停转。
  await db.moderationTasks.update(
    { status: 'failed', retryCount: { $gte: MAX_RETRY_COUNT } },
    { $set: { status: 'error', error: '超过最大重试次数', updatedAt: new Date().toISOString() } },
    { multi: true }
  )
  const tasks = await db.moderationTasks.findPage(
    { status: { $in: ['pending', 'failed'] } }, { sort: { createdAt: 1 }, limit: 1 }
  )
  return tasks[0] || null
}

/**
 * 处理单个任务
 */
async function processTask(task) {
  console.log(`[ModerationQueue] 开始处理任务: ${task._id} (图片: ${task.imageUuid})`)

  // 更新任务状态为处理中
  await db.moderationTasks.update(
    { _id: task._id },
    {
      $set: {
        status: 'processing',
        updatedAt: new Date().toISOString()
      }
    }
  )

  try {
    // 获取内容安全配置（uploadPolicy 单一事实源）
    const { getUploadPolicy } = await import('./uploadPolicy.js')
    const policy = await getUploadPolicy()
    const contentSafetyConfig = policy.contentSafety

    if (!contentSafetyConfig?.enabled) {
      // 不自动公开已进入队列的图片，交给管理员重审。
      await db.images.update({ _id: task.imageId, moderationStatus: 'pending' },
        { $set: { moderationStatus: 'failed', moderationChecked: false, updatedAt: new Date().toISOString() } })
      await db.moderationTasks.update(
        { _id: task._id },
        {
          $set: {
            status: 'error',
            result: { skipped: true, reason: '内容安全检测未启用' },
            updatedAt: new Date().toISOString()
          }
        }
      )
      console.log(`[ModerationQueue] 任务跳过（未启用）: ${task._id}`)
      return { success: true, retry: false }
    }

    // 执行审核
    const result = await moderateImage(task.imageId, task.filename, contentSafetyConfig)

    if (result.success) {
      // 审核成功
      await db.moderationTasks.update(
        { _id: task._id },
        {
          $set: {
            status: 'completed',
            result: result,
            updatedAt: new Date().toISOString()
          }
        }
      )

      // 更新图片审核状态
      await db.images.update(
        { _id: task.imageId },
        {
          $set: {
            moderationStatus: 'completed',
            moderationResult: result,
            moderationChecked: true,  // 标记为已检测
            isNsfw: result.isNsfw || false,
            updatedAt: new Date().toISOString()
          }
        }
      )

      // 如果检测到违规，只记录日志（不再自动软删除）
      if (result.isNsfw) {
        console.warn(`[ModerationQueue] 检测到违规内容: 图片 ${task.imageUuid} (score: ${result.score})`)

        // 如果开启了自动拉黑 IP，将上传者 IP 加入黑名单
        if (contentSafetyConfig.autoBlacklistIp) {
          // 获取图片的上传者 IP
          const image = await db.images.findOne({ _id: task.imageId })
          if (image?.ip && image.ip !== 'unknown') {
            try {
              await addToBlacklist(image.ip, `自动拉黑：上传违规图片 ${task.imageUuid}`)
              console.warn(`[ModerationQueue] 已将 IP ${image.ip} 加入黑名单`)
            } catch (err) {
              console.error(`[ModerationQueue] 添加 IP 到黑名单失败:`, err)
            }
          }
        }
      }

      // 获取站点 URL 配置，用于生成完整图片链接
      const appSettingsDoc = await db.settings.findOne({ key: 'appSettings' })
      let siteUrl = appSettingsDoc?.value?.siteUrl || ''

      // 移除末尾斜杠，确保 URL 拼接正确
      siteUrl = siteUrl.replace(/\/+$/, '')
      const imageExtension = task.filename.split('.').pop()
      const fullImageUrl = siteUrl ? `${siteUrl}/i/${task.imageUuid}.${imageExtension}` : ''

      // 发送鉴黄检测结果通知（异步，不阻塞处理）
      sendNsfwNotification(
        {
          id: task.imageId,
          filename: task.filename,
          url: fullImageUrl
        },
        {
          isNsfw: result.isNsfw,
          score: result.score,
          provider: result.provider
        }
      ).catch(err => {
        console.error('[ModerationQueue] 发送鉴黄通知失败:', err)
      })

      console.log(`[ModerationQueue] 任务完成: ${task._id} (isNsfw: ${result.isNsfw}, score: ${result.score})`)
      return { success: true, retry: false }
    } else {
      // 审核失败，需要重试
      const newRetryCount = (task.retryCount || 0) + 1
      await db.moderationTasks.update(
        { _id: task._id },
        {
          $set: {
            status: 'failed',
            retryCount: newRetryCount,
            error: result.error,
            updatedAt: new Date().toISOString()
          }
        }
      )

      // 更新图片审核状态
      await db.images.update(
        { _id: task.imageId },
        {
          $set: {
            moderationStatus: 'failed',
            moderationError: result.error,
            updatedAt: new Date().toISOString()
          }
        }
      )

      console.log(`[ModerationQueue] 任务失败: ${task._id} (error: ${result.error}, retry: ${newRetryCount}/${MAX_RETRY_COUNT})`)

      // 如果是服务不可用，返回需要重试
      return { success: false, retry: true, error: result.error }
    }
  } catch (error) {
    // 处理异常
    await db.images.update({ _id: task.imageId, moderationStatus: 'pending' },
      { $set: { moderationStatus: 'failed', updatedAt: new Date().toISOString() } })
    const newRetryCount = (task.retryCount || 0) + 1
    await db.moderationTasks.update(
      { _id: task._id },
      {
        $set: {
          status: 'failed',
          retryCount: newRetryCount,
          error: error.message,
          updatedAt: new Date().toISOString()
        }
      }
    )

    console.error(`[ModerationQueue] 任务异常: ${task._id}`, error)
    return { success: false, retry: true, error: error.message }
  }
}

/**
 * 队列处理循环
 */
async function processQueue() {
  if (isProcessing) {
    return
  }

  isProcessing = true

  try {
    const task = await getNextPendingTask()

    if (!task) {
      // 队列空闲：停止 5s 轮询（新任务由 createModerationTask 重启处理器，
      // 每小时的失败重试定时器也会按需重启），避免空转查库
      isProcessing = false
      if (processorInterval) {
        clearInterval(processorInterval)
        processorInterval = null
      }
      return
    }

    const result = await processTask(task)

    if (!result.success && result.retry) {
      // 需要重试，等待重试间隔后再处理
      console.log(`[ModerationQueue] 服务不可用，${RETRY_INTERVAL / 1000}秒后重试...`)

      // 暂停处理，等待重试间隔
      if (processorInterval) {
        clearInterval(processorInterval)
        processorInterval = null  // 必须设置为 null，否则 startProcessor() 会直接返回
      }

      // 先将 isProcessing 设为 false，以便重试时能正常处理
      isProcessing = false

      if (retryTimer) clearTimeout(retryTimer)
      retryTimer = setTimeout(() => {
        retryTimer = null
        console.log(`[ModerationQueue] 开始重试...`)
        startProcessor()
      }, RETRY_INTERVAL)
      retryTimer.unref?.()

      return
    }

    // 成功或不需要重试，重置重试计数
  } catch (error) {
    console.error('[ModerationQueue] 队列处理错误:', error)
  }

  isProcessing = false
}

/**
 * 启动处理器
 */
export function startProcessor() {
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
  if (processorInterval) {
    return
  }

  console.log('[ModerationQueue] 启动审核任务处理器')

  // 崩溃恢复：上次进程中断遗留的 processing 任务重置为 pending，
  // 否则对应媒体将永久停在 pending（对外不可见）且任务永不清理
  db.moderationTasks.update(
    { status: 'processing' },
    { $set: { status: 'pending', updatedAt: new Date().toISOString() } },
    { multi: true }
  ).then(n => {
    if (n.numAffected > 0) console.log(`[ModerationQueue] 已恢复 ${n.numAffected} 个中断的 processing 任务`)
  }).catch(() => {})

  // 立即执行一次
  processQueue()

  // 定时执行
  processorInterval = setInterval(() => {
    processQueue()
  }, PROCESS_INTERVAL)
}

/**
 * 停止处理器
 */
export function stopProcessor() {
  if (processorInterval) {
    clearInterval(processorInterval)
    processorInterval = null
    console.log('[ModerationQueue] 停止审核任务处理器')
  }
}

/**
 * 获取队列状态
 */
export async function getQueueStatus() {
  const [pending, processing, completed, failed, error] = await Promise.all([
    db.moderationTasks.count({ status: 'pending' }),
    db.moderationTasks.count({ status: 'processing' }),
    db.moderationTasks.count({ status: 'completed' }),
    db.moderationTasks.count({ status: 'failed' }),
    db.moderationTasks.count({ status: 'error' })
  ])

  return {
    pending,
    processing,
    completed,
    failed,
    error,
    total: pending + processing + completed + failed + error,
    isProcessing
  }
}

/**
 * 重试失败的任务
 */
export async function retryFailedTasks() {
  // 仅重置 failed（可重试）；error 为不可重试终态（如超最大次数），
  // 历史上被一并复活导致无限重试
  const result = await db.moderationTasks.update(
    { status: 'failed', retryCount: { $lt: MAX_RETRY_COUNT } },
    {
      $set: {
        status: 'pending',
        error: null,
        updatedAt: new Date().toISOString()
      }
    },
    { multi: true }
  )

  console.log(`[ModerationQueue] 重置 ${result.numAffected} 个失败任务`)

  // 确保处理器正在运行
  startProcessor()

  return { success: true, count: result.numAffected }
}

export default {
  createModerationTask,
  startProcessor,
  stopProcessor,
  getQueueStatus,
  retryFailedTasks
}