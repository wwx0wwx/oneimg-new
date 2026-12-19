import { createReadStream } from 'fs'
import { pipeline } from 'stream'

// 统一的 HTTP Range 解析工具（/i/ 与 /api/images/preview/ 共用）
export function applyRangeHeader(event, size, etag = null) {
  setHeader(event, 'Accept-Ranges', 'bytes')
  const range = getHeader(event, 'range')
  const ifRange = getHeader(event, 'if-range')
  const useRange = range && (!ifRange || !etag || ifRange === etag)
  if (!useRange) {
    setHeader(event, 'Content-Length', String(size))
    return { status: 200, options: undefined }
  }
  const parts = /^bytes=(\d*)-(\d*)$/.exec(range)
  if (!parts || (!parts[1] && !parts[2])) {
    setHeader(event, 'Content-Range', 'bytes */' + size)
    setResponseStatus(event, 416)
    return { status: 416, options: undefined }
  }
  const start = parts[1] ? Number(parts[1]) : Math.max(0, size - Number(parts[2]))
  const end = parts[1] && parts[2] ? Math.min(size - 1, Number(parts[2])) : size - 1
  if (start > end || start >= size) {
    setHeader(event, 'Content-Range', 'bytes */' + size)
    setResponseStatus(event, 416)
    return { status: 416, options: undefined }
  }
  setResponseStatus(event, 206)
  setHeader(event, 'Content-Range', `bytes ${start}-${end}/${size}`)
  setHeader(event, 'Content-Length', String(end - start + 1))
  return { status: 206, options: { start, end } }
}

// 安全流式输出文件：客户端中途断开（如视频拖拽 Range / 取消加载）时立即 destroy ReadStream
// 并结束 Promise，避免 h3 sendStream 只调 stream.abort() 导致文件描述符与闭包永久泄漏。
export function streamFileResponse(event, filePath, options) {
  const res = event.node.res
  if (res.destroyed || res.writableEnded || !res.socket) {
    event._handled = true
    return Promise.resolve()
  }
  if (event.method === 'HEAD') {
    res.end()
    return Promise.resolve()
  }

  const stream = createReadStream(filePath, options)
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (err) => {
      if (settled) return
      settled = true
      res.off('close', onClose)
      if (!stream.destroyed) stream.destroy()
      if (err) reject(err)
      else resolve()
    }
    const onClose = () => {
      if (!res.writableEnded) {
        if (!stream.destroyed) stream.destroy()
        finish()
      }
    }
    res.once('close', onClose)
    pipeline(stream, res, (err) => {
      if (!err || res.destroyed || ['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'EPIPE'].includes(err.code)) {
        finish()
        return
      }
      if (!res.headersSent && err.code === 'ENOENT') {
        finish(createError({ statusCode: 404, message: '媒体文件不存在' }))
        return
      }
      if (res.headersSent) {
        if (!res.destroyed) res.destroy()
        finish()
        return
      }
      finish(err)
    })
  })
}
