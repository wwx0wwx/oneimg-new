<template>
  <article class="p-6 max-w-5xl mx-auto text-center space-y-4">
    <template v-if="media">
      <h1 class="font-semibold break-all">{{ media.originalName }}</h1>
      <p class="text-sm text-gray-500 dark:text-gray-400">
        {{ ['pending', 'failed'].includes(media.moderationStatus) ? '等待审核，尚未公开' : (media.visibility === 'private' ? '仅本人及管理员可见' : '公开媒体') }}
      </p>
      <video v-if="media.mediaType === 'video' && src" :src="src" controls class="max-w-full mx-auto rounded-lg" />
      <img v-else-if="src" :src="src" class="mx-auto max-h-[75vh] rounded-lg" :alt="media.originalName" />
      <p v-if="error" class="text-red-500">加载失败，请刷新页面</p>
    </template>
    <div v-else class="space-y-4 py-12">
      <p class="text-gray-600 dark:text-gray-300">{{ message }}</p>
      <NuxtLink
        v-if="needsLogin"
        :to="`/login?redirect=${encodeURIComponent(route.fullPath)}`"
        class="btn-primary inline-flex items-center"
      >
        前往登录查看
      </NuxtLink>
    </div>
  </article>
</template>
<script setup>
import { useMediaChanges } from '~/composables/useMediaChanges'
import { useAuthStore } from '~/stores/auth'

const route = useRoute()
const auth = useAuthStore()
const media = ref(null)
const message = ref('正在加载…')
const needsLogin = ref(false)
const { src, error } = useMediaSrc(() => media.value)

async function loadMedia() {
  media.value = null
  needsLogin.value = false
  message.value = '正在加载…'
  try {
    media.value = await $fetch('/api/media/' + encodeURIComponent(route.params.uuid), { headers: auth.authHeader })
  } catch (err) {
    const status = err?.statusCode || err?.response?.status
    if ((status === 401 || status === 403) && !auth.isAuthenticated) {
      needsLogin.value = true
      message.value = '该媒体为私有或待审核内容，请先登录有权限的账号'
    } else if (status === 403) {
      message.value = '当前账号无权查看该媒体'
    } else {
      message.value = '媒体不存在或已删除'
    }
  }
}

onMounted(loadMedia)
useMediaChanges(loadMedia)
</script>
