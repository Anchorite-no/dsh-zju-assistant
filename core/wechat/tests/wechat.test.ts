import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { openDatabase, openDatabases } from '../lib/wechat/database.ts'
import { decryptParallel, decryptRange } from '../lib/wechat/pages.ts'
import { decodeImage } from '../lib/wechat/image.ts'
import { runQuery, MediaIndex, databaseFiles, type Query } from '../lib/wechat/query.ts'
import { parseContent, mediaItems, textContent, atUserIds, decodeContent, groupNicknames } from '../lib/wechat/message.ts'
import { readerQuery } from '../lib/chat.ts'
import { md5, temporary, plainDatabase, encryptPage, encrypt, cacheKey, schema } from './helpers.ts'

const windows = { skip: process.platform !== 'win32' }

test('SQLCipher pages decrypt in memory with the right key; wrong keys and modified pages are rejected', t => {
  const directory = temporary(t, 'weixin-db-')
  const key = crypto.randomBytes(32), salt = crypto.randomBytes(16)
  const plain = plainDatabase(db => { db.exec('CREATE TABLE t(x TEXT)'); db.prepare('INSERT INTO t VALUES (?)').run('中文'.repeat(3000)) })
  assert.ok(plain.length > 4096, 'several pages')
  const file = path.join(directory, '数据 库', 'contact.db')
  fs.mkdirSync(path.dirname(file)); fs.writeFileSync(file, encrypt(plain, key, salt))
  const before = fs.readFileSync(file)
  const db = openDatabase(file, key)
  assert.equal((db.prepare('SELECT x FROM t').get() as any).x, '中文'.repeat(3000))
  assert.throws(() => db.exec('DELETE FROM t'), 'opened read-only')
  db.close()
  assert.ok(fs.readFileSync(file).equals(before), 'the database file is left as it was')
  assert.throws(() => openDatabase(file, crypto.randomBytes(32)), { status: 'snapshot_failed' })
  const tampered = fs.readFileSync(file); tampered[5000] ^= 1
  const modified = path.join(directory, 'modified.db'); fs.writeFileSync(modified, tampered)
  assert.throws(() => openDatabase(modified, key), { status: 'snapshot_failed' }, 'a modified page fails authentication')
})

test('Windows caches keys with DPAPI, bound to the database path and salt', windows, async t => {
  const directory = temporary(t, 'weixin-cache-'), localAppData = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = directory
  t.after(() => { process.env.LOCALAPPDATA = localAppData })
  const key = crypto.randomBytes(32)
  const file = path.join(directory, 'contact.db')
  fs.writeFileSync(file, encrypt(plainDatabase(db => db.exec("CREATE TABLE t(x TEXT); INSERT INTO t VALUES ('ok')")), key, crypto.randomBytes(16)))
  const read = async (target: string) => { for (const [, db] of (await openDatabases([target], 0)).entries) return (db.prepare('SELECT x FROM t').get() as any).x }
  await assert.rejects(read(file), { status: 'wechat_offline_key_unavailable' })
  const cache = cacheKey(file, key)
  assert.ok(!fs.readFileSync(cache).includes(key), 'the cached key is not stored in plain text')
  assert.equal(await read(file), 'ok')
  const moved = path.join(directory, 'moved.db'); fs.copyFileSync(file, moved)
  await assert.rejects(read(moved), { status: 'wechat_offline_key_unavailable' }, 'cache is bound to the database path')
  const blob = fs.readFileSync(cache); blob[blob.length - 1] ^= 1; fs.writeFileSync(cache, blob)
  await assert.rejects(read(file), { status: 'wechat_offline_key_unavailable' }, 'a modified cache entry is rejected')
})

test('a message shard without a key is skipped and counted; other databases and an all-skipped read still fail', windows, async t => {
  const directory = temporary(t, 'weixin-partial-'), localAppData = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = directory
  t.after(() => { process.env.LOCALAPPDATA = localAppData })
  const files = ['contact.db', 'message_0.db', 'message_1.db'].map(name => path.join(directory, name))
  const keys = files.map(file => {
    const key = crypto.randomBytes(32)
    fs.writeFileSync(file, encrypt(plainDatabase(db => db.exec(`CREATE TABLE t(x TEXT); INSERT INTO t VALUES ('${path.basename(file)}')`)), key, crypto.randomBytes(16)))
    return key
  })
  const shard = (file: string) => /^message_\d+\.db$/.test(path.basename(file))
  cacheKey(files[0]!, keys[0]!); cacheKey(files[1]!, keys[1]!)
  const opened = await openDatabases(files, 0, { skippable: shard })
  assert.equal(opened.skipped, 1)
  assert.deepEqual([...opened.entries].map(([name]) => name), ['contact.db', 'message_0.db'])
  await assert.rejects(openDatabases(files, 0), { status: 'wechat_offline_key_unavailable' }, 'downloads never skip')
  await assert.rejects(openDatabases([files[0]!, files[2]!], 0, { skippable: shard }), { status: 'wechat_offline_key_unavailable' }, 'no readable shard at all is an error')
  fs.rmSync(path.join(directory, 'weread-skill'), { recursive: true })
  cacheKey(files[1]!, keys[1]!)
  await assert.rejects(openDatabases(files, 0, { skippable: shard }), { status: 'wechat_offline_key_unavailable' }, 'contacts are never skipped')
})

test('large databases decrypt in parallel to the same bytes; a bad page fails the whole run', async () => {
  const key = crypto.randomBytes(32), salt = crypto.randomBytes(16)
  const plain = plainDatabase(db => { db.exec('CREATE TABLE t(x BLOB)'); db.prepare('INSERT INTO t VALUES (?)').run(crypto.randomBytes(9 << 20)) })
  const pages = plain.length / 4096
  assert.ok(pages > 2000)
  const encrypted = Buffer.from(new SharedArrayBuffer(plain.length)); encrypt(plain, key, salt).copy(encrypted)
  const macKey = crypto.pbkdf2Sync(key, salt.map(b => b ^ 0x3a), 2, 32, 'sha512')
  const single = Buffer.alloc(plain.length), parallel = Buffer.from(new SharedArrayBuffer(plain.length))
  assert.ok(decryptRange(encrypted, single, 2, pages, key, macKey))
  assert.ok(await decryptParallel(encrypted, parallel, 2, pages, key, macKey))
  assert.ok(parallel.equals(single))
  assert.ok(single.subarray(4096).equals(plain.subarray(4096)))
  encrypted[pages * 4096 - 100] ^= 1
  assert.equal(await decryptParallel(encrypted, parallel, 2, pages, key, macKey), false)
})

for (const little of [true, false])
  test(`committed WAL frames (${little ? 'little' : 'big'}-endian checksums) are applied incrementally; uncommitted and half-written frames are ignored`, t => {
    const directory = temporary(t, 'weixin-wal-')
    const key = crypto.randomBytes(32), salt = crypto.randomBytes(16)
    const before = plainDatabase(db => { db.exec('CREATE TABLE t(x TEXT)'); db.prepare('INSERT INTO t VALUES (?)').run('old') })
    const after = (() => { const db = new DatabaseSync(':memory:'); db.deserialize(before); db.exec("UPDATE t SET x='new'"); const v = Buffer.from(db.serialize()); db.close(); return v })()
    const file = path.join(directory, 'message_0.db')
    fs.writeFileSync(file, encrypt(before, key, salt))
    const read = (data: Buffer, i: number) => little ? data.readUInt32LE(i) : data.readUInt32BE(i)
    const checksum = (data: Buffer, sums: number[]) => {
      let [s0, s1] = sums as [number, number]
      for (let i = 0; i < data.length; i += 8) { s0 = (s0 + read(data, i) + s1) >>> 0; s1 = (s1 + read(data, i + 4) + s0) >>> 0 }
      return [s0, s1]
    }
    const header = Buffer.alloc(32)
    header.writeUInt32BE(little ? 0x377f0682 : 0x377f0683, 0); header.writeUInt32BE(3007000, 4); header.writeUInt32BE(4096, 8); header.writeUInt32BE(7, 16); header.writeUInt32BE(9, 20)
    let sums = checksum(header.subarray(0, 24), [0, 0]); header.writeUInt32BE(sums[0]!, 24); header.writeUInt32BE(sums[1]!, 28)
    const frame = (number: number, page: Buffer, commit: number) => {
      const head = Buffer.alloc(24); head.writeUInt32BE(number, 0); head.writeUInt32BE(commit, 4); head.writeUInt32BE(7, 8); head.writeUInt32BE(9, 12)
      const data = encryptPage(page, number, key, salt)
      sums = checksum(data, checksum(head.subarray(0, 8), sums)); head.writeUInt32BE(sums[0]!, 16); head.writeUInt32BE(sums[1]!, 20)
      return Buffer.concat([head, data])
    }
    const pages = after.length / 4096, changed = Array.from({ length: pages }, (_, i) => i + 1).filter(n => !after.subarray((n - 1) * 4096, n * 4096).equals(before.subarray((n - 1) * 4096, n * 4096)))
    const frames = changed.map((n, i) => frame(n, after.subarray((n - 1) * 4096, n * 4096), i === changed.length - 1 ? pages : 0))
    const uncommitted = frame(changed[0]!, before.subarray((changed[0]! - 1) * 4096, changed[0]! * 4096), 0)
    const value = () => { const db = openDatabase(file, key); try { return (db.prepare('SELECT x FROM t').get() as any).x } finally { db.close() } }
    assert.equal(value(), 'old')
    fs.writeFileSync(file + '-wal', Buffer.concat([header, ...frames]))
    assert.equal(value(), 'new', 'new commits are picked up by the cached mirror')
    fs.appendFileSync(file + '-wal', Buffer.concat([uncommitted, Buffer.alloc(1000, 7)]))
    assert.equal(value(), 'new', 'an uncommitted frame and a half-written tail are not applied')
  })

/** 合成的联系人、会话和两个消息分库，查询直接交给 runQuery，不经解密。 */
function chatFixture() {
  const open = (build: (db: DatabaseSync) => void) => { const db = new DatabaseSync(':memory:'); build(db); return db }
  const contact = open(schema.contact), session = open(schema.session)
  const shards = [open(schema.shard(['wxid_self', 'alice', 'g@chatroom', 'filehelper'])), open(schema.shard(['alice', 'g@chatroom', 'wxid_self']))]
  const add = (index: number, local: number, server: bigint, when: number, text: string, options: { kind?: number; sender?: string; room?: string; compressed?: boolean } = {}) =>
    schema.message(shards[index]!, local, server, when, options.compressed ? zlib.zstdCompressSync(Buffer.from(text)) : text, options)
  add(0, 1, 900000000000000001n, 100, 'alice:\n旧消息')
  add(0, 2, 900000000000000002n, 200, "中文关键字 100%_'")
  add(1, 1, 900000000000000003n, 200, '中文关键字 新消息', { compressed: true, sender: 'wxid_self' })
  add(1, 2, 900000000000000004n, 300, '<msg><appmsg><type>57</type><title>引用回复关键字</title></appmsg></msg>', { kind: 49 + 57 * 2 ** 32 })
  add(1, 3, 900000000000000005n, 400, '<msg><img aeskey="must-not-return"/></msg>', { kind: 3 })
  add(1, 4, 900000000000000002n, 200, "中文关键字 100%_'")   // 同一条消息出现在两个分库
  add(0, 3, 999n, 250, '个人消息', { room: 'alice' })
  add(0, 4, 12345n, 260, '文件传输助手里的消息', { sender: 'wxid_self', room: 'filehelper' })
  return (op: Query['op'], extra: Partial<Query> = {}): any => {
    const databases: [string, DatabaseSync][] = [['contact.db', contact]]
    if (['list', 'info', 'read', 'search'].includes(op)) databases.push(['session.db', session])
    if (['read', 'search'].includes(op)) shards.forEach((db, i) => databases.push([`message_${i}.db`, db]))
    return runQuery({ op, limit: 50, profile: 'wxid_self_abcd', ...extra }, databases)
  }
}

test('chat queries join contacts, groups and shards; filter compressed text; page with bound cursors', () => {
  const run = chatFixture()
  assert.equal(run('contacts').contacts.length, 4)
  assert.ok(run('contacts').contacts.every((p: any) => p.kind !== 'public'), 'official accounts are not chats')
  assert.deepEqual(run('list').chats.map((c: any) => c.kind), ['group', 'personal'])
  assert.match(run('list').chats[0].lastAt, /\+08:00$/, 'times are Beijing time')
  assert.throws(() => run('info', { chat: '同名' }), { status: 'chat_ambiguous' })
  assert.equal(run('info', { chat: 'g@chatroom' }).chat.announcement, '公告')
  assert.equal(run('info', { chat: 'g@chatroom' }).chat.ownerId, 'alice')
  const members = run('members', { chat: 'g@chatroom' }).members
  assert.equal(members.length, 3)
  assert.deepEqual(members.filter((p: any) => p.isOwner).map((p: any) => p.id), ['alice'])
  assert.equal(members.find((p: any) => p.id === 'alice').groupNickname, '群名')
  assert.equal(members.find((p: any) => p.id === 'alice').nameSource, 'group')
  assert.throws(() => run('members', { chat: 'alice' }), { status: 'chat_not_group' })

  const first = run('read', { chat: 'g@chatroom', limit: 2 })
  const second = run('read', { chat: 'g@chatroom', limit: 2, cursor: first.nextCursor })
  const third = run('read', { chat: 'g@chatroom', limit: 2, cursor: second.nextCursor })
  const all = [...first.messages, ...second.messages, ...third.messages]
  assert.equal(new Set(all.map(m => m.id)).size, 5); assert.equal(all.length, 5)
  assert.equal(third.hasMore, false)
  assert.equal(all[0].type, 'image'); assert.equal(all[0].contentStatus, 'parsed')
  assert.ok(!JSON.stringify(all).includes('must-not-return'), 'attachment keys are not returned')
  assert.equal(all[1].type, 'quote')
  assert.equal(all.at(-1).text, '旧消息')
  assert.equal(all.at(-1).sender.name, '群名')
  assert.equal(all.at(-1).sender.groupNickname, '群名')
  assert.equal(all.at(-1).chatName, '测试群')
  assert.equal(all.find(m => m.text === '中文关键字 新消息').isSelf, true)
  assert.equal(all.find(m => m.text === "中文关键字 100%_'").serverId, '900000000000000002', '64-bit IDs stay exact')
  assert.equal(run('read', { chat: 'g@chatroom', since: 200, until: 300 }).messages.length, 2)
  assert.equal(run('read', { chat: 'g@chatroom', sender: 'wxid_self' }).messages.length, 1)
  assert.equal(run('search', { query: '关键字' }).messages.length, 3)
  assert.equal(run('search', { query: "100%_'" }).messages.length, 1)
  assert.equal(run('search', { chat: 'g@chatroom', query: "' OR 1=1 --" }).messages.length, 0, 'search is literal')
  assert.equal(run('search', { query: '个人消息', kind: 'group' }).messages.length, 0)
  assert.equal(run('search', { query: '中文关键字', type: 'text' }).messages[0].type, 'text')
  assert.equal(run('read', { chat: 'alice' }).messages[0].text, '个人消息')
  assert.equal(run('info', { chat: 'filehelper' }).chat.id, 'filehelper')
  const own = run('read', { chat: 'filehelper' }).messages[0]
  assert.equal(own.chatId, 'filehelper'); assert.equal(own.isSelf, true); assert.equal(own.serverId, '12345')
  assert.equal(run('search', { query: '文件传输助手里的消息' }).messages.length, 0, 'cross-chat search covers personal and group chats only')
  assert.throws(() => run('read', { chat: 'alice', cursor: first.nextCursor }), { status: 'invalid_cursor' }, 'a cursor is bound to its query')
})

test('page boundaries consume every row with the same time and sequence, whatever their local ids', () => {
  const contact = new DatabaseSync(':memory:'); schema.contact(contact)
  const shard = new DatabaseSync(':memory:'); schema.shard(['alice', 'g@chatroom'])(shard)
  for (const [local, server] of [[9, 3n], [2, 1n], [5, 2n], [1, 9n]] as const) schema.message(shard, local, server, 500, '同一秒 ' + server, { seq: 7 })
  const run = (cursor?: string): any => runQuery({ op: 'read', chat: 'g@chatroom', limit: 2, profile: 'wxid_self', ...(cursor ? { cursor } : {}) }, [['contact.db', contact], ['message_0.db', shard]])
  const ids: string[] = []
  let page = run()
  for (;;) { ids.push(...page.messages.map((m: any) => m.serverId)); if (!page.hasMore) break; page = run(page.nextCursor) }
  assert.deepEqual(ids.sort(), ['1', '2', '3', '9'])
})

test('message content: mentions, stickers, files, quotes, links and nested forwards', () => {
  assert.deepEqual(atUserIds(decodeContent(zlib.zstdCompressSync(Buffer.from('<msgsource><atuserlist><![CDATA[wxid_self,alice]]></atuserlist></msgsource>')))), ['alice', 'wxid_self'])
  assert.equal(parseContent(49 + 8 * 2 ** 32, `<msg><appmsg><type>8</type><appattach><emoticonmd5>${'a'.repeat(32)}</emoticonmd5><totallen>123</totallen></appattach></appmsg></msg>`).media.md5, 'a'.repeat(32))
  const file = parseContent(49 + 6 * 2 ** 32, `<msg><appmsg><type>6</type><title>测试.bin</title><appattach><md5>${'b'.repeat(32)}</md5><totallen>456</totallen></appattach></appmsg></msg>`)
  assert.equal(file.file.md5, 'b'.repeat(32)); assert.equal(file.file.size, 456)
  const quote = parseContent(49 + 57 * 2 ** 32, '<msg><appmsg><type>57</type><title>回复</title><refermsg><type>1</type><content>被引用内容</content><svrid>900000000000000099</svrid><displayname>名字</displayname></refermsg></appmsg></msg>')
  assert.equal(quote.reference.text, '被引用内容'); assert.equal(quote.reference.serverId, '900000000000000099')
  assert.match(textContent(quote), /被引用内容/)
  const link = parseContent(49, '<msg><appmsg><type>5</type><title>链接</title><url>https://example.org/?a=1&amp;b=2</url></appmsg></msg>')
  assert.equal(link.type, 'link'); assert.equal(link.url, 'https://example.org/?a=1&b=2')
  const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  const record = `<recordinfo><datalist><dataitem datatype="1"><datadesc>转发正文</datadesc><sourcename>甲</sourcename></dataitem><dataitem datatype="8"><datatitle>文件.txt</datatitle><fullmd5>${'a'.repeat(32)}</fullmd5><datasize>4</datasize></dataitem></datalist></recordinfo>`
  const forward = parseContent(49, `<msg><appmsg><type>19</type><recorditem>${escape(record)}</recorditem></appmsg></msg>`)
  assert.equal(forward.items.length, 2); assert.ok(textContent(forward).includes('转发正文'))
  assert.deepEqual(mediaItems(forward)[0].hashes, ['a'.repeat(32)])
  const nested = parseContent(49, `<msg><appmsg><type>19</type><recorditem>${escape(`<recordinfo><datalist><dataitem datatype="17"><recordxml>${record}</recordxml></dataitem></datalist></recordinfo>`)}</recorditem></appmsg></msg>`)
  assert.equal(nested.items[0].items.length, 2)
  assert.equal(parseContent(3, '<msg><img></msg>').contentStatus, 'metadata_only', 'malformed XML is not parsed')
  // 微信自己写出的几种不合规 XML 照常读：根元素里的 XML 声明、裸 &、根元素后面的尾巴。
  const declared = parseContent(49, `<msg><?xml version="1.0"?><appmsg><type>19</type><title>群聊的聊天记录</title><recorditem>${escape(record)}</recorditem></appmsg></msg>`)
  assert.equal(declared.contentStatus, 'parsed'); assert.equal(declared.title, '群聊的聊天记录'); assert.equal(declared.items.length, 2)
  const ampersand = parseContent(49, '<msg><appmsg><type>57</type><title>A & B &nbsp; &#65; &constructor;</title><refermsg><type>1</type><content>原文</content></refermsg></appmsg></msg>')
  assert.equal(ampersand.text, 'A & B &nbsp; A &constructor;')
  assert.equal(parseContent(49, '<msg><appmsg><type>5</type><title>链接</title></appmsg></msg>\n尾巴</x>').title, '链接')
  assert.equal(parseContent(10000, '撤回了一条消息 <a href="x">重新编辑</a>').text, '撤回了一条消息 <a href="x">重新编辑</a>', 'text before any element is plain text')
  assert.equal(parseContent(10000, '<sysmsg type="revokemsg"><revokemsg><replacemsg><![CDATA["甲" 撤回了一条消息]]></replacemsg></revokemsg></sysmsg>').revoked, true)
  assert.throws(() => groupNicknames(Buffer.from([10, 255])))
})

test('local media is found through hardlink rows and forward caches, never outside the profile', t => {
  const profile = temporary(t, 'weixin-media-')
  const record = `<recordinfo><datalist><dataitem datatype="8"><datatitle>文件.txt</datatitle><fullmd5>${'a'.repeat(32)}</fullmd5></dataitem></datalist></recordinfo>`
  const forward = parseContent(49, `<msg><appmsg><type>19</type><recorditem>${record.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</recorditem></appmsg></msg>`)
  fs.mkdirSync(path.join(profile, 'msg', 'file', '2026-10'), { recursive: true })
  fs.writeFileSync(path.join(profile, 'msg', 'file', '2026-10', '文件.txt'), 'test')
  const links = new DatabaseSync(':memory:')
  links.exec("CREATE TABLE dir2id(username TEXT); CREATE TABLE file_hardlink_info_v4(md5 TEXT, file_name TEXT, dir1 INTEGER, dir2 INTEGER); INSERT INTO dir2id VALUES ('2026-10')")
  links.prepare("INSERT INTO file_hardlink_info_v4 VALUES (?, '文件.txt', 1, 0)").run('a'.repeat(32))
  const index = new MediaIndex(profile, 'g@chatroom', mediaItems(forward))
  index.read('hardlink.db', links)
  assert.equal(fs.readFileSync((index.result()[0] as any).path, 'utf8'), 'test')
  links.exec("UPDATE file_hardlink_info_v4 SET file_name='../../../../outside.txt'")
  const outside = new MediaIndex(profile, 'g@chatroom', mediaItems(forward))
  outside.read('hardlink.db', links)
  assert.equal((outside.result()[0] as any).status, 'media_not_local')
  const rec = path.join(profile, 'msg', 'attach', md5('g@chatroom'), '2026-10', 'Rec', 'a'.repeat(16), 'F', '0_1')
  fs.mkdirSync(rec, { recursive: true }); fs.writeFileSync(path.join(rec, '转发.txt'), 'forwarded file')
  const cached = new MediaIndex(profile, 'g@chatroom', [{ kind: 'file', name: '转发.txt', record: 'a'.repeat(16), index: '0_1', hashes: [] }])
  assert.equal(fs.readFileSync((cached.result()[0] as any).path, 'utf8'), 'forwarded file')
})

test('image caches: padded AES head, plain middle and XOR tail are restored without reading a process', t => {
  const directory = temporary(t, 'weixin-image-')
  const plain = Buffer.alloc(2000, 17); plain.set([255, 216, 255, 224]); plain.set([255, 217], 1998)
  const header = Buffer.alloc(15); header.set([7, 8, 86, 49, 8, 7]); header.writeUInt32LE(1024, 6); header.writeUInt32LE(100, 10)
  const cipher = crypto.createCipheriv('aes-128-ecb', Buffer.from('cfcd208495d565ef'), null)
  const file = path.join(directory, 'v1.dat')
  fs.writeFileSync(file, Buffer.concat([header, cipher.update(plain.subarray(0, 1024)), cipher.final(), plain.subarray(1024, 1900), Buffer.from(plain.subarray(1900).map(b => b ^ 93))]))
  assert.deepEqual(decodeImage(file, directory), { bytes: plain, format: 'jpg' })
  const old = path.join(directory, 'old.dat')
  fs.writeFileSync(old, Buffer.from(plain.map(b => b ^ 0x5a)))
  assert.deepEqual(decodeImage(old, directory), { bytes: plain, format: 'jpg' })
})

test('each operation opens only the databases it needs; with a start time, shards idle for days are left out', t => {
  const storage = temporary(t, 'weixin-storage-')
  for (const name of ['contact/contact.db', 'session/session.db', 'message/message_0.db', 'message/message_1.db', 'message/message_2.db', 'message/message_2.db-wal', 'message/media_0.db', 'message/biz_message_0.db', 'hardlink/hardlink.db']) {
    fs.mkdirSync(path.dirname(path.join(storage, name)), { recursive: true }); fs.writeFileSync(path.join(storage, name), '')
  }
  const now = Date.now() / 1000, old = new Date((now - 10 * 86400) * 1000)
  for (const name of ['message_0.db', 'message_1.db', 'message_2.db']) fs.utimesSync(path.join(storage, 'message', name), old, old)
  const recent = new Date((now - 3600) * 1000)
  fs.utimesSync(path.join(storage, 'message', 'message_1.db'), recent, recent)
  const names = (op: Query['op'], extra: Partial<Query> = {}) => databaseFiles({ op, limit: 1, ...extra }, storage).map(f => path.basename(f))
  assert.deepEqual(names('contacts'), ['contact.db'])
  assert.deepEqual(names('members'), ['contact.db'])
  assert.deepEqual(names('list'), ['contact.db', 'session.db'])
  assert.deepEqual(names('read'), ['contact.db', 'session.db', 'message_0.db', 'message_1.db', 'message_2.db'])
  assert.deepEqual(names('read', { since: Math.floor(now - 86400) }), ['contact.db', 'session.db', 'message_1.db', 'message_2.db'], 'a fresh WAL counts as a recent write')
  assert.deepEqual(names('download'), ['contact.db', 'session.db', 'message_0.db', 'message_1.db', 'message_2.db', 'media_0.db', 'hardlink.db'])
  assert.deepEqual(names('download', { since: Math.floor(now) }).filter(n => n.startsWith('message_')).length, 3, 'downloads look in every shard')
})

test('command-line times become whole seconds that keep inclusive starts and exclusive ends', () => {
  const query = readerQuery({ op: 'read', limit: 5, chat: 'g@chatroom', since: 1000500, until: 2000000, offline: true })
  assert.deepEqual(query, { op: 'read', limit: 5, chat: 'g@chatroom', since: 1001, until: 2000, offline: true })
  assert.equal(Object.hasOwn(readerQuery({ op: 'list', limit: 1 } as any), 'since'), false)
})

test('the macOS reader authenticates candidate keys and refuses processes other than WeChat', { skip: process.platform !== 'darwin' }, t => {
  const directory = temporary(t, 'weixin-macos-')
  const reader = path.join(directory, 'reader')
  execFileSync('/usr/bin/clang', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', fileURLToPath(new URL('../scripts/macos/memory.c', import.meta.url)), '-o', reader])
  const key = crypto.randomBytes(32), page = encryptPage(plainDatabase(() => {}).subarray(0, 4096), 1, key, crypto.randomBytes(16))
  const count = Buffer.alloc(4); count.writeUInt32LE(1)
  const result = spawnSync(reader, [String(process.pid)], { input: Buffer.concat([Buffer.from('WRK1'), count, page]) })
  assert.notEqual(result.status, 0)
  assert.equal(result.stdout.length, 0)
  assert.equal(JSON.parse(result.stderr.toString()).error, 'wechat_not_running')
})
