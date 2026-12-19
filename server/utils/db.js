import Datastore from '@seald-io/nedb'
import { join } from 'path'
import { existsSync, mkdirSync, copyFileSync } from 'fs'

// 数据目录（按优先级）：
// 1. ONEIMG_DATA_DIR/db（显式覆盖数据根目录，与上传目录 ONEIMG_DATA_DIR/uploads 对称）
// 2. 生产环境默认 /app/db（Docker 容器约定路径）
// 3. 开发环境默认项目根目录下 db/
// 注意：ONEIMG_DATA_DIR 指向"数据根目录"，库文件位于其下 db/ 子目录——
// 与 media.js 的 uploads 目录语义保持一致（历史上曾把该值直接当库目录，
// 导致设置后库文件散落到数据根目录，v1.3.3 修正）。
const dataDir = process.env.ONEIMG_DATA_DIR
  ? join(process.env.ONEIMG_DATA_DIR, 'db')
  : (process.env.NODE_ENV === 'production'
    ? '/app/db'
    : join(process.cwd(), 'db'))

// 确保 db 目录存在
if (!existsSync(dataDir)) {
  mkdirSync(dataDir, { recursive: true })
}

console.log('[Database] 数据目录:', dataDir)

// 创建数据库实例
const users = new Datastore({
  filename: join(dataDir, 'users.db'),
  autoload: true
})

// v2.2：媒体库文件由 images.db 更名为 media.db（业务模型早已统一为 media）。
// 启动时若旧文件存在且新文件不存在，做一次性复制迁移（旧文件保留为快照，
// 回滚到 v2.1.x 可用但会丢失 v2.2 期间的增量——回滚前请备份）。
const mediaDbFile = join(dataDir, 'media.db')
const legacyImagesDbFile = join(dataDir, 'images.db')
if (!existsSync(mediaDbFile) && existsSync(legacyImagesDbFile)) {
  copyFileSync(legacyImagesDbFile, mediaDbFile)
  console.log('[Database] 已将 images.db 复制迁移为 media.db（旧文件保留为回滚快照）')
}

const images = new Datastore({
  filename: mediaDbFile,
  autoload: true
})

const apikeys = new Datastore({
  filename: join(dataDir, 'apikeys.db'),
  autoload: true
})

const settings = new Datastore({
  filename: join(dataDir, 'settings.db'),
  autoload: true
})

// 内容审核任务表
const moderationTasks = new Datastore({
  filename: join(dataDir, 'moderation_tasks.db'),
  autoload: true
})

// IP 黑名单表
const ipBlacklist = new Datastore({
  filename: join(dataDir, 'ip_blacklist.db'),
  autoload: true
})

// 累计写操作达到阈值后自动触发 NeDB 原子压缩，避免长期不重启时 .db 追加日志无限膨胀
const COMPACT_AFTER_WRITES = 200

// Promise 化数据库操作
const promisify = (rawDb, name) => {
  let writesSinceCompact = 0
  let compacting = false

  const compact = async () => {
    if (compacting) return
    compacting = true
    writesSinceCompact = 0
    try {
      await rawDb.compactDatafileAsync()
    } catch (err) {
      console.error(`[Database] 压缩 ${name}.db 失败:`, err?.message || err)
    } finally {
      compacting = false
    }
  }

  const trackWrite = (fn) => async (...args) => {
    const res = await fn(...args)
    writesSinceCompact++
    if (writesSinceCompact >= COMPACT_AFTER_WRITES && !compacting) {
      compact()
    }
    return res
  }

  return {
    findOne: (query) => rawDb.findOneAsync(query),
    find: (query) => rawDb.findAsync(query),
    // 分页查询（排序/跳过/限量下推到存储层，避免全表读入内存再切片）
    findPage: (query, { sort, skip = 0, limit = 0 } = {}) =>
      new Promise((resolve, reject) => {
        let cursor = rawDb.find(query)
        if (sort) cursor = cursor.sort(sort)
        if (skip > 0) cursor = cursor.skip(skip)
        if (limit > 0) cursor = cursor.limit(limit)
        cursor.exec((err, docs) => (err ? reject(err) : resolve(docs)))
      }),
    insert: trackWrite((doc) => rawDb.insertAsync(doc)),
    update: trackWrite((query, update, options = {}) => rawDb.updateAsync(query, update, options)),
    remove: trackWrite((query, options = {}) => rawDb.removeAsync(query, options)),
    count: (query) => rawDb.countAsync(query),
    ensureIndex: (options) => rawDb.ensureIndexAsync(options),
    compact
  }
}

// 单进程缓存只在媒体库未发生写入时有效。
let generation = 0
export function mediaGeneration() { return generation }
const mediaDb = promisify(images, 'media')
for (const op of ['insert', 'update', 'remove']) {
  const write = mediaDb[op]
  mediaDb[op] = async (...args) => {
    try { return await write(...args) } finally { generation++ }
  }
}

export const db = {
  users: promisify(users, 'users'),
  images: mediaDb,
  apikeys: promisify(apikeys, 'apikeys'),
  settings: promisify(settings, 'settings'),
  moderationTasks: promisify(moderationTasks, 'moderation_tasks'),
  ipBlacklist: promisify(ipBlacklist, 'ip_blacklist')
}

export async function compactAllDatabases() {
  for (const store of Object.values(db)) {
    await store.compact()
  }
}

let dbReadyPromise = null
export function setDatabaseReady(promise) { dbReadyPromise = promise }
export function waitForDatabase() { return dbReadyPromise || Promise.resolve() }

export default db
