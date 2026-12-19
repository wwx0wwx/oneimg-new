import { revokePlayback } from '../../utils/playback.js'
export default defineEventHandler(event => {
  revokePlayback(event)
  return { success: true, message: '本机退出成功' }
})
