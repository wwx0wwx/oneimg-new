// 离线只读检查。按 NeDB 追加记录重建每个 ID 的最后状态，不加载或压缩原库。
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { resolve, join, basename } from 'node:path'

const root = resolve(process.argv[2] || process.env.ONEIMG_DATA_DIR || '/app')
function records(name) {
  const docs = new Map()
  for (const line of readFileSync(join(root, 'db', name + '.db'), 'utf8').split('\n')) {
    if (!line.trim()) continue
    const doc = JSON.parse(line)
    if (!doc._id) continue
    if (doc.$$deleted) docs.delete(doc._id)
    else docs.set(doc._id, doc)
  }
  return docs
}
const users = records('users')
const media = records('media')
const settings = records('settings')
const tasks = records('moderation_tasks')
const keys = records('apikeys')
records('ip_blacklist')
if (![...users.values()].some(u => u.role === 'admin') || ![...settings.values()].some(s => s.key === 'appSettings')) {
  throw Error('核心数据不完整')
}
const files = new Set(readdirSync(join(root, 'uploads')))
const active = [...tasks.values()].filter(t => ['pending','processing','failed'].includes(t.status))
const queued = new Set(active.map(t => t.imageId))
const orphanTasks = active.filter(t => !media.has(t.imageId)).length
let missing = 0, detached = 0, noTask = 0
for (const m of media.values()) {
  if (!m.filename || basename(m.filename) !== m.filename || !files.delete(m.filename) ||
      statSync(join(root, 'uploads', m.filename)).size !== m.size) missing++
  if (m.ownerId && !users.has(m.ownerId)) detached++
  if (m.moderationStatus === 'pending' && !queued.has(m._id)) noTask++
}
for (const k of keys.values()) if (k.ownerUserId && !users.has(k.ownerUserId)) detached++
console.log({ users: users.size, media: media.size, keys: keys.size, orphanTasks, missing, detached, noTask, extraFiles: files.size })
if (missing || (process.argv.includes('--strict') && (detached || noTask))) process.exitCode = 1
