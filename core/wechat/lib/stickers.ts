import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { SkillError, explanations } from './config.ts'
import { wechatPid, openDatabases } from './wechat/database.ts'
import type { Profile } from './wechat/profile.ts'

// 微信收藏表情和商店表情：只读列出，按 MD5 导出原图。原图先找微信自己的缓存，没有就照表情记录里的地址从微信 CDN 下载，
// 内容的 MD5 对得上才算拿到。不建素材库、不写标注，也不发送。
export interface StickerSource { md5: string; caption?: string; aesKey?: string; urls?: string[]; alternateMd5?: string[]; source?: string }
const digest = (bytes: Buffer) => crypto.createHash('md5').update(bytes).digest('hex')
export const validMd5 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{32}$/i.test(value)
export function stickerFormat(bytes: Buffer) {
  return bytes.toString('ascii', 0, 3) === 'GIF' ? 'gif' : bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ? 'png'
    : bytes[0] === 255 && bytes[1] === 216 ? 'jpg' : bytes.toString('ascii', 0, 4) === 'wxgf' ? 'wxgf'
    : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ? 'webp' : null
}

/** 收藏和商店表情的元数据，emoticon.db 只在内存里解密。CDN 地址和 AES 密钥只在内部用，不出现在对外结果里。 */
export async function stickerCatalog(profile: Profile, offline = false): Promise<StickerSource[]> {
  const file = path.join(profile.storage, 'emoticon', 'emoticon.db'), items: StickerSource[] = []
  if (!fs.existsSync(file)) return items
  const { entries } = await openDatabases([file], offline ? 0 : wechatPid())
  for (const [, db] of entries) {
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[]).map(r => r.name))
    if (tables.has('kNonStoreEmoticonTable')) for (const row of db.prepare('SELECT * FROM kNonStoreEmoticonTable').all() as any[]) {
      if (!validMd5(row.md5)) continue
      items.push({ md5: row.md5.toLowerCase(), caption: row.caption || '', aesKey: row.aes_key || '',
        urls: [row.cdn_url, row.encrypt_url, row.extern_url].filter(v => typeof v === 'string' && v),
        alternateMd5: validMd5(row.extern_md5) ? [row.extern_md5.toLowerCase()] : [], source: 'favorites' })
    }
    if (tables.has('kStoreEmoticonFilesTable')) {
      const captions = new Map<string, string>()
      if (tables.has('kStoreEmoticonCaptionsTable')) for (const row of db.prepare('SELECT md5_, language_, caption_ FROM kStoreEmoticonCaptionsTable').all() as any[]) {
        if (!captions.has(row.md5_) || /zh|cn/i.test(row.language_)) captions.set(row.md5_, row.caption_)
      }
      for (const row of db.prepare('SELECT md5_ FROM kStoreEmoticonFilesTable').all() as any[]) if (validMd5(row.md5_))
        items.push({ md5: row.md5_.toLowerCase(), caption: captions.get(row.md5_) || '', source: 'store' })
    }
  }
  return items
}

/** 列出收藏和商店表情，query 按 MD5 或微信自带的说明筛。 */
export async function listStickers(profile: Profile, options: { query?: string; limit?: number; offline?: boolean } = {}) {
  const limit = options.limit ?? 50
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new SkillError('invalid_input', 'limit 应为 1～500 的整数。')
  const query = options.query?.toLowerCase() || ''
  const values = (await stickerCatalog(profile, options.offline)).map(item => ({ md5: item.md5, caption: item.caption, source: item.source }))
    .filter(item => [item.md5, item.caption].join(' ').toLowerCase().includes(query))
  return { ok: true, total: values.length, stickers: values.slice(0, limit), hasMore: values.length > limit }
}

export function decodeSticker(raw: Buffer, source: StickerSource) {
  const hashes = [source.md5, ...(source.alternateMd5 || [])].filter(validMd5).map(h => h.toLowerCase())
  const matches = (bytes: Buffer) => stickerFormat(bytes) && hashes.includes(digest(bytes))
  if (matches(raw)) return raw
  if (/^(?:[a-f0-9]{32}|[a-f0-9]{64})$/i.test(source.aesKey || '') && raw.length % 16 === 0) {
    const key = Buffer.from(source.aesKey!, 'hex')
    for (const iv of [key.subarray(0, 16), Buffer.alloc(16)]) try {
      const cipher = crypto.createDecipheriv(key.length === 16 ? 'aes-128-cbc' : 'aes-256-cbc', key, iv)
      const bytes = Buffer.concat([cipher.update(raw), cipher.final()]); if (matches(bytes)) return bytes
    } catch {}
  }
  return null
}
/**
 * 只认微信表情用的几个 CDN 域名，不带账号密码、不接受跳转。先试 HTTPS；记录里是 HTTP 的再按原地址试一次：
 * vweixinf.tc.qq.com 的证书不含这个域名，只能走 HTTP（2026-12-02 实测聊天表情多在这里）。内容都要过 MD5 校验。
 */
export function stickerUrls(value: string): string[] {
  try {
    const u = new URL(value)
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.port ||
      !['emoji.qpic.cn', 'mmbiz.qpic.cn', 'vweixinf.tc.qq.com', 'wxapp.tc.qq.com', 'weixinf.tc.qq.com'].includes(u.hostname)) throw Error()
    u.hash = ''
    const secure = new URL(u.href); secure.protocol = 'https:'
    return u.protocol === 'http:' ? [secure.href, u.href] : [secure.href]
  } catch { throw new SkillError('sticker_url_rejected', '表情下载地址不是受支持的微信 CDN。') }
}
async function fetchSticker(href: string) {
  const response = await fetch(href, { signal: AbortSignal.timeout(15000), redirect: 'error' })
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > 8 * 1024 * 1024) throw Error()
  const chunks: Buffer[] = []; let size = 0
  for await (const chunk of response.body) { size += chunk.length; if (size > 8 * 1024 * 1024) { await response.body.cancel().catch(() => {}); throw Error() } chunks.push(Buffer.from(chunk)) }
  return Buffer.concat(chunks)
}

/** 一张表情的原图：先找账号文件夹里微信的表情缓存，没有再试 CDN；MD5 对得上才返回。root 是账号文件夹。 */
export async function resolveSticker(source: StickerSource, root: string, network = true) {
  if (!validMd5(source.md5)) throw new SkillError('invalid_input', '表情 MD5 无效。')
  const found = (bytes: Buffer) => ({ bytes, format: stickerFormat(bytes)!, md5: digest(bytes) })
  const bases = ['Persist', 'Thumb', 'Temp'].map(n => path.join(root, 'business', 'emoticon', n)), cache = path.join(root, 'cache')
  if (fs.existsSync(cache)) for (const month of fs.readdirSync(cache).filter(n => /^\d{4}-\d{2}$/.test(n))) bases.push(path.join(cache, month, 'Emoticon'))
  const inside = fs.realpathSync(root) + path.sep
  for (const base of bases) for (const hash of [source.md5, ...(source.alternateMd5 || [])].filter(validMd5))
    for (const folder of [base, path.join(base, hash.slice(0, 2))]) for (const suffix of ['', '.gif', '.png', '.webp', '.dat']) {
      const file = path.join(folder, hash.toLowerCase() + suffix), stat = fs.statSync(file, { throwIfNoEntry: false })
      if (!stat?.isFile() || stat.size > 8 * 1024 * 1024 || !fs.realpathSync(file).startsWith(inside)) continue
      const bytes = decodeSticker(fs.readFileSync(file), source); if (bytes) return found(bytes)
    }
  if (network) for (const url of source.urls || []) {
    let hrefs: string[] = []
    try { hrefs = stickerUrls(url) } catch {}
    for (const href of hrefs) try { const bytes = decodeSticker(await fetchSticker(href), source); if (bytes) return found(bytes) } catch {}
  }
  throw new SkillError('sticker_media_unavailable', explanations.sticker_media_unavailable)
}

/** 按 MD5 把收藏或商店里的一张表情存到 out 下新建的目录。 */
export async function downloadSticker(profile: Profile, md5: string, out: string, offline = false) {
  if (!validMd5(md5)) throw new SkillError('invalid_input', 'MD5 应为 32 位十六进制字符。')
  const source = (await stickerCatalog(profile, offline)).find(i => i.md5 === md5.toLowerCase())
  if (!source) throw new SkillError('sticker_not_found', explanations.sticker_not_found)
  const { saveMedia } = await import('./chat-media.ts')
  return saveMedia({ messageId: 'sticker:' + source.md5, profilePath: profile.root, resources: [{ kind: 'sticker', sticker: source }] }, out)
}
