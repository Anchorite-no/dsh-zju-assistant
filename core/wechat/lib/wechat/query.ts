import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { SkillError, failWith as fail } from '../config.ts'
import { wechatPid, openDatabases } from './database.ts'
import type { Profile } from './profile.ts'
import { decodeContent, timestamp, parseContent, groupNicknames, atUserIds, hashes, forwardRecord, textContent, mediaItems } from './message.ts'

// 本机微信聊天查询，只读。按操作只打开需要的库：contact（联系人、群）、session（会话）、message_N（消息分库）、
// media_N 和 hardlink（媒体）。每个库解密后在内存里只读打开，用完就关。

/** since、until 是 Unix 秒（含起点、不含终点）。 */
export interface Query {
  op: 'list' | 'contacts' | 'info' | 'members' | 'read' | 'search' | 'download'; limit: number
  chat?: string; query?: string; sender?: string; kind?: string; type?: string; since?: number; until?: number; cursor?: string; message?: string
  offline?: boolean; profile?: string; profilePath?: string
}

const SYSTEM_USERS = new Set(['filehelper', 'weixin', 'fmessage', 'newsapp', 'medianote', 'floatbottle', 'qqmail', 'qmessage', 'tmessage', 'qqsync', 'weibo',
  'brandsessionholder', 'notification_messages', 'notifymessage', 'service_officialaccounts', 'appbrandcustomerservicemsg'])

const isShard = (file: string) => /^message_\d+\.db$/.test(path.basename(file))
const lastWrite = (file: string) => Math.max(...[file, file + '-wal'].map(f => fs.statSync(f, { throwIfNoEntry: false })?.mtimeMs ?? 0))

/** 每种操作要打开的库，顺序固定：contact、session、消息分库、媒体库、hardlink。 */
export function databaseFiles(query: Query, storage: string): string[] {
  const op = query.op
  const inDir = (dir: string, pattern: RegExp) => fs.existsSync(path.join(storage, dir))
    ? fs.readdirSync(path.join(storage, dir)).filter(n => pattern.test(n)).sort().map(n => path.join(storage, dir, n)) : []
  const files = [path.join(storage, 'contact', 'contact.db')]
  if (['list', 'info', 'read', 'search', 'download'].includes(op)) files.push(path.join(storage, 'session', 'session.db'))
  if (['read', 'search', 'download'].includes(op)) {
    let shards = inDir('message', /^message_\d+\.db$/)
    if (!shards.length) throw fail('wechat_database_missing')
    // 每个分库各有密钥，微信内存里只有最近打开过的那几个的。给了起始时间时，最后写入（库文件或它的 WAL）比起点早两天以上的分库里
    // 不会有要的消息，不去读：免得一个久没动的旧库拖慢或拖垮最近的查询（包括插件的监控）。
    if (op !== 'download' && query.since !== undefined) {
      const from = query.since * 1000 - 2 * 86400000, recent = shards.filter(f => lastWrite(f) >= from)
      shards = recent.length ? recent : [shards.sort((a, b) => lastWrite(b) - lastWrite(a))[0]!]
    }
    files.push(...shards)
  }
  if (op === 'download') files.push(...inDir('message', /^media_\d+\.db$/))
  if (op === 'download' && fs.existsSync(path.join(storage, 'hardlink', 'hardlink.db'))) files.push(path.join(storage, 'hardlink', 'hardlink.db'))
  return files
}

/** 查询本机微信。同一进程里的查询排队执行（一个进程里接连查几次时复用解密好的库）。 */
let queue: Promise<unknown> = Promise.resolve()
export function queryChat(query: Query, profile: Profile): Promise<any> {
  const result = queue.then(() => queryOnce(query, profile))
  queue = result.catch(() => {})
  return result
}

/**
 * offline 时不碰微信进程，只用缓存的密钥。Windows 上消息分库的密钥取不到时跳过那个库（下载除外），
 * 结果带 partial: true 和 skippedShards，不把不全的结果说成完整的。
 */
async function queryOnce({ offline, ...query }: Query, profile: Profile) {
  const pid = offline ? 0 : wechatPid()
  query.profile = profile.name
  if (query.op === 'download') query.profilePath = profile.root
  const files = databaseFiles(query, profile.storage)
  // 不跟随指到账号目录外的链接。
  const storage = fs.realpathSync(profile.storage)
  if (files.some(f => !fs.existsSync(f) || !fs.realpathSync(f).startsWith(storage + path.sep))) throw fail('wechat_database_missing')
  try {
    const { entries, skipped } = await openDatabases(files, pid, { skippable: file => query.op !== 'download' && isShard(file) })
    const result = run(query, entries)
    return skipped ? { partial: true, skippedShards: skipped, ...result } : result
  } catch (error) { throw error instanceof SkillError ? error : fail('chat_schema_unsupported') }
}

// ---- SQLite 小工具 ----
const columns = (db: DatabaseSync, table: string) => new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map((r: any) => r.name as string))
const tables = (db: DatabaseSync) => new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r: any) => r.name as string))
function requireColumns(db: DatabaseSync, table: string, names: string[]) {
  const actual = columns(db, table)
  if (!names.every(n => actual.has(n))) throw fail('chat_schema_unsupported')
}
/** 64 位整数先按 BigInt 读，能安全表示的转回 number（服务器消息 ID 常超过 2^53）。 */
function* rows(db: DatabaseSync, sql: string, ...params: any[]): Generator<any> {
  const statement = db.prepare(sql)
  statement.setReadBigInts(true)
  for (const row of statement.iterate(...params) as Iterable<any>) {
    for (const key in row) if (typeof row[key] === 'bigint' && Number.isSafeInteger(Number(row[key]))) row[key] = Number(row[key])
    yield row
  }
}

// ---- 联系人 ----
function contact(row: any) {
  const id: string = row.username
  const kind = id.endsWith('@chatroom') ? 'group' : id.startsWith('gh_') || Number(row.verify_flag || 0) & 8 ? 'public' : SYSTEM_USERS.has(id) ? 'system' : 'personal'
  return { id, name: row.remark || row.nick_name || id, nickname: row.nick_name || '', remark: row.remark || '', alias: row.alias || '', kind } as Record<string, any>
}
const person = (id: string, contacts: Map<string, any>) => contacts.get(id) ?? contact({ username: id })
const matching = (item: any, text: string) =>
  ['id', 'name', 'nickname', 'remark', 'alias'].map(k => String(item[k] || '')).join('\n').toLowerCase().includes(text.toLowerCase())
const chatKinds = ['personal', 'group']

/** 名称或 ID → 唯一的个人或群聊：先精确匹配，再部分匹配。 */
function resolve(value: string, contacts: Map<string, any>, allowFilehelper = false) {
  let found: any[]
  if (contacts.has(value)) {
    if (value === 'filehelper' && allowFilehelper) return contacts.get(value)
    found = [contacts.get(value)]
  } else {
    const candidates = [...contacts.values()].filter(p => chatKinds.includes(p.kind))
    found = candidates.filter(p => [p.name, p.nickname, p.remark, p.alias].includes(value))
    if (!found.length) found = candidates.filter(p => matching(p, value))
  }
  if (!found.length) throw fail('chat_not_found')
  if (found.length > 1) throw fail('chat_ambiguous', { candidates: found.slice(0, 30).map(p => ({ id: p.id, name: p.name, kind: p.kind })), totalCandidates: found.length })
  if (!chatKinds.includes(found[0].kind)) throw fail('chat_kind_unsupported')
  return found[0]
}

// ---- 分页 ----
type Key = (number | string)[]
function compare(a: Key, b: Key): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (typeof a[i] !== typeof b[i] || !['number', 'string'].includes(typeof a[i])) throw fail('invalid_cursor')
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
  }
  return a.length - b.length
}
const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, sorted((value as any)[k])])) : value
/** 游标绑定查询条件：条件变了，旧游标就无效。 */
const scope = ({ cursor, limit, ...rest }: Query) => crypto.createHash('sha256').update(JSON.stringify(sorted(rest))).digest('hex').slice(0, 24)
function cursorAfter(query: Query): Key | null {
  if (!query.cursor) return null
  try {
    const value = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'))
    if (value.scope === scope(query) && Array.isArray(value.after)) return value.after
  } catch {}
  throw fail('invalid_cursor')
}
function page(query: Query, items: any[], key: (item: any) => Key, field: string, newestFirst = false) {
  const direction = newestFirst ? -1 : 1, after = cursorAfter(query)
  let ordered = [...items].sort((a, b) => direction * compare(key(a), key(b)))
  if (after) ordered = ordered.filter(item => direction * compare(key(item), after) > 0)
  const selected = ordered.slice(0, query.limit), more = ordered.length > selected.length
  return { ok: true, [field]: selected, hasMore: more,
    nextCursor: more ? Buffer.from(JSON.stringify({ scope: scope(query), after: key(selected.at(-1)) })).toString('base64url') : null, coverage: 'local_synced' } as Record<string, any>
}

// ---- 消息 ----
function message(row: any, chatId: string, names: Map<number, string>, nameSet: Set<string>, contacts: Map<string, any>, database: string, selfId: string | null) {
  const rawType = Number(row.local_type || 0)
  let sender = names.get(row.real_sender_id) ?? null
  let content = decodeContent(row.message_content) || decodeContent(row.compress_content)
  const split = chatId.endsWith('@chatroom') ? content.indexOf(':\n') : -1
  if (split >= 0 && nameSet.has(content.slice(0, split))) { sender = content.slice(0, split); content = content.slice(split + 2) }   // 群消息正文前的 "发送者:\n"
  const serverId = String(row.server_id || '0'), identity = serverId !== '0' ? serverId : database + ':' + row.local_id
  const result: any = { id: chatId + ':' + identity, chatId, chatName: person(chatId, contacts).name, localId: row.local_id, serverId, database,
    sender: sender ? { id: sender, name: person(sender, contacts).name } : null, isSelf: sender && selfId ? sender === selfId : null,
    sentAt: timestamp(row.create_time), rawType: String(rawType), text: null, contentStatus: 'metadata_only',
    _key: [Number(row.create_time), Number(row.sort_seq || 0), chatId, identity] }
  Object.assign(result, parseContent(rawType, content))
  const mentions = atUserIds(decodeContent(row.source))
  if (mentions.length) result.mentions = mentions
  if (result._media?.length) result._media[0].hashes.push(...hashes(row.packed_info_data))
  if (result.type === 'forward') result._record = forwardRecord(row.packed_info_data)
  return result
}

const isFile = (file: string) => { try { return fs.statSync(file).isFile() } catch { return false } }

/** 在 Rec 缓存（转发里的附件）、VoiceInfo（语音）和 hardlink 表（图片、视频、文件）里找一条消息的本地媒体。 */
export class MediaIndex {
  profile: string; chatId: string; resources: any[]
  constructor(profile: string, chatId: string, items: any[]) {
    this.profile = path.resolve(profile)
    this.chatId = chatId
    this.resources = items.map(item => ({ ...item, candidates: [] as string[] }))
    const folder = path.join(this.profile, 'msg', 'attach', crypto.createHash('md5').update(chatId).digest('hex'))
    for (const item of this.resources) {
      const category = ({ image: 'Img', video: 'V', file: 'F', voice: 'Voice' } as Record<string, string>)[item.kind]
      if (!category || !/^[a-f0-9]{16}$/.test(item.record || '') || !/^\d+(?:_\d+)*$/.test(item.index || '') || !fs.existsSync(folder)) continue
      for (const month of fs.readdirSync(folder)) {
        const rec = path.join(folder, month, 'Rec', item.record, category)
        const files = item.kind === 'file' ? [path.join(rec, item.index, path.basename(item.name))] : ['', '_h', '_t', '.mp4', '_t.jpg'].map(s => path.join(rec, item.index + s))
        item.candidates.push(...files.filter(isFile))
      }
    }
  }
  read(database: string, db: DatabaseSync) {
    if (database.startsWith('media_')) {
      const hasLocalId = columns(db, 'VoiceInfo').has('local_id')
      const voice = (field: string, value: unknown) => db.prepare(`SELECT voice_data FROM VoiceInfo v JOIN Name2Id n ON n.rowid=v.chat_name_id WHERE n.user_name=? AND v.${field}=? AND length(voice_data)>0 LIMIT 1`).get(this.chatId, value as any) as any
      for (const item of this.resources) {
        if (item.kind !== 'voice' || !item.serverId) continue
        const row = voice('svr_id', item.serverId) ?? (item.localId !== null && hasLocalId ? voice('local_id', item.localId) : undefined)
        if (!row) continue
        const data = Buffer.from(row.voice_data)
        if (item.data && !item.data.equals(data)) item.ambiguous = true
        item.data = data
      }
    } else if (database === 'hardlink.db') {
      const dirs = new Map(db.prepare('SELECT rowid, username FROM dir2id').all().map((r: any) => [r.rowid, r.username]))
      for (const item of this.resources) {
        if (!['image', 'video', 'file'].includes(item.kind)) continue
        for (const md5 of new Set<string>(item.hashes ?? [])) {
          for (const row of db.prepare(`SELECT file_name, dir1, dir2 FROM ${item.kind}_hardlink_info_v4 WHERE md5=?`).all(md5) as any[]) {
            const first = dirs.get(row.dir1) ?? '', second = dirs.get(row.dir2) ?? ''
            const folder = item.kind === 'image' ? path.join(this.profile, 'msg', 'attach', first, second, 'Img') : path.join(this.profile, 'msg', item.kind, first)
            const file = path.resolve(folder, row.file_name), relative = path.relative(this.profile, file)
            if (relative && relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative) && isFile(file)) item.candidates.push(file)
          }
        }
      }
    }
  }
  result() {
    return this.resources.map(item => {
      const thumbnail = (p: string) => path.parse(p).name.endsWith('_t') || (item.kind === 'video' && ['.jpg', '.png'].includes(path.extname(p).toLowerCase()))
      const rank = (p: string): Key => [Number(thumbnail(p)), Number(!path.parse(p).name.endsWith('_h')), p]
      const paths = [...new Set<string>(item.candidates)].sort((a, b) => compare(rank(a), rank(b)))
      const common = Object.fromEntries(['kind', 'name', 'size', 'durationMs', 'sticker'].filter(k => k in item).map(k => [k, item[k]]))
      if (item.kind === 'sticker' && item.sticker) return common
      if (item.ambiguous) return { ...common, status: 'voice_audio_ambiguous' }
      if (item.data) return { ...common, data: item.data, format: 'silk', variant: 'original' }
      if (paths.length) return { ...common, path: paths[0], variant: thumbnail(paths[0]) ? 'thumbnail' : 'original' }
      return { ...common, status: 'media_not_local' }
    })
  }
}

/** 去掉内部字段（以 _ 开头）。 */
const visible = (value: any): any => Array.isArray(value) ? value.map(visible)
  : value && typeof value === 'object' && !Buffer.isBuffer(value) ? Object.fromEntries(Object.entries(value).filter(([k]) => !k.startsWith('_')).map(([k, v]) => [k, visible(v)])) : value

function run(query: Query, databases: Iterable<[string, DatabaseSync]>) {
  const op = query.op, limit = query.limit
  const contacts = new Map<string, any>(), sessions = new Map<string, any>(), rooms = new Map<string, any>(), members = new Map<string, Set<string>>()
  const nicknames = new Map<string, Record<string, string>>()
  let found = new Map<string, any>(), media: MediaIndex | null = null, selected: any = null, senderFilter: string | null = null
  const after = cursorAfter(query)
  if (after && ['read', 'search'].includes(op) && !(after.length === 4 && Number.isInteger(after[0]) && Number.isInteger(after[1]) && typeof after[2] === 'string' && typeof after[3] === 'string'))
    throw fail('invalid_cursor')
  for (const [database, db] of databases) {
    if (database === 'contact.db') {
      requireColumns(db, 'contact', ['username', 'nick_name', 'remark', 'alias', 'verify_flag'])
      for (const row of rows(db, 'SELECT username, nick_name, remark, alias, verify_flag, description, is_in_chat_room FROM contact')) {
        const item = contact(row)
        item.description = row.description || ''
        if (item.kind === 'group') item.isInGroup = Boolean(row.is_in_chat_room)
        contacts.set(item.id, item)
      }
      if (['info', 'members', 'read', 'search', 'download'].includes(op) && columns(db, 'chat_room').has('ext_buffer'))
        for (const row of rows(db, 'SELECT username, ext_buffer FROM chat_room')) nicknames.set(row.username, groupNicknames(row.ext_buffer))
      if (op === 'info' || op === 'members') {
        // 成员表认不出来就报错；群主、公告各在一张表里，没有那张表（比如从没进过群）时只是不带这几项。
        for (const [table, names] of [['chatroom_member', ['room_id', 'member_id']], ['name2id', ['username']]] as const) requireColumns(db, table, [...names])
        const available = tables(db)
        if (available.has('chat_room')) for (const row of rows(db, 'SELECT username, owner FROM chat_room')) rooms.set(row.username, { ownerId: row.owner || null })
        if (available.has('chat_room_info_detail'))
          for (const row of rows(db, 'SELECT username_, announcement_, announcement_editor_, announcement_publish_time_ FROM chat_room_info_detail')) {
            if (!rooms.has(row.username_)) rooms.set(row.username_, {})
            Object.assign(rooms.get(row.username_), { announcement: row.announcement_ || null, announcementEditorId: row.announcement_editor_ || null, announcementAt: timestamp(row.announcement_publish_time_) })
          }
        for (const row of rows(db, 'SELECT room.username AS room, member.username AS member FROM chatroom_member m JOIN name2id room ON room.rowid=m.room_id JOIN name2id member ON member.rowid=m.member_id')) {
          if (!members.has(row.room)) members.set(row.room, new Set())
          members.get(row.room)!.add(row.member)
        }
      }
    } else if (database === 'session.db') {
      requireColumns(db, 'SessionTable', ['username', 'last_timestamp', 'unread_count', 'summary'])
      const titles = new Map(tables(db).has('SessionNoContactInfoTable') ? [...rows(db, 'SELECT username, session_title FROM SessionNoContactInfoTable')].map(r => [r.username, r.session_title]) : [])
      for (const row of rows(db, 'SELECT username, last_timestamp, unread_count, summary, is_hidden, last_msg_sender FROM SessionTable')) {
        const item = { ...person(row.username, contacts) }
        if (!contacts.has(item.id) && titles.get(item.id)) item.name = titles.get(item.id)
        if (!contacts.has(item.id)) contacts.set(item.id, item)
        sessions.set(item.id, { ...item, lastAt: timestamp(row.last_timestamp), unreadCount: row.unread_count, summary: row.summary || '', hidden: Boolean(row.is_hidden),
          lastSenderId: row.last_msg_sender || null, _time: row.last_timestamp || 0 })
      }
    } else if (/^message_\d+\.db$/.test(database)) {
      requireColumns(db, 'Name2Id', ['user_name'])
      const names = new Map<number, string>()
      for (const row of rows(db, 'SELECT rowid, user_name FROM Name2Id')) if (row.user_name) names.set(row.rowid, row.user_name)
      const nameSet = new Set(names.values())
      for (const name of nameSet) if (!contacts.has(name)) contacts.set(name, person(name, contacts))
      if (query.chat && !selected) selected = resolve(query.chat, contacts, true)   // 读、搜、导出可以指定文件传输助手
      if (query.sender && !senderFilter) senderFilter = resolve(query.sender, contacts).id
      const selfId = [...names.values()].find(n => query.profile === n || query.profile?.startsWith(n + '_')) ?? null
      const available = tables(db)
      for (const chatId of nameSet) {
        if (selected && chatId !== selected.id) continue
        const kind = person(chatId, contacts).kind
        if ((!selected && !chatKinds.includes(kind)) || (query.kind && kind !== query.kind)) continue
        const table = 'Msg_' + crypto.createHash('md5').update(chatId).digest('hex')
        if (!available.has(table)) continue
        requireColumns(db, table, ['local_id', 'server_id', 'local_type', 'sort_seq', 'real_sender_id', 'create_time', 'message_content'])
        const clauses: string[] = [], args: any[] = []
        if (query.message) {
          const identity = query.message.slice(query.message.indexOf(':') + 1)
          if (identity.includes(':')) {   // 没有服务器 ID 的消息：<分库>:<local_id>
            const [shard, localId] = identity.split(':')
            if (shard !== database) continue
            clauses.push('local_id = ?'); args.push(Number(localId))
          } else { clauses.push('server_id = ?'); args.push(identity) }
        }
        if (query.since !== undefined) { clauses.push('create_time >= ?'); args.push(query.since) }
        if (query.until !== undefined) { clauses.push('create_time < ?'); args.push(query.until) }
        if (after) { clauses.push('(create_time, sort_seq) <= (?, ?)'); args.push(after[0], after[1]) }
        if (senderFilter) {
          const ids = [...names].filter(([, n]) => n === senderFilter).map(([id]) => id)
          if (!ids.length) continue
          clauses.push(`real_sender_id IN (${ids.map(() => '?').join(',')})`); args.push(...ids)
        }
        const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : ''
        for (const row of rows(db, `SELECT * FROM "${table}"${where} ORDER BY create_time DESC, sort_seq DESC, local_id DESC`, ...args)) {
          const item = message(row, chatId, names, nameSet, contacts, database, selfId)
          if (query.message && item.id !== query.message) continue
          if (item.sender) {
            const nickname = nicknames.get(chatId)?.[item.sender.id]
            item.sender.groupNickname = nickname || null
            if (nickname) item.sender.name = nickname
          }
          if (after && compare(item._key, after) >= 0) continue
          if (query.type && item.type !== query.type) continue
          if (query.query && !textContent(item).toLowerCase().includes(query.query.toLowerCase())) continue
          const existing = found.get(item.id)
          if (!existing || compare(item._key, existing._key) > 0) found.set(item.id, item)
          if (found.size > limit + 1) found = new Map([...found.values()].sort((a, b) => compare(b._key, a._key)).slice(0, limit + 1).map(m => [m.id, m]))
          // 行按时间倒序：已经凑够一页且这一行比已有的都旧，后面的行就不用看了（同一时间的行仍然看完）。
          if (found.size > limit && compare([Number(row.create_time), Number(row.sort_seq || 0)], [...found.values()].map(m => m._key.slice(0, 2)).reduce((a, b) => compare(a, b) <= 0 ? a : b)) < 0) break
        }
      }
    } else if (database === 'hardlink.db' || /^media_\d+\.db$/.test(database)) {
      if (!media) {
        const target = found.get(query.message!)
        if (!target) throw fail('message_not_found')
        media = new MediaIndex(query.profilePath!, target.chatId, mediaItems(target))
      }
      media.read(database, db)
    }
  }
  if (!contacts.size) throw fail('chat_schema_unsupported')
  let result: Record<string, any>
  if (op === 'contacts' || op === 'list') {
    const values = [...(op === 'contacts' ? contacts : sessions).values()].filter(p => chatKinds.includes(p.kind) && (!query.kind || p.kind === query.kind) && matching(p, query.query ?? ''))
    result = op === 'list' ? page(query, values, p => [p._time, p.id], 'chats', true) : page(query, values, p => [p.name.toLowerCase(), p.id], 'contacts')
  } else if (op === 'info' || op === 'members') {
    selected = resolve(query.chat!, contacts, op === 'info')
    const detail = { ...(sessions.get(selected.id) ?? selected) }
    if (selected.kind === 'group') Object.assign(detail, rooms.get(selected.id) ?? {}, { memberCount: members.get(selected.id)?.size ?? 0 })
    if (op === 'info') result = { ok: true, chat: detail, coverage: 'local_synced' }
    else {
      if (selected.kind !== 'group') throw fail('chat_not_group')
      const values = [...(members.get(selected.id) ?? [])].map(id => {
        const nickname = nicknames.get(selected.id)?.[id]
        return { ...person(id, contacts), isOwner: id === detail.ownerId, groupNickname: nickname || null, nameSource: nickname ? 'group' : 'contact', ...(nickname ? { name: nickname } : {}) }
      }).filter(p => matching(p, query.query ?? ''))
      result = page(query, values, p => [p.name.toLowerCase(), p.id], 'members')
      result.chat = detail
    }
  } else if (op === 'download') {
    const target = found.get(query.message!)
    if (!target) throw fail('message_not_found')
    const resources = (media ?? new MediaIndex(query.profilePath!, target.chatId, mediaItems(target))).result()
    if (!resources.length) throw fail('message_has_no_media')
    result = { ok: true, messageId: query.message, profilePath: query.profilePath, resources }
  } else {
    result = page(query, [...found.values()], m => m._key, 'messages', true)
    if (selected) result.chat = selected
    result.order = 'newest_first'
    result.searchScope = op === 'search' ? 'text_and_nested_content' : null
  }
  return visible(result)
}

export { run as runQuery }
