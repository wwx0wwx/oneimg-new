// 每组独立实例，临时数据及登录凭证不会跨运行复用。
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { setTimeout as wait } from 'node:timers/promises'

async function run(file) {
  const dir = mkdtempSync(join(tmpdir(), 'oneimg-e2e-'))
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = String(probe.address().port)
  await new Promise(resolve => probe.close(resolve))
  const env = { ...process.env, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: port,
    NITRO_HOST: '127.0.0.1', NITRO_PORT: port, ONEIMG_DATA_DIR: dir, E2E_FIXTURES: dir,
    BASE_URL: 'http://127.0.0.1:' + port }
  const server = spawn(process.execPath, ['.output/server/index.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  const append = data => { log = (log + data).slice(-10000) }
  server.stdout.on('data', append)
  server.stderr.on('data', append)
  try {
    for (let i = 0; i < 150 && server.exitCode === null && !log.includes('数据库初始化完成'); i++) await wait(200)
    const pw = log.match(/OneImg@[A-Za-z0-9_-]+/)?.[0]
    if (!pw || !log.includes('数据库初始化完成')) throw Error('隔离实例启动失败')
    const child = spawn(process.execPath, ['--test', '--test-reporter=spec', 'test/regression/' + file], {
      stdio: 'inherit', env: { ...env, E2E_ADMIN_PASSWORD: pw }
    })
    const [code] = await once(child, 'exit')
    if (code !== 0) process.exitCode = 1
  } finally {
    if (server.exitCode === null) {
      const stopped = once(server, 'exit')
      server.kill('SIGTERM')
      await stopped
    }
    rmSync(dir, { recursive: true, force: true })
  }
}
for (const file of readdirSync('test/regression').filter(name => name.endsWith('.test.mjs')).sort()) await run(file)
