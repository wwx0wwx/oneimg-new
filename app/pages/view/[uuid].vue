<template>
  <article class="p-6 max-w-5xl mx-auto text-center space-y-4">
    <template v-if="media">
      <h1 class="font-semibold break-all">{{ media.originalName }}</h1>
      <p>{{ ['pending', 'failed'].includes(media.moderationStatus) ? '等待审核，尚未公开' : (media.visibility === 'private' ? '仅本人及管理员可见' : '公开媒体') }}</p>
      <video v-if="media.mediaType === 'video' && src" :src="src" controls class="max-w-full mx-auto" />
      <img v-else-if="src" :src="src" class="mx-auto max-h-[75vh]" :alt="media.originalName" />
      <p v-if="error">加载失败，请刷新页面</p>
    </template>
    <p v-else>{{ message }}</p>
  </article>
</template>
<script setup>
import { useMediaChanges } from '~/composables/useMediaChanges'
import { useAuthStore } from '~/stores/auth'
definePageMeta({ middleware: 'auth' })
const route = useRoute()
const auth = useAuthStore()
const media = ref(null)
const message = ref('正在加载…')
const { src, error } = useMediaSrc(() => media.value)
async function loadMedia() {
  media.value = null
  message.value = '正在加载…'
  try {
    media.value = await $fetch('/api/media/' + encodeURIComponent(route.params.uuid), { headers: auth.authHeader })
  } catch { message.value = '当前账号无权查看或文件已删除' }
}
onMounted(loadMedia)
useMediaChanges(loadMedia)
</script>
