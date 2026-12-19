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
