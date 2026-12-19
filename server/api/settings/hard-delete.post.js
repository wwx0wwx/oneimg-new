import { requireAdmin } from '../../utils/auth.js'
import { purgeConfirmed } from '../../utils/mediaService.js'

export default defineEventHandler(async event => {
  await requireAdmin(event)
  return purgeConfirmed(event, 'trash')
})
