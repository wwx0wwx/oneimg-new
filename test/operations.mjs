// 离线备份、真实进程重启和队列恢复。脚本只读写新临时目录。
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync, readdirSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { makePng } from './regression/helpers.mjs'

const root = mkdtempSync(join(tmpdir(), 'oneimg-ops-'))
const data = join(root, 'source'), backups = join(root, 'snapshots'), restored = join(root, 'restored')
const env = { ...process.env, HOST: '127.0.0.1', NITRO_HOST: '127.0.0.1', NODE_ENV: 'production',
  ONEIMG_DATA_DIR: data, BACKUP_ROOT: backups, JWT_SECRET: randomUUID(), ONEIMG_SECRET_KEY: '' }
const read = path => readFileSync(path, 'utf8')
async function serve(dir, run, mock = false, proxy = false) {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = String(probe.address().port)
  await new Promise(resolve => probe.close(resolve))
  const child = spawn(process.execPath, [...(mock ? ['--import', './test/fixtures/transport.mjs'] : []), '.output/server/index.mjs'], {
    env: { ...env, TRUST_PROXY: proxy ? '1' : '0', ONEIMG_DATA_DIR: dir, PORT: port, NITRO_PORT: port }
  })
  let log = ''
  child.stdout.on('data', d => { log = (log + d).slice(-16384) })
  child.stderr.on('data', d => { log = (log + d).slice(-16384) })
  try {
    for (let i=0; i<150 && child.exitCode===null && !log.includes('数据库初始化完成'); i++) await sleep(100)
    assert.ok(log.includes('数据库初始化完成') && child.exitCode === null)
    let token
    async function api(path, method = 'GET', body, expected = 200, guest = false) {
      const headers = { 'Content-Type': 'application/json' }
      if (!guest && token) headers.Authorization = 'Bearer ' + token
      const res = await fetch('http://127.0.0.1:' + port + '/api/' + path, { method, headers, body: JSON.stringify(body) })
      assert.equal(res.status, expected, path + ' HTTP ' + res.status)
      if (path==='upload/urls') {
        const { readImportEvents } = await import('../shared/importEvents.js')
        let result
        await readImportEvents(res.body,(event,payload)=>{ if (event==='complete') result=payload })
        return result
      }
      const json = await res.json()
      if (path === 'auth/login') {
        token = json.data.token
        if (json.data.user?.requirePasswordChange && !body.skipRotate) {
          const rotated = `${body.password}-Rotated1!`
          const pwRes = await fetch('http://127.0.0.1:' + port + '/api/admin/password', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
            body: JSON.stringify({ oldPassword: body.password, newPassword: rotated })
          })
          if (pwRes.ok) {
            const pwJson = await pwRes.json()
            token = pwJson.data.token
            return { ...json.data, token, rotatedPassword: rotated }
          }
        }
      }
      return json.data || json
    }
    await run(api, log.match(/OneImg@[A-Za-z0-9_-]+/)?.[0], child.pid,port)
  } finally {
    if (child.exitCode === null) {
      const end = once(child, 'exit')
      child.kill()
      await end
    }
  }
}
function script(args, expected = true, vars = env, input) {
  const result = spawnSync(args[0], args.slice(1), { env: vars, input, encoding:'utf8' })
  assert.equal(result.status === 0, expected, args[1])
}
const login = (api, password) => api('auth/login', 'POST', { username:'oneimg-admin', password })
const backup = ['bash', 'scripts/backup.sh']
const reset = randomUUID(), marker = randomUUID()
async function concurrency() {
  const dir=root+'/limits'
  mkdirSync(dir)
  await makePng(dir+'/fixture.png')
  await serve(dir,async (api,initial,pid,port)=>{
    await login(api,initial)
    const configure=async body=>{
      const cur=await api('upload-policy')
      return api('upload-policy','PUT',{revision:cur.revision,...body})
    }
    await configure({ allowAnonymousUpload:true, allowConcurrent:false, limits:{ anonymousPerMin:2 } })
    const endpoint='http://127.0.0.1:'+port+'/api/upload/public'
    const bytes=readFileSync(dir+'/fixture.png')
    const send=async (ip,slow=false)=>{
      const body=new ReadableStream({async start(controller){
        controller.enqueue(Buffer.from('--fixture\r\nContent-Disposition: form-data; name="file"; filename="fixture.png"\r\nContent-Type: image/png\r\n\r\n'))
        if(slow) await sleep(650)
        controller.enqueue(bytes)
        controller.enqueue(Buffer.from('\r\n--fixture--\r\n'))
        controller.close()
      }})
      const res=await fetch(endpoint,{method:'POST',body,duplex:'half',
        headers:{'Content-Type':'multipart/form-data; boundary=fixture','X-Forwarded-For':ip}})
      const result=await res.json()
      return {status:res.status,message:result.message}
    }
    const first='203.0.113.1',second='203.0.113.2'
    const one=send(first,true)
    await sleep(200)
    const blocked=await send(first)
    assert.ok(blocked.status===429 && blocked.message.includes('上一项'))
    assert.equal((await one).status,200)
    assert.equal((await send(first)).status,429)
    assert.equal((await send(second)).status,200)
    await configure({ allowConcurrent:true,limits:{ anonymousPerMin:8 } })
    const results=await Promise.all([send(second,true),send(second)])
    assert.ok(results.every(r=>r.status===200))
    console.log('PASS proxy clients independent, same-IP serialization, rate and concurrency toggles')
  },false,true)
}
async function notifications() {
  const dir = root+'/notify'
  mkdirSync(dir)
  await makePng(dir+'/test.png')
  await serve(dir,async (api,initial,_pid,port)=>{
    const password=randomUUID()
    const adminPw = (await login(api,initial)).rotatedPassword || initial
    await api('users','POST',{username:'reader',password})
    const base='https://203.0.113.8'
    await api('notification','PUT',{enabled:true,method:'webhook',webhook:{url:base+'/notify'}})
    const rLogin = await fetch('http://127.0.0.1:' + port + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'reader', password })
    })
    assert.equal(rLogin.status, 200)
    await login(api,adminPw)
    const base64 = 'data:image/png;base64,' + readFileSync(dir+'/test.png').toString('base64')
    await api('upload/private','POST',{base64})
    const download=base+'/download'
    await api('upload/url','POST',{url:download})
    const batch = await api('upload/urls','POST',{urls:[download,download,base+'/html']})
    assert.deepEqual([batch.total,batch.successCount,batch.failCount],[2,1,1])
    assert.ok(batch.results[1].error && batch.results[0].data.visibility==='private')
    await sleep(450)
    const events=read(dir+'/events').trim().split('\n').map(s=>JSON.parse(s))
    assert.deepEqual(events.map(e=>e.type).sort(),['login','upload','upload','upload'])
    assert.ok(events.every(e=>e.fields==='object'))
    assert.ok(events.some(e=>e.user==='oneimg-admin'))
    console.log('PASS offline Webhook: admin only, local upload + both URL APIs, JSON, dedup, partial failure, extensionless PNG')
  },true)
}
async function recovery() {
  script(backup, false)
  const png = join(root, 'test.png')
  await makePng(png)
  let owner, password, key
  await serve(data, async (api, initial) => {
    const authRes = await login(api, initial)
    password = authRes.rotatedPassword || initial
    owner = (await api('users'))[0].id
    key = (await api('apikeys','POST',{ name:'sample', ownerUserId:owner })).id
    const curPolicy = await api('upload-policy')
    await api('upload-policy','PUT',{ revision:curPolicy.revision, limits:{ authenticatedPerMin:47 } })
    await api('notification','PUT',{ enabled:false,telegram:{ token:marker } })
    for(const visibility of ['public','private']) {
      const base64 = 'data:image/png;base64,' + readFileSync(png).toString('base64')
      await api('upload/private','POST',{base64,visibility})
    }
  })
  assert.ok(!read(data+'/db/settings.db').includes(marker))
  script(backup)
  const snapshot = backups + '/' + readdirSync(backups).find(s=>s.startsWith('20'))
  const restore = ['bash', 'scripts/restore.sh', snapshot, restored]
  script(backup, false, {...env, ONEIMG_DATA_DIR: join(root, 'missing')})
  script(restore)
  script(restore, false)
  for (const f of readdirSync(restored + '/uploads')) {
    assert.ok(readFileSync(restored+'/uploads/'+f).equals(readFileSync(data+'/uploads/'+f)))
  }
  appendFileSync(snapshot + '/db/media.db', '\n')
  script([...restore.slice(0,-1), restored+'-damaged'], false)
  await serve(restored, async api => {
    await login(api,password)
    assert.equal((await api('upload-policy')).limits.authenticatedPerMin,47)
    assert.ok((await api('notification')).telegram.token.startsWith('****'))
    const items = (await api('images')).media
    assert.ok(items.length===2 && items.every(m=>m.ownerId===owner))
    assert.equal((await api('images','GET',undefined,200,true)).pagination.total,1)
    assert.ok((await api('apikeys')).some(k=>k.id===key && k.ownerUserId===owner))
  })
  script([process.execPath,'scripts/reset-password.mjs','oneimg-admin'],true,{ ...env,ONEIMG_DATA_DIR:restored },reset)
  await serve(restored, async api=>{
    await api('auth/login', 'POST', { username:'oneimg-admin', password:reset })
    assert.equal((await api('users'))[0].id,owner)
    assert.equal((await api('images')).pagination.total,2)
  })
  console.log('PASS backup/restore/invalid-source/checksum/ownership/reset/notification/restart')
}
function seed(dir,n) {
  mkdirSync(dir+'/db',{ recursive:true })
  mkdirSync(dir+'/uploads',{ recursive:true })
  const rows = Array.from({length:n},(_,i)=>JSON.stringify({ _id:String(i+1), uuid:randomUUID(),
    filename:(i+1)+'.png',originalName:'sample.png',format:'png',mediaType:'image',mimeType:'image/png',
    isDeleted:false,visibility:'public',moderationStatus:n===1?'pending':'skipped',
    uploadedAt:new Date(1700000000000+i).toISOString(),size:100 }))
  writeFileSync(dir+'/db/media.db',rows.join('\n')+'\n')
}
async function queue() {
  const dir=root+'/queue'
  seed(dir,1)
  appendFileSync(dir+'/db/media.db',JSON.stringify({_id:'legacy', uuid:randomUUID(),filename:'legacy.png',
    visibility:'public',isDeleted:false,moderationStatus:'pending'})+'\n')
  const tasks = Array.from({length:51},(_,i)=>JSON.stringify({
    _id:String(i+1), imageId:i===50?'1':String(i+2),filename:'1.png',
    status:i===50?'pending':'failed', retryCount:i===50?0:3,createdAt:new Date(1700000000000+i).toISOString()
  }))
  const file=dir+'/db/moderation_tasks.db'
  writeFileSync(file,tasks.join('\n')+'\n')
  await makePng(dir+'/uploads/1.png')
  await serve(dir,async (api,initial,_pid,port)=>{
    await login(api,initial)
    let failed=[]
    for(let i=0;i<16 && failed.length<2;i++){
      await sleep(500)
      failed=(await api('settings/cleanup')).failed
    }
    assert.equal(failed.length,2)
    const state=new Map(read(file).trim().split('\n').map(line=>JSON.parse(line)).map(t=>[t._id,t.status]))
    assert.equal([...state.values()].filter(s=>s==='error').length,51)
    assert.equal((await api('images','GET',undefined,200,true)).pagination.total,0)
    await api('settings/recover','POST',{id:'1',action:'retry'},409)
    await api('settings/recover','POST',{id:'1',action:'approve'},200)
    assert.equal((await api('images','GET',undefined,200,true)).pagination.total,1)
    console.log('PASS legacy pending, 50 exhausted tasks, next task closed, guest hidden, disabled retry 409, manual approve 200')
  })
}
async function capacity(n) {
  const dir = root+'/capacity'+n
  seed(dir,n)
  await serve(dir, async (api,initial,pid)=>{
    const samples=[]
    async function measure() {
      const t=performance.now()
      assert.equal((await api('images?page=1&limit=20')).pagination.total,n)
      return performance.now()-t
    }
    await measure()
    await measure()
    for(let i=0;i<15;i++) {
      samples.push(...await Promise.all([measure(),measure()]))
      await sleep(60)
    }
    samples.sort((a,b)=>a-b)
    const rss=read('/proc/'+pid+'/status').match(/VmRSS:\s+(\d+)/)[1]
    console.log('PASS rows',n,'P50/P95(ms)',samples[14].toFixed(2),samples[28].toFixed(2),'RSS KiB',rss)
  })
}
try {
  await concurrency()
  await notifications()
  await recovery()
  await queue()
  if(process.argv.includes('--capacity')) {
    await capacity(100)
    await capacity(10000)
  }
} finally {
  rmSync(root,{recursive:true,force:true})
}
