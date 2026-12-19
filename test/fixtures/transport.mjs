// 仅由 test/operations.mjs 在隔离子进程加载。所有 HTTPS 请求在内存结束。
import https from 'node:https'
import { Readable, Writable } from 'node:stream'
import { readFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = process.env.ONEIMG_DATA_DIR
https.request = (url, options, respond) => {
  if (url.hostname !== '203.0.113.8') throw Error('unexpected destination in offline fixture')
  let content = ''
  const req = new Writable({
    write(chunk, encoding, done) { content += chunk; done() },
    final(done) {
      const png = url.pathname === '/download'
      if (url.pathname === '/notify') {
        const { type, data } = JSON.parse(content)
        appendFileSync(join(dir,'events'),JSON.stringify({ type, ip:data.ip, user:data.username, fields:typeof data })+'\n')
      }
      const res = Readable.from([png ? readFileSync(join(dir,'test.png')) : Buffer.from('ok')])
      Object.assign(res, { statusCode:200, headers:{ 'content-type':png?'image/png':'text/html' } })
      respond(res)
      done()
    }
  })
  req.setTimeout = () => req
  return req
}
