import { test } from 'node:test'
import assert from 'node:assert/strict'
import { replaceTemplateVariables } from '../../server/notification/template.js'
import { importUrls, readImportEvents } from '../../shared/importEvents.js'
import { formatMediaLink } from '../../shared/mediaLinks.js'
import { normalizeExtension, nameFromUrl } from '../../shared/mediaFormats.js'
import { escapeMarkdown } from '../../server/notification/template.js'

test('别名、后缀与 MIME 修正', () => {
  assert.equal(normalizeExtension('JPEG'), 'jpg')
  assert.equal(normalizeExtension('.tif'), 'tiff')
  assert.equal(nameFromUrl(new URL('https://example.org/download?id=1'), 'image/png'), 'download.png')
  assert.equal(nameFromUrl(new URL('https://cdn.example.com/photo.jpg?format=webp'), 'image/webp'), 'photo.webp')
  assert.equal(nameFromUrl(new URL('https://example.com/file.v2'), 'image/png'), 'file.png')
  assert.equal(nameFromUrl(new URL('https://example.com/avatar'), 'image/heic'), 'avatar')
})
test('Telegram Markdown 转义反斜杠与括号', () => {
  assert.equal(escapeMarkdown('https://example.com/a(1).png'), 'https://example.com/a\\(1\\).png')
  assert.equal(escapeMarkdown('test\\'), 'test\\\\')
})
test('站点地址优先，私有图片不生成公开嵌入', () => {
  const item = { originalName: '猫', viewUrl: 'https://example.org/view/x', fullUrl: 'https://example.org/i/x.png' }
  assert.equal(formatMediaLink(item, 'direct', 'http://localhost'), item.fullUrl)
  item.visibility = 'private'
  assert.equal(formatMediaLink(item, 'markdown'), '[猫](' + item.viewUrl + ')')
  assert.ok(!formatMediaLink(item, 'html').includes('<img'))
})
test('流式导入去重、分块、中文及异常结束', async () => {
  assert.deepEqual(importUrls('a\r\n a\nb'), ['a', 'b'])
  const content = 'event: complete\r\ndata: {"name":"中文"}\r\n\r\n'
  const stream = text => new ReadableStream({ start(c) {
    for (const byte of new TextEncoder().encode(text)) c.enqueue(Uint8Array.of(byte))
    c.close()
  } })
  const calls = []
  await readImportEvents(stream(content), (type, data) => calls.push([type, data.name]))
  assert.deepEqual(calls, [['complete', '中文']])
  await assert.rejects(readImportEvents(stream('event: complete\n'), () => {}), /中断/)
})
test('Webhook 默认 JSON 支持对象与动态引号', () => {
  const variables = { data: { filename: '猫.png' }, title: '含"引号' }
  const result = replaceTemplateVariables('{"data":"{{data}}","title":"{{title}}"}', variables)
  assert.deepEqual(JSON.parse(result), variables)
})
