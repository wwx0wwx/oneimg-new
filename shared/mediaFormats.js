export const IMAGE_FORMATS = ['jpeg', 'jpg', 'png', 'gif', 'webp', 'avif', 'svg', 'bmp', 'ico', 'apng', 'tiff', 'tif']
export const VIDEO_FORMATS = ['mp4', 'webm', 'mov']
export const ALL_MEDIA_FORMATS = [...IMAGE_FORMATS, ...VIDEO_FORMATS]

export const MIME_BY_EXT = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  apng: 'image/apng',
  tiff: 'image/tiff',
  tif: 'image/tiff',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime'
}

export function normalizeExtension(ext = '') {
  const normalized = String(ext).toLowerCase().trim().replace(/^\./, '')
  if (normalized === 'jpeg') return 'jpg'
  if (normalized === 'tif') return 'tiff'
  return normalized
}


export const MEDIA_FORMATS = Object.freeze([...new Set(ALL_MEDIA_FORMATS.map(normalizeExtension))])
export function extensionFromMime(type = '') {
  const mime = type.toLowerCase().split(';')[0].trim()
  if (mime === 'image/jpg') return 'jpg'
  if (mime === 'image/vnd.microsoft.icon') return 'ico'
  return normalizeExtension(Object.keys(MIME_BY_EXT).find(key => MIME_BY_EXT[key] === mime))
}
export function nameFromUrl(url, type) {
  const name = url.pathname.split('/').pop()
  return /\.\w+$/.test(name) ? name : (name || 'remote') + '.' + extensionFromMime(type)
}
