// e2e 共享工具：登录/HTTP 封装（需环境变量 BASE_URL、E2E_ADMIN_PASSWORD）
export const BASE = process.env.BASE_URL || 'http://127.0.0.1:8889'
export const ADMIN_PW = process.env.E2E_ADMIN_PASSWORD

export async function api(path, { method = 'GET', token, body, form, headers = {}, raw = false } = {}) {
  const opts = { method, headers: { ...headers } }
  if (token) opts.headers.Authorization = `Bearer ${token}`
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json'
    opts.body = JSON.stringify(body)
  }
  if (form) opts.body = form
  const res = await fetch(BASE + path, opts)
  if (raw) return res
  let json = null
  try { json = await res.json() } catch {}
  return { status: res.status, json, res }
}

// 每个套件有独立进程、实例和数据目录。凭据只在内存中缓存。
const sessions = new Map()
export async function login(username = 'oneimg-admin', password = ADMIN_PW) {
  if (sessions.has(username)) return sessions.get(username)
  const { json } = await api('/api/auth/login', { method: 'POST', body: { username, password } })
  if (!json?.data?.token) throw Error('临时账号登录失败')
  let token = json.data.token
  if (json.data.user?.requirePasswordChange) {
    const nextPassword = `${password}-Rotated1!`
    const pw = await api('/api/admin/password', { method: 'PUT', token, body: { oldPassword: password, newPassword: nextPassword } })
    if (pw.json?.data?.token) token = pw.json.data.token
  }
  sessions.set(username, token)
  return token
}

import { MIME_BY_EXT } from '../../shared/mediaFormats.js'

export async function uploadFile(token, filePath, { field = 'file', mime, filename } = {}) {
  const fd = new FormData()
  const fs = await import('node:fs/promises')
  const buf = await fs.readFile(filePath)
  const name = filename || filePath.split('/').pop()
  const type = mime || MIME_BY_EXT[name.split('.').pop()?.toLowerCase()] || 'application/octet-stream'
  fd.append(field, new Blob([buf], { type }), name)
  return api('/api/upload/private', { method: 'POST', token, form: fd })
}

// 生成真 PNG（sharp）
export async function makePng(path, w = 8, h = 8) {
  const sharp = (await import('sharp')).default
  await sharp({ create: { width: w, height: h, channels: 3, background: { r: 200, g: 100, b: 50 } } }).png().toFile(path)
}
