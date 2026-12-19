import { ref, watch, onScopeDispose } from 'vue'
import { useAuthStore } from '~/stores/auth'

// 私有媒体（visibility=private 及需要鉴权的预览接口）无法通过 <img src> 加载——
// 标签请求携带不了 Authorization 头，会得到 403"加载失败"。
// 这里统一处理：公开媒体直接用直链；需要鉴权的媒体用 fetch + Blob URL。
let playback = Promise.resolve()
// 每个组件拥有自己的临时地址，切换和卸载时回收。重新打开时重新校验访问权限。
async function fetchAuthorizedBlobUrl(url, token) {
  const response = await fetch(url, {
    cache: 'no-store', headers: token ? { Authorization: `Bearer ${token}` } : {}
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return URL.createObjectURL(await response.blob())
}

// 判断媒体对象在 <img>/<video> 中是否需要带凭证加载
export function mediaRequiresAuth(media = {}) {
  if (!media) return false
  return media.visibility === 'private' || ['pending', 'failed'].includes(media.moderationStatus) || !!media.previewUrl
}

export function useMediaSrc(getMedia) {
  const src = ref('')
  const error = ref(false)
  const loading = ref(true)
  // 竞态防护：快速切换媒体时，旧的异步结果不得覆盖新的（B4）
  let requestToken = 0
  function release() {
    if (src.value.startsWith('blob:')) URL.revokeObjectURL(src.value)
    src.value = ''
  }
  onScopeDispose(() => {
    requestToken++
    release()
  })

  async function refresh(media) {
    const token = ++requestToken
    const authStore = useAuthStore()
    let url = media?.previewUrl || media?.url || ''
    if (url && !media.previewUrl && media.format === 'tiff') url += '?preview=1'
    error.value = false
    release()

    if (!url) {
      src.value = ''
      loading.value = false
      return
    }

    // Chromium 在同一文档可直接复用解码后的像素。只对展示地址加版本，分享地址保持稳定。
    if (url.startsWith('/i/')) url += (url.includes('?') ? '&' : '?') + 'display=' + Date.now() + '-' + token
    if (!mediaRequiresAuth(media)) {
      src.value = url
      loading.value = false
      return
    }

    // 未登录却遇到需鉴权的媒体：直接按原样尝试
    if (!authStore.isAuthenticated) {
      src.value = url
      loading.value = false
      return
    }

    loading.value = true
    error.value = false
    try {
      if (media.mediaType === 'video' && !media.previewUrl) {
        playback = playback.catch(() => {}).then(() => $fetch('/api/media/play', {
          method: 'POST', headers: authStore.authHeader, body: { uuid: media.uuid }
        }))
        await playback
        if (token === requestToken) src.value = url
        return
      }
      const objectUrl = await fetchAuthorizedBlobUrl(url, authStore.token)
      if (token !== requestToken) return URL.revokeObjectURL(objectUrl)
      src.value = objectUrl
    } catch (e) {
      if (token !== requestToken) return
      error.value = true
      src.value = ''
    } finally {
      if (token === requestToken) {
        loading.value = false
      }
    }
  }

  watch(
    () => getMedia(),
    (media) => { refresh(media) },
    { immediate: true }
  )

  return { src, error, loading }
}
