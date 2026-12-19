import { test } from 'node:test'
import assert from 'node:assert/strict'
import { api, login, uploadFile, makePng } from './helpers.mjs'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
const token = await login()
const path = process.env.E2E_FIXTURES + '/a.png'
await makePng(path)
const call = (endpoint, method = 'GET', body) => api('/api/' + endpoint, { token, method, body })
const upload = async () => (await uploadFile(token, path)).json.data
const remove = id => call('images/' + id, 'DELETE')
const put = async body => {
  const payload = { ...body }
  if (!('revision' in payload)) {
    const cur = (await call('upload-policy')).json.data
    payload.revision = cur.revision
  }
  return call('upload-policy', 'PUT', payload)
}

test('回收站以确认快照为准，冲突不删除，允许先恢复再清空', async () => {
  const a = await upload(), b = await upload()
  await remove(a.id)
  const before = (await call('settings/cleanup')).json
  assert.equal(before.items.length, 1)
  await remove(b.id)
  const purge = revision => call('settings/hard-delete', 'POST', { revision })
  assert.equal((await purge(before.revision)).status, 409)
  assert.equal((await call('settings/cleanup')).json.items.length, 2)
  assert.equal((await call('settings/recover', 'POST', { action: 'restore', id: b.id })).status, 200)
  const after = (await call('settings/cleanup')).json
  assert.equal((await purge(after.revision)).json.data.deletedCount, 1)
  assert.equal((await api(b.url, { token })).status, 200)
  assert.equal((await api(a.url, { token })).status, 404)
  assert.equal((await call('images/nsfw-clear', 'POST', {})).status, 409)
})

test('策略版本、部分更新、空扩展名和旧版配置互操作', async () => {
  const old = (await call('upload-policy')).json.data
  const next = await put({ processing: { enableCompression: true, quality: 65 }, allowAnonymousUpload: true })
  assert.equal(next.status, 200)
  assert.equal((await put(old)).status, 409)
  assert.equal((await call('upload-policy', 'PUT', { allowAnonymousUpload: false })).status, 409)
  await call('config/public', 'PUT', { rateLimit: 12 })
  await call('media/config', 'PUT', { userMaxFileSize: 33 * 1048576 })
  await put({ limits: { loginPerMin: 7 } })
  const current = (await call('upload-policy')).json.data
  assert.equal(current.sizeLimits.user, 33 * 1048576)
  assert.equal(current.allowAnonymousUpload, true)
  assert.equal(current.limits.anonymousPerMin, 12)
  assert.equal(current.processing.enableCompression, true)
  assert.equal(current.processing.quality, 65)
  assert.equal((await put({ allowedExtensions: [] })).status, 400)
  await put({ processing: { enableCompression: false } })
})

test('新建密钥可用，列表掩码，轮换可用，默认私有，明确公开才可直链', async () => {
  await put({ defaultUserVisibility: 'public' })
  const ownerUserId = (await call('users')).json.data[0].id
  const key = (await call('apikeys', 'POST', { ownerUserId, name: 'sample' })).json.data
  const send = async (value, visibility) => {
    const form = new FormData()
    form.append('file', new Blob([readFileSync(path)], { type: 'image/png' }), 'test.png')
    if (visibility) form.append('visibility', visibility)
    return api('/api/upload/private', { form, method: 'POST', headers: { 'X-API-Key': value } })
  }
  const first = await send(key.key)
  assert.equal(first.status, 200)
  assert.equal(first.json.data.visibility, 'private')
  assert.equal((await api(first.json.data.url)).status, 403)
  assert.equal((await call('media/' + first.json.data.uuid)).status, 200)
  assert.ok((await call('apikeys')).json.data.every(item => item.key.includes('****')))
  const rotated = (await call('apikeys/' + key.id, 'PUT', { regenerate: true })).json.data
  assert.ok(rotated.key.startsWith('sk-'))
  const pub = await send(rotated.key, 'public')
  assert.equal(pub.status, 200)
  const url = pub.json.data.url
  const range = await api(url, { headers: { Range: 'bytes=0-19' }, raw: true })
  assert.equal(range.status, 206)
  assert.equal((await range.arrayBuffer()).byteLength, 20)
  assert.equal(range.headers.get('cache-control'), 'private, max-age=0, must-revalidate')
  const privRes = await api(first.json.data.url, { token, raw: true })
  assert.ok(privRes.headers.get('cache-control').includes('no-store'))
  await remove(pub.json.data.id)
  assert.equal((await api(url)).status, 404)
})

test('分页首屏缓存随上传与删除立即失效，站点前缀一致', async () => {
  await call('settings', 'PUT', { siteUrl: 'https://media.example.org' })
  for (let i = 0; i < 21; i++) await upload()
  const list = async page => (await call('images?page=' + page)).json.data
  const { media, pagination } = await list(1)
  assert.equal(media.length, 20)
  assert.ok(media[0].viewUrl.startsWith('https://media.example.org/'))
  const next = (await list(2)).media[0]
  await remove(media[0].id)
  const fresh = await list(1)
  assert.equal(fresh.pagination.total, pagination.total - 1)
  assert.equal(fresh.media.at(-1).id, next.id)
})

test('通知 URL 与请求头受保护，掩码回存不会覆盖原值', async () => {
  const marker = randomUUID()
  const webhook = { url: 'https://example.org/' + marker, headers: { Authorization: marker } }
  const save = obj => call('notification', 'PUT', { enabled: false, webhook: obj })
  const first = await save(webhook)
  assert.equal(first.status, 200)
  assert.ok(!JSON.stringify(first.json).includes(marker))
  const saved = (await call('notification')).json.data.webhook
  assert.equal(saved.url, '****')
  assert.equal(saved.headers.Authorization, '****')
  assert.equal((await save(saved)).status, 200)
  assert.ok(!readFileSync(process.env.ONEIMG_DATA_DIR + '/db/settings.db', 'utf8').includes(marker))
})

test('角色上限在读取文件时生效，超限后仍可正常上传', async () => {
  await put({ sizeLimits: { admin: 1024 * 1024 } })
  for (const n of [1, 100000]) {
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(1024 * 1024 + n)], { type: 'image/png' }), 'big.png')
    const result = await api('/api/upload/private', { method: 'POST', token, form })
    assert.equal(result.status, 413)
  }
  const bytes = readFileSync(path).toString('base64')
  assert.equal((await call('upload/private', 'POST', { base64: 'data:image/png;base64,' + bytes })).status, 200)
  assert.ok((await upload()).id)
})
