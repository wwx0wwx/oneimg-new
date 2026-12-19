// 停机并备份后，以服务用户运行。从标准输入读取，不经过命令参数或日志。
import { readFileSync, realpathSync, statSync, chownSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import bcrypt from 'bcryptjs'
import Datastore from '@seald-io/nedb'

const filename = realpathSync(join(process.env.ONEIMG_DATA_DIR || '/app', 'db/users.db'))
const { uid, gid, mode } = statSync(filename)
if (typeof process.getuid === 'function' && process.getuid() !== uid && process.getuid() !== 0) {
  throw Error(`当前运行 UID (${process.getuid()}) 与数据库属主 UID (${uid}) 不一致，请使用服务账号运行`)
}
if (typeof process.getuid === 'function' && process.getuid() === 0 && uid !== 0) {
  console.warn(`[reset-password] 警告：当前以 root 运行，完成后将自动恢复属主 (${uid}:${gid})；更推荐使用 sudo -u 对应服务账号运行`)
}
const username = process.argv[2]
const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '')
if (!username || password.length < 8 || password.length > 128 || /[\r\n]/.test(password)) {
  throw Error('请提供用户名和 8-128 位单行密码')
}
const users = new Datastore({ filename, autoload: true })
const user = await users.findOneAsync({ username })
if (!user) throw Error('未找到该用户')
await users.updateAsync({ _id: user._id }, { $set: {
  password: await bcrypt.hash(password, 10),
  tokenVersion: (user.tokenVersion || 1) + 1,
  requirePasswordChange: true,
  updatedAt: new Date().toISOString()
} })
await users.compactDatafileAsync()
if (typeof process.getuid === 'function' && process.getuid() === 0) {
  chownSync(filename, uid, gid)
}
chmodSync(filename, mode)
console.log('已重置该用户密码，原有归属保持不变')
