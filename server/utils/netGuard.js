import dns from 'dns/promises'
import net from 'net'
import https from 'https'
import http from 'http'

/**
 * 出站网络防护（共享工具）：
 * - isPrivateIp：统一的私网/保留地址判定（IPv4 + IPv6 规范化 16 位段掩码校验）
 * - resolveOutboundAddr：解析并校验目标地址，返回可安全连接的 IP（用于固定 IP 连接，防 DNS rebinding）
 * - assertSafeOutboundUrl：出站请求前的地址校验（URL 导入 / Webhook / 审核服务共用）
 */

function normalizeIpForCheck(ip = '') {
  return String(ip || '').trim().replace(/^\[|\]$/g, '')
}

function isPrivateIpv4(ip) {
  const [a, b] = ip.split('.').map(Number)
  return a === 0                                   // 0.0.0.0/8 "this network"
    || a === 10                                    // 10.0.0.0/8
    || a === 127                                   // 127.0.0.0/8 loopback
    || (a === 100 && b >= 64 && b <= 127)          // 100.64.0.0/10 CGNAT
    || (a === 169 && b === 254)                    // 169.254.0.0/16 link-local（含云元数据）
    || (a === 172 && b >= 16 && b <= 31)           // 172.16.0.0/12
    || (a === 192 && b === 168)                    // 192.168.0.0/16
    || (a >= 224 && a <= 239)                      // 224.0.0.0/4 组播
    || (a >= 240 && a <= 255)                      // 240.0.0.0/4 保留（含 255.255.255.255）
    || (a === 192 && b === 0)                      // 192.0.0.0/24 IETF 协议分配（含 192.0.2.0/24 TEST-NET）
    || (a === 198 && (b === 18 || b === 19))       // 198.18.0.0/15 基准测试
}

function parseIpv6Hextets(addr) {
  // 剥离 zone id（如 fe80::1%eth0）
  const clean = addr.split('%')[0]
  if (!clean) return null

  const dblParts = clean.split('::')
  if (dblParts.length > 2) return null

  const parseSide = (side) => {
    if (!side) return []
    const tokens = side.split(':')
    const result = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]
      if (tok.includes('.')) {
        if (i !== tokens.length - 1 || !net.isIPv4(tok)) return null
        const octets = tok.split('.').map(Number)
        result.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null
        result.push(parseInt(tok, 16))
      }
    }
    return result
  }

  if (dblParts.length === 2) {
    const left = parseSide(dblParts[0])
    const right = parseSide(dblParts[1])
    if (!left || !right) return null
    const zeros = 8 - left.length - right.length
    if (zeros < 1) return null
    return [...left, ...Array(zeros).fill(0), ...right]
  }

  const all = parseSide(clean)
  if (!all || all.length !== 8) return null
  return all
}

function hextetsToIpv4(hi, lo) {
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`
}

export function isPrivateIp(ip = '') {
  const raw = normalizeIpForCheck(ip).toLowerCase()
  if (!raw) return true

  // 含 zone id 的地址视为本地链路/非公网
  if (raw.includes('%')) return true

  if (net.isIPv4(raw)) {
    return isPrivateIpv4(raw)
  }

  const h = parseIpv6Hextets(raw)
  if (!h) return true

  const allZeroPrefix5 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0

  // ::/128 未指定 与 ::1/128 回环（覆盖 0:0:0:0:0:0:0:0 / 0:0:0:0:0:0:0:1 / ::0 等展开形式）
  if (allZeroPrefix5 && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true

  // ::/96 IPv4-compatible（已废弃，可编码任意 IPv4）
  if (allZeroPrefix5 && h[5] === 0) return true

  // ::ffff:0:0/96 IPv4-mapped IPv6（覆盖点分、十六进制、完整展开形式）
  if (allZeroPrefix5 && h[5] === 0xffff) {
    return isPrivateIpv4(hextetsToIpv4(h[6], h[7]))
  }

  // ::ffff:0:0:0/96 IPv4-translated
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) return true

  // 64:ff9b::/96 与 64:ff9b:1::/48 NAT64
  if (h[0] === 0x0064 && h[1] === 0xff9b && (h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0)) return true
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true

  // 100::/64 discard-only
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true

  // 2001::/32 Teredo（可编码任意 IPv4）与 2001:db8::/32 文档地址
  if (h[0] === 0x2001 && h[1] === 0x0000) return true
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true

  // 2002::/16 6to4（可编码任意 IPv4）
  if (h[0] === 0x2002) return true

  // fc00::/7 ULA
  if ((h[0] & 0xfe00) === 0xfc00) return true

  // fe80::/10 link-local（完整覆盖 fe80:: 至 febf::）
  if ((h[0] & 0xffc0) === 0xfe80) return true

  // fec0::/10 site-local（已废弃）
  if ((h[0] & 0xffc0) === 0xfec0) return true

  // ff00::/8 multicast
  if ((h[0] & 0xff00) === 0xff00) return true

  return false
}

/**
 * 解析并校验出站地址。
 * @returns {Promise<{ip: string, family: number}>} 可安全连接的 IP
 * @throws createError(400) 当地址为私网/保留地址，或无法解析时
 */
export async function resolveOutboundAddr(hostnameRaw, { allowPrivate = false } = {}) {
  const hostname = normalizeIpForCheck(hostnameRaw).toLowerCase()

  if (net.isIP(hostname)) {
    if (!allowPrivate && isPrivateIp(hostname)) {
      throw createError({ statusCode: 400, message: '不允许访问本地或内网地址' })
    }
    return { ip: hostname, family: net.isIP(hostname) }
  }

  if (/^(localhost|.*\.local(?:host)?|.*\.internal)\.?$/i.test(hostname)) {
    throw createError({ statusCode: 400, message: '不允许访问本地或内网地址' })
  }

  let records
  try {
    records = await dns.lookup(hostname, { all: true })
  } catch {
    throw createError({ statusCode: 400, message: '无法解析的主机名' })
  }

  // 若域名同时返回私网与公网记录，保守拒绝避免双记录滥用
  if (!allowPrivate && records.some(r => isPrivateIp(r.address))) {
    throw createError({ statusCode: 400, message: '不允许访问本地或内网地址' })
  }
  const safe = records[0]
  if (!safe) {
    throw createError({ statusCode: 400, message: '不允许访问本地或内网地址' })
  }
  return { ip: safe.address, family: safe.family }
}

/**
 * 出站 URL 安全校验（Webhook / 审核服务等管理员可配目标）。
 */
export async function assertSafeOutboundUrl(rawUrl) {
  let url
  try {
    url = new URL(String(rawUrl))
  } catch {
    throw createError({ statusCode: 400, message: '无效的 URL' })
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw createError({ statusCode: 400, message: '仅允许 http/https 协议' })
  }
  await resolveOutboundAddr(url.hostname)
  return url
}

export { normalizeIpForCheck }

/**
 * 固定 IP 的出站请求（与 URL 导入同标准）：
 * 校验目标地址后将连接固定到已验证的 IP（lookup 钩子），消除 DNS rebinding；
 * 带超时与响应大小上限。
 */
export function pinnedFetch(rawUrl, { method = 'GET', headers = {}, body = null, timeoutMs = 15000, maxBytes = 10 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    (async () => {
      let url
      try {
        url = new URL(String(rawUrl))
      } catch {
        reject(new Error('无效的 URL'))
        return
      }
      if (!['http:', 'https:'].includes(url.protocol)) {
        reject(new Error('仅允许 http/https 协议'))
        return
      }

      let addr
      try {
        addr = await resolveOutboundAddr(url.hostname)
      } catch (err) {
        reject(err)
        return
      }

      const client = url.protocol === 'https:' ? https : http
      const pinnedLookup = (_host, opts, cb) => {
        if (typeof opts === 'function') return opts(null, addr.ip, addr.family)
        if (opts && opts.all) return cb(null, [{ address: addr.ip, family: addr.family }])
        return cb(null, addr.ip, addr.family)
      }

      let settled = false
      let deadlineTimer = null
      const finishResolve = (val) => {
        if (settled) return
        settled = true
        clearTimeout(deadlineTimer)
        resolve(val)
      }
      const finishReject = (err) => {
        if (settled) return
        settled = true
        clearTimeout(deadlineTimer)
        reject(err)
      }

      const req = client.request(url, { method, headers, lookup: pinnedLookup }, (res) => {
        const chunks = []
        let received = 0
        res.on('data', (chunk) => {
          received += chunk.length
          if (received > maxBytes) {
            req.destroy()
            finishReject(new Error('响应体积超过上限'))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => finishResolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
        res.on('error', finishReject)
      })

      // 同时约束单次读写空闲超时与整次请求墙钟总超时，防止慢速滴流响应卡死审核队列或通知通道
      deadlineTimer = setTimeout(() => {
        req.destroy()
        finishReject(new Error('请求超时'))
      }, timeoutMs)
      deadlineTimer.unref?.()

      req.setTimeout(timeoutMs, () => {
        req.destroy()
        finishReject(new Error('请求超时'))
      })
      req.on('error', finishReject)
      if (body !== null && body !== undefined) {
        req.write(body)
      }
      req.end()
    })()
  })
}
