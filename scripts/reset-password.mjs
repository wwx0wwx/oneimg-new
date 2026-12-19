// 停机并备份后，以服务用户运行。从标准输入读取，不经过命令参数或日志。
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import bcrypt from 'bcryptjs'
import Datastore from '@seald-io/nedb'
const filename = realpathSync(join(process.env.ONEIMG_DATA_DIR || '/app', 'db/users.db'))
const username = process.argv[2]
const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '')
if (!username || password.length < 8 || /[\r\n]/.test(password)) throw Error('请提供用户名和至少 8 位单行密码')
const users = new Datastore({ filename, autoload: true })
const user = await users.findOneAsync({ username })
if (!user) throw Error('未找到该用户')
await users.updateAsync({ _id: user._id }, { $set: {
  password: await bcrypt.hash(password, 10), tokenVersion: (user.tokenVersion || 1) + 1,
  requirePasswordChange: true, updatedAt: new Date().toISOString()
} })
console.log('已重置该用户密码，原有归属保持不变')
