import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { keyCacheDir, failWith as fail } from '../config.ts'
import { scanMemory, protect, unprotect } from './win32.ts'
import { macosImageKey } from './macos.ts'
import { wechatPid } from './database.ts'

// 微信图片缓存 .dat：旧格式整体单字节异或；V1/V2 格式为 15 字节头 + AES-ECB 加密的开头 + 明文中段 + 单字节异或的结尾。
// 格式参考 https://github.com/ylytdeng/wechat-decrypt ，4.1 的 seed 密钥参考 https://github.com/CN-Grace/Wechat-Emoticon-Parser

export function imageFormat(b: Buffer): string | null {
  if (b.length < 12) return null
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg'
  if (b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png'
  const head = b.toString('latin1', 0, 4)
  if (head === 'GIF8') return 'gif'
  if (head === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp'
  if (head === 'wxgf') return 'wxgf'
  return null
}

/** 解密 V1/V2 的加密开头；长度必须和头里记录的一致。 */
function prefix(input: Buffer, key: Buffer): Buffer {
  const size = input.readInt32LE(6), encrypted = (Math.floor(size / 16) + 1) * 16
  if (size < 0 || 15 + encrypted > input.length) throw fail('image_decode_failed')
  const decipher = crypto.createDecipheriv('aes-128-ecb', key, null)
  const plain = Buffer.concat([decipher.update(input.subarray(15, 15 + encrypted)), decipher.final()])
  if (plain.length !== size) throw fail('image_decode_failed')
  return plain
}

function keyMatches(input: Buffer, key: Buffer): boolean {
  try {
    const head = crypto.createDecipheriv('aes-128-ecb', key, null).setAutoPadding(false).update(input.subarray(15, 31))
    return imageFormat(head) !== null && prefix(input, key).length >= 0
  } catch { return false }
}

/** 在微信进程内存里找图片 AES 密钥：16/32 位字母数字串，或 4.1 起由数字 seed 和 wxid 推导（md5(seed + wxid) 的前 16 位）。 */
function findImageKey(input: Buffer, profile: string): Buffer {
  const wxid = /^wxid_[^_]+/.exec(path.basename(profile))?.[0] ?? ''
  if (process.platform === 'darwin') {   // macOS 由读取程序在微信内存里找，算法相同
    const size = input.readInt32LE(6), encrypted = (Math.floor(size / 16) + 1) * 16
    if (size < 16 || size > 1 << 20 || 15 + encrypted > input.length) throw fail('image_decode_failed')
    const key = macosImageKey(wechatPid(), input.subarray(15, 15 + encrypted), size, wxid)
    if (!keyMatches(input, key)) throw fail('image_key_unavailable')
    return key
  }
  // Windows：一个账号的图片密钥不变，找到后用 DPAPI 缓存，下次不用再扫微信内存。
  const entropy = crypto.createHash('sha256').update('image:' + path.resolve(profile).toUpperCase()).digest()
  const cache = path.join(keyCacheDir(), 'image-' + entropy.toString('hex') + '.bin')
  try {
    const cached = unprotect(fs.readFileSync(cache), entropy)
    if (cached && keyMatches(input, cached)) return cached
  } catch {}
  const seen = new Set<string>(), pid = wechatPid()
  let found: Buffer | null = null
  if (pid > 0) scanMemory(pid, { privateOnly: false, maxBytes: 1536 << 20, maxSeconds: 60, overlap: 32 }, chunk => {
    for (const [run] of chunk.toString('latin1').matchAll(/[A-Za-z0-9]+/g)) {
      if (run.length !== 16 && run.length !== 32 && (run.length < 5 || run.length > 10)) continue
      const token = run.slice(0, 16)
      if (seen.has(token)) continue
      seen.add(token)
      let key: Buffer
      if (run.length < 16) {
        if (!wxid || !/^\d+$/.test(token) || Number(token) > 0xffffffff) continue
        key = Buffer.from(crypto.createHash('md5').update(String(Number(token)) + wxid).digest('hex').slice(0, 16))
      } else key = Buffer.from(token, 'latin1')
      if (keyMatches(input, key)) { found = key; return true }
    }
    return false
  })
  if (!found) throw fail('image_key_unavailable')
  const blob = protect(found, entropy)
  if (blob) try { fs.mkdirSync(path.dirname(cache), { recursive: true }); fs.writeFileSync(cache, blob) } catch {}   // 缓存失败不影响这次导出
  return found
}

/** 已知文件结尾（JPEG FFD9、PNG IEND）反推结尾的异或字节。 */
function tailKey(input: Buffer, format: string | null): number {
  const ending = format === 'jpg' ? [0xff, 0xd9] : format === 'png' ? [0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130] : null
  if (!ending || input.readInt32LE(10) < ending.length) return -1
  const start = input.length - ending.length, key = input[start] ^ ending[0]
  return ending.every((byte, i) => (input[start + i] ^ byte) === key) ? key : -1
}

/** 解出一份图片缓存，返回原始图片字节和格式。只有 V2 需要从运行中的微信里找密钥。 */
export function decodeImage(file: string, profile: string): { bytes: Buffer; format: string } {
  const input = fs.readFileSync(file)
  const plainFormat = imageFormat(input)
  if (plainFormat) return { bytes: input, format: plainFormat }
  const versioned = input.length >= 31 && input[0] === 7 && input[1] === 8 && input[2] === 86 && (input[3] === 49 || input[3] === 50) && input[4] === 8 && input[5] === 7
  if (!versioned) {
    for (const first of [0xff, 0x89, 0x47, 0x52]) {   // JPEG、PNG、GIF、RIFF 的首字节
      const key = input[0] ^ first, head = Buffer.from(input.subarray(0, 16).map(b => b ^ key))
      const format = imageFormat(head)
      if (format) return { bytes: Buffer.from(input.map(b => b ^ key)), format }
    }
    throw fail('unsupported_image')
  }
  const aesKey = input[3] === 49 ? Buffer.from('cfcd208495d565ef') : findImageKey(input, profile)
  const head = prefix(input, aesKey), encrypted = (Math.floor(head.length / 16) + 1) * 16
  const xorSize = input.readInt32LE(10), middle = input.length - 15 - encrypted - xorSize
  if (xorSize < 0 || middle < 0) throw fail('image_decode_failed')
  let xor = tailKey(input, imageFormat(head))
  if (xorSize > 0 && xor < 0) {
    // 结尾无法反推时，用同一密钥的缩略图（*_t.dat）求出异或字节。
    for (const name of fs.readdirSync(path.join(profile, 'msg', 'attach'), { recursive: true }) as string[]) {
      if (!name.endsWith('_t.dat')) continue
      const thumbnail = fs.readFileSync(path.join(profile, 'msg', 'attach', name))
      if (thumbnail.length < 31 || thumbnail[0] !== 7 || thumbnail[3] !== 50 || !keyMatches(thumbnail, aesKey)) continue
      xor = tailKey(thumbnail, imageFormat(prefix(thumbnail, aesKey)))
      if (xor >= 0) break
    }
    if (xor < 0) throw fail('image_xor_unavailable')
  }
  const tail = Buffer.from(input.subarray(input.length - xorSize).map(b => b ^ xor))
  const bytes = Buffer.concat([head, input.subarray(15 + encrypted, 15 + encrypted + middle), tail])
  const format = imageFormat(bytes)
  if (!format) throw fail('unsupported_image')
  return { bytes, format }
}
