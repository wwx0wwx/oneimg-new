import { readFileSync } from 'fs'
import { execSync } from 'child_process'
import { resolve } from 'path'

// 在构建时读取 package.json 的版本号
const packageJson = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf-8'))
const appVersion = packageJson.version || '1.0.0'
let buildRev = 'build'
try {
  buildRev = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || 'build'
} catch {
  buildRev = Date.now().toString(36)
}
const buildAssetsDir = process.env.NUXT_APP_BUILD_ASSETS_DIR || `/_nuxt/v${appVersion}-${buildRev}/`

export default defineNuxtConfig({
  ssr: false, // 关闭服务端渲染，变成纯 SPA

  future: {
    compatibilityVersion: 4
  },

  compatibilityDate: '2025-12-12',

  // SPA 首屏 loading（ssr:false 下 JS 加载期间展示，消除慢网白屏）
  spaLoadingTemplate: true,

  modules: [
    '@pinia/nuxt',
    '@nuxt/icon'
  ],

  // 图标本地化：构建期扫描源码使用的图标并打包进客户端 bundle，
  // 运行时不再请求 api.iconify.design（离线可用 + CSP 无需外域白名单）
  icon: {
    clientBundle: {
      scan: true,
      // 显式枚举全部使用中的图标（scan 对 layouts 等目录覆盖不全时兜底），
      // 新增图标请同步此清单
      icons: [
      "heroicons:arrow-down-tray",      "heroicons:arrow-left-on-rectangle",      "heroicons:arrow-path",      "heroicons:arrow-right-on-rectangle",      "heroicons:arrow-top-right-on-square",      "heroicons:arrow-up",      "heroicons:arrow-uturn-left",      "heroicons:bars-3",      "heroicons:bell",      "heroicons:chart-bar",      "heroicons:chat-bubble-left-right",      "heroicons:check-circle",      "heroicons:check-solid",      "heroicons:chevron-left",      "heroicons:chevron-right",      "heroicons:clipboard-document",      "heroicons:clock",      "heroicons:cloud-arrow-up",      "heroicons:code-bracket",      "heroicons:cog-6-tooth",      "heroicons:envelope",      "heroicons:exclamation-circle",      "heroicons:exclamation-triangle",      "heroicons:eye",      "heroicons:eye-slash",      "heroicons:globe-alt",      "heroicons:home",      "heroicons:information-circle",      "heroicons:link",      "heroicons:lock-closed",      "heroicons:magnifying-glass",      "heroicons:megaphone",      "heroicons:moon-solid",      "heroicons:no-symbol",      "heroicons:paper-airplane",      "heroicons:photo",      "heroicons:play",      "heroicons:rocket-launch",      "heroicons:shield-exclamation",      "heroicons:sparkles",      "heroicons:sun-solid",      "heroicons:trash",      "heroicons:user",      "heroicons:users",      "heroicons:key",      "heroicons:x-circle",      "heroicons:x-mark"
      ]
    }
  },

  css: [
    '~/assets/css/main.css'
  ],

  postcss: {
    plugins: {
      tailwindcss: {},
      autoprefixer: {}
    }
  },

  app: {
    // 每次构建使用独立版本化资源目录，防止 CDN/浏览器缓存混用旧 JS 与新 CSS
    buildAssetsDir,
    head: {
      htmlAttrs: { lang: 'zh-CN' },
      title: 'OneImg',
      script: [
        {
          innerHTML: `try{var t=localStorage.getItem('oneimg-theme');if(t==='dark'||(!t&&matchMedia('(prefers-color-scheme: dark)').matches)){document.documentElement.classList.add('dark');document.documentElement.style.colorScheme='dark'}}catch(e){}`,
          tagPosition: 'head'
        }
      ],
      meta: [
        { charset: 'utf-8' },
        { name: 'viewport', content: 'width=device-width, initial-scale=1' },
        { name: 'description', content: 'OneImg：简单易用的个人媒体床' }
      ],
      link: [
        { rel: 'icon', type: 'image/png', href: '/favicon.png' }
      ]
    }
  },

  nitro: {
    // 移除 x-powered-by 响应头
    
    experimental: {
      // S2：全局 body 上限收紧（上传端点使用 Busboy 对 multipart 流式计数）
      bodySizeLimit: '16mb'
    },
    routeRules: {
      '/**': { headers: { 'x-powered-by': '' } },
      // CORS：无 ACAO = 跨域不可读（设计如此）
      // 全站 CSP 由 server/plugins/csp-nonce.js 统一下发（唯一出口）：
      // script-src 带 nonce；style-src 保留 unsafe-inline（SPA 动态样式注入所需）。
      // SVG 直链由 /i/ 处理器下发更严格的专属 CSP。
    },
    // 预渲染完成后强制退出进程
    // 这是为了解决某些模块（如数据库连接、定时器）可能保持进程活跃的问题
    hooks: {
      'prerender:done'() {
        console.log('[Nitro] 预渲染完成，退出进程...')
        setTimeout(() => {
          process.exit(0)
        }, 1000)
      }
    }
  },

  runtimeConfig: {
    // 服务端运行时配置（不会暴露给客户端）
    appVersion,
    public: {
      apiBase: ''
    }
  }
})