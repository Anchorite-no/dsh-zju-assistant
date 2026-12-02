import zlib from 'node:zlib'
import { parseXml, find, findAll, findText, type XmlElement } from './xml.ts'

// 解析微信消息内容：XML 消息体、引用、合并转发，以及本地索引里的小段 protobuf。
const TYPES: Record<number, string> = { 1: 'text', 3: 'image', 34: 'voice', 42: 'contact', 43: 'video', 47: 'sticker', 48: 'location', 49: 'app', 50: 'call', 62: 'video', 10000: 'system', 10002: 'system' }
const APP_TYPES: Record<number, string> = { 1: 'text', 4: 'link', 5: 'link', 6: 'file', 8: 'sticker', 19: 'forward', 33: 'miniapp', 36: 'miniapp', 51: 'channel', 57: 'quote', 62: 'system', 2000: 'transfer', 2001: 'red_packet' }
const FORWARD_TYPES: Record<number, string> = { 1: 'text', 2: 'image', 3: 'voice', 4: 'video', 5: 'link', 6: 'location', 8: 'file', 17: 'forward' }

/** 数据库里的文本或 BLOB（可能 zstd 压缩）转成字符串。 */
export function decodeContent(value: unknown): string {
  if (typeof value === 'string') return value
  if (!(value instanceof Uint8Array)) return ''
  let bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0x28b52ffd) { try { bytes = zlib.zstdDecompressSync(bytes) } catch { return '' } }
  return bytes.toString('utf8')
}

/** 整数或整数字符串；其他情况为 null。 */
export function integer(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null
  if (typeof value === 'bigint') return Number(value)
  return typeof value === 'string' && /^\s*[+-]?\d+\s*$/.test(value) ? Number(value) : null
}

/** Unix 秒 → 北京时间 ISO 字符串。 */
export function timestamp(value: unknown): string | null {
  const seconds = integer(value)
  if (seconds === null || seconds <= 0 || seconds > 253402271999) return null
  return new Date(seconds * 1000 + 8 * 3600000).toISOString().replace(/\.\d{3}Z$/, '+08:00')
}

/** 最简 protobuf：返回 [字段号, 整数或字节] 列表。 */
export function protobuf(input: Uint8Array | null | undefined): [number, number | Buffer][] {
  const data = Buffer.from(input ?? []), fields: [number, number | Buffer][] = []
  let offset = 0
  const varint = () => {
    let value = 0
    for (let shift = 0; shift < 70; shift += 7) {
      if (offset >= data.length) throw new Error('truncated protobuf')
      const byte = data[offset++]
      value += (byte & 127) * 2 ** shift
      if (byte < 128) return value
    }
    throw new Error('invalid protobuf integer')
  }
  while (offset < data.length) {
    const tag = varint(), number = Math.floor(tag / 8), wire = tag % 8
    if (!number) throw new Error('invalid protobuf field')
    if (wire === 0) { fields.push([number, varint()]); continue }
    if (![1, 2, 5].includes(wire)) throw new Error('unsupported protobuf wire type')
    const size = wire === 2 ? varint() : wire === 1 ? 8 : 4
    if (offset + size > data.length) throw new Error('truncated protobuf field')
    fields.push([number, data.subarray(offset, offset += size)])
  }
  return fields
}
const bytesField = (fields: [number, number | Buffer][], number: number) => {
  const value = new Map(fields).get(number)
  return Buffer.isBuffer(value) ? value : Buffer.alloc(0)
}

/** chat_room.ext_buffer 里的群昵称：成员 ID → 群昵称。 */
export function groupNicknames(buffer: Uint8Array | null): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [number, value] of protobuf(buffer)) {
    if (number !== 1 || !Buffer.isBuffer(value)) continue
    const member = protobuf(value), id = new Map(member).get(1)
    if (Buffer.isBuffer(id)) result[id.toString('utf8')] = bytesField(member, 2).toString('utf8')
  }
  return result
}

/** 消息 source 里真正被 @ 的成员 ID。 */
export function atUserIds(source: string): string[] {
  if (source.length > 1 << 20) return []
  const root = parseXml(source)
  if (root?.tag !== 'msgsource') return []
  return [...new Set((findText(root, 'atuserlist') || '').split(',').filter(v => /^[A-Za-z0-9_@-]{1,128}$/.test(v)))].sort()
}

/** packed_info_data 里出现的 32 位 MD5，用来在 hardlink 库里找本地文件。 */
export const hashes = (buffer: Uint8Array | null) => [...Buffer.from(buffer ?? []).toString('latin1').matchAll(/(?<![a-f0-9])[a-f0-9]{32}(?![a-f0-9])/g)].map(m => m[0])

/** 合并转发记录里的条目 ID（packed_info_data 字段 9 → 字段 1），用来找 Rec 缓存目录。 */
export const forwardRecord = (packed: Uint8Array | null) => bytesField(protobuf(bytesField(protobuf(packed), 9)), 1).toString('latin1')

const attachment = (kind: string, name: string, md5: string | null | undefined, extra: Record<string, unknown> = {}) =>
  ({ kind, name, hashes: md5 ? [md5] : [], ...extra })

function forwarded(record: string | XmlElement | null, depth: number, prefix = ''): any[] {
  const root = typeof record === 'string' ? parseXml(record) : record
  return findAll(root, './datalist/dataitem').map((item, index) => {
    const resource = prefix + index, kind = FORWARD_TYPES[integer(item.attrs.datatype) ?? -1] ?? 'app'
    const entry: any = { type: kind, text: findText(item, 'datadesc') || null, title: findText(item, 'datatitle') || null,
      sender: { name: findText(item, 'sourcename') || '' }, sentAt: timestamp(findText(item, 'dataitemsource/srcMsgCreateTime')),
      serverId: findText(item, 'dataitemsource/fromnewmsgid') || findText(item, 'fromnewmsgid') }
    if (kind === 'forward' && depth < 12) entry.items = forwarded(find(item, 'recordxml/recordinfo') ?? parseXml(findText(item, 'recordxml')), depth + 1, resource + '_')
    else if (['image', 'voice', 'video', 'file'].includes(kind))
      entry._media = [attachment(kind, entry.title || '', findText(item, 'fullmd5'), { size: integer(findText(item, 'datasize')), format: findText(item, 'datafmt'), index: resource })]
    else if (kind === 'link') entry.url = findText(item, 'weburlitem/link') || findText(item, 'datadesc')
    return entry
  })
}

/** 按消息类型解析内容。rawType 的低 32 位是基本类型，49（应用消息）的高 32 位是子类型。 */
export function parseContent(rawType: number, content: string, depth = 0): any {
  const base = rawType % 2 ** 32
  let subtype = Math.floor(rawType / 2 ** 32), kind = base === 49 ? APP_TYPES[subtype] ?? 'app' : TYPES[base] ?? 'unknown'
  const result: any = { type: kind, text: null, contentStatus: 'metadata_only' }
  if (base === 1) return { type: 'text', text: content, contentStatus: content ? 'parsed' : 'empty_or_unreadable' }
  const root = parseXml(content)
  if (!root) {
    if (kind === 'system' && !content.trimStart().startsWith('<')) Object.assign(result, { text: content, contentStatus: 'parsed' })
    else if (kind === 'unknown') result.contentStatus = 'unsupported'
    return result
  }
  const app = root.tag === 'appmsg' ? root : find(root, './/appmsg')
  if (base === 49 && app) {
    subtype = integer(findText(app, 'type')) || subtype
    kind = APP_TYPES[subtype] ?? 'app'
    const text = (path: string) => findText(app, path)
    Object.assign(result, { type: kind, appType: subtype, title: text('title') || '', description: text('des') || '', contentStatus: 'parsed' })
    result.summary = result.title || result.description
    if (['link', 'miniapp', 'channel'].includes(kind)) result.url = text('url') || null
    if (kind === 'quote') {
      result.text = result.title
      const ref = find(app, 'refermsg')
      if (ref && depth < 12) result.reference = { ...parseContent(integer(findText(ref, 'type')) || 1, findText(ref, 'content') || '', depth + 1),
        serverId: findText(ref, 'svrid'), sender: { id: findText(ref, 'fromusr'), name: findText(ref, 'displayname') }, sentAt: timestamp(findText(ref, 'createtime')) }
    } else if (kind === 'forward') result.items = forwarded(text('recorditem') || '', depth)
    else if (kind === 'file') {
      result.file = { name: result.title, size: integer(text('appattach/totallen')), extension: text('appattach/fileext'), md5: text('appattach/md5') || text('md5') }
      result._media = [attachment(kind, result.title, result.file.md5, { size: result.file.size })]
    } else if (kind === 'sticker') {
      const md5 = text('appattach/emoticonmd5') || text('md5'), size = integer(text('appattach/totallen'))
      result.media = { md5, size }
      const encoded = text('appattach/emojiinfo')
      const fields = new Map<number, string>()
      if (encoded && encoded.length < 65536) try { for (const [field, value] of protobuf(Buffer.from(encoded, 'base64'))) if (Buffer.isBuffer(value)) fields.set(field, value.toString('utf8')) } catch {}
      const bound = fields.get(1)?.toLowerCase() === md5?.toLowerCase()
      result._media = [{ ...attachment(kind, '', md5, { size }), sticker: { md5,
        aesKey: bound ? fields.get(6) : text('appattach/aeskey'),
        urls: (bound ? [fields.get(2), fields.get(5), fields.get(8)] : [text('appattach/cdnattachurl')]).filter(Boolean),
        alternateMd5: bound && fields.get(9) ? [fields.get(9)] : [] } }]
    }
    else if (kind === 'miniapp') result.miniapp = { username: text('weappinfo/username'), appId: text('weappinfo/appid'), page: text('weappinfo/pagepath') }
    else if (kind === 'transfer' || kind === 'red_packet') result.payment = { amount: text('wcpayinfo/feedesc'), memo: text('wcpayinfo/pay_memo'), subtype: integer(text('wcpayinfo/paysubtype')) }
    else if (subtype === 62) {
      result.text = result.title || text('patinfo/template')
      const record = find(app, 'patinfo/records/record') || find(app, 'patinfo/record') || find(app, 'patinfo')
      if (record) result.pat = { actorId: findText(record, 'fromusername'), targetId: findText(record, 'tousername') || findText(record, 'pattedusername') }
    }
    else if (kind === 'text') result.text = result.title
    return result
  }
  const tag = ({ image: 'img', voice: 'voicemsg', video: 'videomsg', sticker: 'emoji', location: 'location' } as Record<string, string>)[kind]
  const element = tag ? find(root, './/' + tag) : null
  if (element) {
    const attrs = element.attrs, attr = (name: string) => attrs[name] ?? null
    if (kind === 'location') result.location = Object.fromEntries(['x', 'y', 'label', 'poiname', 'scale'].map(k => [k, attr(k)]))
    else {
      result.media = { md5: attr('md5') || attr('voicemd5'), size: integer(attr('length') || attr('len')),
        durationMs: kind === 'voice' ? integer(attr('voicelength')) : kind === 'video' ? (integer(attr('playlength')) || 0) * 1000 : null }
      result._media = [attachment(kind, '', result.media.md5, { size: result.media.size, durationMs: result.media.durationMs })]
      if (kind === 'sticker') {
        result.media.caption = attr('desc') || attr('caption') || null
        result._media[0].sticker = { md5: result.media.md5, caption: result.media.caption, aesKey: attr('aeskey'),
          urls: ['cdnurl', 'encrypturl', 'externurl'].map(attr).filter(Boolean), alternateMd5: ['externmd5', 'androidmd5'].map(attr).filter(Boolean) }
      }
    }
    result.contentStatus = 'parsed'
  } else if (kind === 'contact') {
    result.contact = Object.fromEntries(['username', 'nickname', 'alias', 'province', 'city', 'sex', 'signature'].map(k => [k, root.attrs[k] ?? null]))
    result.contentStatus = 'parsed'
  } else if (kind === 'system' || kind === 'call') {
    result.text = findText(root, './/replacemsg') || findText(root, './/content') || findText(root, './/VoIPBubbleMsg/msg')
    result.contentStatus = result.text ? 'parsed' : 'metadata_only'
    // 微信 4.x 撤回时把原消息那一行原地改成这条通知，服务器 ID 和发送时间都不变。
    if (kind === 'system' && root.tag === 'sysmsg' && root.attrs.type === 'revokemsg') result.revoked = true
    if (kind === 'system' && root.tag === 'sysmsg' && root.attrs.type === 'pat') {
      const pat = find(root, 'pat'); if (pat) result.pat = { actorId: findText(pat, 'fromusername'), targetId: findText(pat, 'pattedusername') || findText(pat, 'tousername') }
    }
  }
  return result
}

/** 搜索用的全部文字，包括引用和转发里的内容。 */
export function textContent(value: any): string {
  const parts = ['text', 'title', 'description', 'summary', 'url'].map(k => String(value[k] || ''))
  if (value.reference) parts.push(textContent(value.reference))
  for (const item of value.items ?? []) parts.push(textContent(item))
  return parts.join('\n')
}

/** 消息及其引用、转发里需要导出的附件。 */
export function mediaItems(value: any, record: string | null = null): any[] {
  record = value._record || record
  return [...(value._media ?? []).map((item: any) => ({ ...item, serverId: value.serverId ?? null, localId: value.localId ?? null, record })),
    ...(value.reference ? mediaItems(value.reference, record) : []), ...(value.items ?? []).flatMap((item: any) => mediaItems(item, record))]
}
