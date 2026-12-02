import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { encode, getWavFileInfo } from 'silk-wasm'
import { saveMedia, wxgfPreview } from '../lib/chat-media.ts'
import { decodeSticker, stickerUrls, resolveSticker } from '../lib/stickers.ts'
import { parseContent } from '../lib/wechat/message.ts'
import { temporary } from './helpers.ts'

test('SILK becomes playable WAV; exported files preserve bytes and report missing resources', async t => {
  const directory = temporary(t, 'wechat-media-')
  const source = path.join(directory, 'source.txt'); fs.writeFileSync(source, '附件原文')
  const pcm = Buffer.alloc(24000 * 2)
  for (let i = 0; i < 24000; i++) pcm.writeInt16LE(Math.round(3000 * Math.sin(i * 2 * Math.PI * 440 / 24000)), i * 2)
  const silk = await encode(pcm, 24000)
  const result: any = await saveMedia({ messageId: 'synthetic:1', profilePath: path.join(directory, 'profile'), resources: [
    { kind: 'voice', data: Buffer.from(silk.data), variant: 'original' },
    { kind: 'file', path: source, name: '附件.txt', variant: 'original' },
    { kind: 'image', status: 'media_not_local' },
  ] }, path.join(directory, 'output'))
  assert.equal(result.files.length, 2); assert.equal(result.failed.length, 1); assert.equal(result.complete, false)
  const wav = fs.readFileSync(String(result.files[0].file))
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(getWavFileInfo(wav).fmt.sampleRate, 24000)
  assert.equal(fs.readFileSync(String(result.files[1].file), 'utf8'), '附件原文')
  await assert.rejects(saveMedia({ messageId: 'synthetic:2', profilePath: directory, resources: [{ kind: 'file', path: source }] }, path.join(directory, 'inside')),
    { status: 'invalid_input' }, 'never writes into the WeChat folder')
})

test('FFmpeg, when available, produces a PNG preview while preserving the complete WXGF source', async t => {
  let ffmpeg: string | null = process.env.FFMPEG_PATH || null
  try { ffmpeg ??= createRequire(import.meta.url)('ffmpeg-static') as string } catch {}
  if (!ffmpeg || !fs.existsSync(ffmpeg)) return t.skip('没有 FFmpeg')
  const directory = temporary(t, 'wechat-wxgf-')
  const stream = execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:size=64x64:rate=1', '-frames:v', '1', '-c:v', 'libx265', '-f', 'hevc', 'pipe:1'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const file = path.join(directory, 'test.wxgf'); fs.writeFileSync(file, Buffer.concat([Buffer.from('wxgf'), stream]))
  const preview = await wxgfPreview(file)
  assert.equal(fs.readFileSync(preview).subarray(1, 4).toString(), 'PNG')
  assert(fs.existsSync(file))
})

test('sticker messages keep resolvable media internally, and only bytes matching the MD5 are accepted', async t => {
  const bytes = Buffer.from('GIF89a-synthetic-sticker'), md5 = crypto.createHash('md5').update(bytes).digest('hex')
  const key = Buffer.alloc(16, 7), cipher = crypto.createCipheriv('aes-128-cbc', key, key)
  const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()])
  assert.deepEqual(decodeSticker(encrypted, { md5, aesKey: key.toString('hex') }), bytes)
  assert.equal(decodeSticker(encrypted, { md5: '0'.repeat(32), aesKey: key.toString('hex') }), null)
  const message = parseContent(47, `<msg><emoji md5="${md5}" cdnurl="https://emoji.qpic.cn/item" aeskey="${key.toString('hex')}"/></msg>`)
  assert.equal(message._media[0].kind, 'sticker'); assert.equal(message._media[0].sticker.md5, md5)
  assert.equal(message.media.aesKey, undefined, 'the AES key stays internal')
  const app = parseContent(8 * 2 ** 32 + 49, `<msg><appmsg><type>8</type><appattach><emoticonmd5>${md5}</emoticonmd5><totallen>24</totallen></appattach></appmsg></msg>`)
  assert.equal(app._media[0].sticker.md5, md5)

  const profile = temporary(t, 'wechat-sticker-'), cache = path.join(profile, 'business', 'emoticon', 'Persist')
  fs.mkdirSync(cache, { recursive: true }); fs.writeFileSync(path.join(cache, md5), encrypted)
  assert.deepEqual((await resolveSticker({ md5, aesKey: key.toString('hex') }, profile, false)).bytes, bytes)
  await assert.rejects(resolveSticker({ md5: 'f'.repeat(32) }, profile, false), { status: 'sticker_media_unavailable' })
  const out = path.join(profile, '..', path.basename(profile) + '-out')
  t.after(() => fs.rmSync(out, { recursive: true, force: true }))
  const saved: any = await saveMedia({ messageId: 'g:1', profilePath: profile, resources: [{ kind: 'sticker', sticker: { md5, aesKey: key.toString('hex') } }] }, out)
  assert.ok(fs.readFileSync(saved.files[0].file).equals(bytes)); assert.match(saved.files[0].file, /\.gif$/)
})

test('sticker CDN downloads try HTTPS first, keep a recorded HTTP address second, and reject anything else', () => {
  assert.deepEqual(stickerUrls('http://vweixinf.tc.qq.com/a?token=x#y'), ['https://vweixinf.tc.qq.com/a?token=x', 'http://vweixinf.tc.qq.com/a?token=x'])
  assert.deepEqual(stickerUrls('https://emoji.qpic.cn/a'), ['https://emoji.qpic.cn/a'])
  for (const url of ['https://127.0.0.1/a', 'https://emoji.qpic.cn.evil.test/a', 'https://user:secret@emoji.qpic.cn/a', 'file:///tmp/file', 'https://emoji.qpic.cn:9000/a', 'http://emoji.qpic.cn:8080/a'])
    assert.throws(() => stickerUrls(url), { status: 'sticker_url_rejected' })
})
