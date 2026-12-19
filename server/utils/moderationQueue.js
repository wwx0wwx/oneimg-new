import db from './db.js'
import { moderateImage } from './moderation.js'
import { v4 as uuidv4 } from 'uuid'
import { addToBlacklist } from './ipBlacklist.js'
import { sendNsfwNotification } from '../notification/index.js'

/**
 * 内容审核任务队列处理器
 *
 * 并发与人工优先保证：
 * - 每次认领任务写入唯一的 claimToken，并记录认领时刻图像的 moderationVersion；
 * - 任何异步写回（禁用/成功/失败/异常）均先按 {_id, status:'processing', claimToken}
 *   条件更新任务，再按 {_id, moderationStatus: pending|failed, moderationVersion} 条件更新图像；
 * - 若管理员已人工放行/取消违规/重开任务，过期响应会被静默丢弃，不会覆盖状态、拉黑 IP 或发通知。
 */

let isProcessing = false
let processorInterval = null
let retryTimer = null
let recoveryPromise = null
const MAX_RETRY_COUNT = 3
const RETRY_INTERVAL = 60 * 1000
const PROCESS_INTERVAL = 5 * 1000

function versionMatch(version) {
  return version > 0 ? { moderationVersion: version } : { $or: [{ moderationVersion: 0 }, { moderationVersion: { $exists: false } }] }
}

export async function createModerationTask(imageId, imageUuid, filename, version = 0) {
  const task = {
    _id: uuidv4(),
    imageId,
    imageUuid,
    filename,
    version,
    status: 'pending',
    claimToken: null,
    retryCount: 0,
    result: null,
    error: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }

  await db.moderationTasks.insert(task)
  console.log(`[ModerationQueue] 创建审核任务: ${task._id} (图片: ${imageUuid})`)
  startProcessor()
  return task
}

async function getNextPendingTask() {
  // 先移除重试耗尽的候选，再选取下一项，避免整页终态任务导致停转。
  await db.moderationTasks.update(
    { status: 'failed', retryCount: { $gte: MAX_RETRY_COUNT } },
    { $set: { status: 'error', claimToken: null, error: '超过最大重试次数', updatedAt: new Date().toISOString() } },
    { multi: true }
  )
  const tasks = await db.moderationTasks.findPage(
    { status: { $in: ['pending', 'failed'] } }, { sort: { createdAt: 1 }, limit: 1 }
  )
  return tasks[0] || null
}

async function finalizeTaskIfOwned(taskId, claimToken, setFields) {
  const res = await db.moderationTasks.update(
    { _id: taskId, status: 'processing', claimToken },
    { $set: { ...setFields, claimToken: null, updatedAt: new Date().toISOString() } }
  )
  return (res?.numAffected || 0) > 0
}

async function processTask(task) {
  const claimToken = uuidv4()
  const now = new Date().toISOString()

  // 条件认领：若已被人工放行/其他逻辑关闭，则立即放弃
  const claim = await db.moderationTasks.update(
    { _id: task._id, status: { $in: ['pending', 'failed'] } },
    { $set: { status: 'processing', claimToken, updatedAt: now } }
  )
  if (!claim?.numAffected) {
    return { success: true, retry: false }
  }

  const image = await db.images.findOne({ _id: task.imageId })
  if (!image || image.isDeleted || !['pending', 'failed'].includes(image.moderationStatus)) {
    await finalizeTaskIfOwned(task._id, claimToken, {
      status: 'error',
      error: '媒体状态已变更，任务终止'
    })
    if (image && image.isDeleted && image.moderationStatus === 'pending') {
      const ver = Number(image.moderationVersion || 0)
      await db.images.update(
        { _id: image._id, isDeleted: true, moderationStatus: 'pending', ...versionMatch(ver) },
        { $set: { moderationStatus: 'failed', moderationChecked: false, updatedAt: new Date().toISOString() } }
      ).catch(() => {})
    }
    return { success: true, retry: false }
  }
  const expectedVersion = Number(image.moderationVersion || 0)
  if (task.version !== undefined && Number(task.version) !== expectedVersion) {
    await finalizeTaskIfOwned(task._id, claimToken, {
      status: 'error',
      error: '审核版本已过期，任务终止'
    })
    return { success: true, retry: false }
  }

  console.log(`[ModerationQueue] 开始处理任务: ${task._id} (图片: ${task.imageUuid})`)

  try {
    const { getUploadPolicy } = await import('./uploadPolicy.js')
    const policy = await getUploadPolicy()
    const contentSafetyConfig = policy.contentSafety

    if (!contentSafetyConfig?.enabled) {
      const owned = await finalizeTaskIfOwned(task._id, claimToken, {
        status: 'error',
        result: { skipped: true, reason: '内容安全检测未启用' }
      })
      if (owned) {
        await db.images.update(
          { _id: task.imageId, moderationStatus: 'pending', ...versionMatch(expectedVersion) },
          { $set: { moderationStatus: 'failed', moderationChecked: false, updatedAt: new Date().toISOString() } }
        )
      }
      console.log(`[ModerationQueue] 任务跳过（未启用）: ${task._id}`)
      return { success: true, retry: false }
    }

    const result = await moderateImage(task.imageId, task.filename, contentSafetyConfig)

    if (result.success) {
      const owned = await finalizeTaskIfOwned(task._id, claimToken, {
        status: 'completed',
        result
      })
      if (!owned) {
        console.log(`[ModerationQueue] 任务 ${task._id} 已被人工决定覆盖，忽略迟到的成功结果`)
        return { success: true, retry: false }
      }

      const imgUpdate = await db.images.update(
        { _id: task.imageId, moderationStatus: { $in: ['pending', 'failed'] }, isDeleted: false, ...versionMatch(expectedVersion) },
        {
          $set: {
            moderationStatus: 'completed',
            moderationResult: result,
            moderationChecked: true,
            isNsfw: result.isNsfw || false,
            updatedAt: new Date().toISOString()
          }
        }
      )
      if (!imgUpdate?.numAffected) {
        console.log(`[ModerationQueue] 图片 ${task.imageUuid} 已被人工处理，跳过结果写入`)
        return { success: true, retry: false }
      }

      if (result.isNsfw) {
        console.warn(`[ModerationQueue] 检测到违规内容: 图片 ${task.imageUuid} (score: ${result.score})`)
        if (contentSafetyConfig.autoBlacklistIp) {
          const fresh = await db.images.findOne({ _id: task.imageId })
          if (fresh?.ip && fresh.ip !== 'unknown') {
            try {
              await addToBlacklist(fresh.ip, `自动拉黑：上传违规图片 ${task.imageUuid}`)
              console.warn(`[ModerationQueue] 已将 IP ${fresh.ip} 加入黑名单`)
            } catch (err) {
              console.error('[ModerationQueue] 添加 IP 到黑名单失败:', err)
            }
          }
        }
      }

      const appSettingsDoc = await db.settings.findOne({ key: 'appSettings' })
      let siteUrl = (appSettingsDoc?.value?.siteUrl || '').replace(/\/+$/, '')
      const imageExtension = task.filename.split('.').pop()
      const fullImageUrl = siteUrl ? `${siteUrl}/i/${task.imageUuid}.${imageExtension}` : ''

      sendNsfwNotification(
        { id: task.imageId, filename: task.filename, url: fullImageUrl },
        { isNsfw: result.isNsfw, score: result.score, provider: result.provider }
      ).catch(err => {
        console.error('[ModerationQueue] 发送鉴黄通知失败:', err)
      })

      console.log(`[ModerationQueue] 任务完成: ${task._id} (isNsfw: ${result.isNsfw}, score: ${result.score})`)
      return { success: true, retry: false }
    } else {
      const newRetryCount = (task.retryCount || 0) + 1
      const owned = await finalizeTaskIfOwned(task._id, claimToken, {
        status: 'failed',
        retryCount: newRetryCount,
        error: result.error
      })
      if (!owned) {
        console.log(`[ModerationQueue] 任务 ${task._id} 已被人工决定覆盖，忽略迟到的失败结果`)
        return { success: true, retry: false }
      }

      await db.images.update(
        { _id: task.imageId, moderationStatus: { $in: ['pending', 'failed'] }, isDeleted: false, ...versionMatch(expectedVersion) },
        {
          $set: {
            moderationStatus: 'failed',
            moderationError: result.error,
            updatedAt: new Date().toISOString()
          }
        }
      )

      console.log(`[ModerationQueue] 任务失败: ${task._id} (error: ${result.error}, retry: ${newRetryCount}/${MAX_RETRY_COUNT})`)
      return { success: false, retry: true, error: result.error }
    }
  } catch (error) {
    const newRetryCount = (task.retryCount || 0) + 1
    const owned = await finalizeTaskIfOwned(task._id, claimToken, {
      status: 'failed',
      retryCount: newRetryCount,
      error: error.message
    })
    if (owned) {
      await db.images.update(
        { _id: task.imageId, moderationStatus: 'pending', isDeleted: false, ...versionMatch(expectedVersion) },
        { $set: { moderationStatus: 'failed', updatedAt: new Date().toISOString() } }
      )
      console.error(`[ModerationQueue] 任务异常: ${task._id}`, error)
      return { success: false, retry: true, error: error.message }
    }
    return { success: true, retry: false }
  }
}

async function processQueue() {
  if (isProcessing) return
  isProcessing = true

  try {
    if (recoveryPromise) {
      await recoveryPromise
      recoveryPromise = null
    }
    const task = await getNextPendingTask()

    if (!task) {
      isProcessing = false
      if (processorInterval) {
        clearInterval(processorInterval)
        processorInterval = null
      }
      return
    }

    const result = await processTask(task)

    if (!result.success && result.retry) {
      console.log(`[ModerationQueue] 服务不可用，${RETRY_INTERVAL / 1000}秒后重试...`)
      if (processorInterval) {
        clearInterval(processorInterval)
        processorInterval = null
      }
      isProcessing = false
      if (retryTimer) clearTimeout(retryTimer)
      retryTimer = setTimeout(() => {
        retryTimer = null
        console.log('[ModerationQueue] 开始重试...')
        startProcessor()
      }, RETRY_INTERVAL)
      retryTimer.unref?.()
      return
    }
  } catch (error) {
    console.error('[ModerationQueue] 队列处理错误:', error)
  }

  isProcessing = false
}

export function startProcessor() {
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
  if (processorInterval) return

  console.log('[ModerationQueue] 启动审核任务处理器')

  // 确保崩溃恢复在首次选取任务前 await 完成，避免空队列提前停转
  recoveryPromise = db.moderationTasks.update(
    { status: 'processing' },
    { $set: { status: 'pending', claimToken: null, updatedAt: new Date().toISOString() } },
    { multi: true }
  ).then(n => {
    if (n?.numAffected > 0) console.log(`[ModerationQueue] 已恢复 ${n.numAffected} 个中断的 processing 任务`)
  }).catch(() => {})

  processQueue()
  processorInterval = setInterval(() => { processQueue() }, PROCESS_INTERVAL)
  processorInterval.unref?.()
}

export function stopProcessor() {
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
  if (processorInterval) {
    clearInterval(processorInterval)
    processorInterval = null
    console.log('[ModerationQueue] 停止审核任务处理器')
  }
}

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

export async function retryFailedTasks() {
  const result = await db.moderationTasks.update(
    { status: 'failed', retryCount: { $lt: MAX_RETRY_COUNT } },
    { $set: { status: 'pending', claimToken: null, error: null, updatedAt: new Date().toISOString() } },
    { multi: true }
  )

  console.log(`[ModerationQueue] 重置 ${result.numAffected} 个失败任务`)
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
