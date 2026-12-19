import test from 'node:test'
import { mkdtempSync, readdirSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import sharp from 'sharp'

test('写入故障补偿、任务失败隐藏、恢复优先于过期删除', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oneimg-compensate-'))
  process.env.ONEIMG_DATA_DIR = dir
  t.after(() => rmSync(dir,{ recursive:true, force:true }))
  globalThis.getRequestIP = ()=>'127.0.0.1'
  const { default:db } = await import('../../server/utils/db.js')
  const { createMediaRecord, listVisibleMedia, removeMediaVersion } = await import('../../server/utils/mediaService.js')
  await db.settings.insert({key:'appSettings',value:{siteUrl:'https://example.org'}})
  const buffer=await sharp({ create:{width:8,height:8,channels:3,background:'blue'} }).png().toBuffer()
  const upload = () => createMediaRecord({
    event:{}, file:{buffer, originalFilename:'fixture.png',mimetype:'image/png',size:buffer.length},
    uploadedByType:'public',visibility:'public',enableModeration:true,uploadConfig:{}
  })
  const fail = async () => { throw Error('synthetic failure') }
  const mediaInsert = t.mock.method(db.images,'insert',fail)
  await assert.rejects(upload(),/synthetic failure/)
  assert.equal(readdirSync(join(dir,'uploads')).length,0)
  mediaInsert.mock.restore()
  t.mock.method(db.moderationTasks,'insert',fail)
  const {record} = await upload()
  assert.equal(record.moderationStatus,'failed')
  assert.equal((await listVisibleMedia({})).total,0)
  await db.images.update({_id:record._id},{ $set:{isDeleted:true} })
  const stale = await db.images.findOne({_id:record._id})
  await db.images.update({_id:record._id},{ $set:{isDeleted:false} })
  assert.equal(await removeMediaVersion(stale,{isDeleted:true}),false)
  assert.ok(existsSync(join(dir,'uploads',record.filename)))
})
