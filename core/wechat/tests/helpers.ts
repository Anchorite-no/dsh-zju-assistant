import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { protect } from '../lib/wechat/win32.ts'

// 测试只用合成数据：照微信 4.x 的 SQLCipher 4 页格式加密自己造的库。
export const md5 = (text: string) => crypto.createHash('md5').update(text).digest('hex')
export const temporary = (t: any, prefix: string) => {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

/** 明文 SQLite 库：每页预留 80 字节（16 字节 IV + 64 字节 HMAC），和微信的 SQLCipher 库一致。 */
export function plainDatabase(build: (db: DatabaseSync) => void): Buffer {
  const seed = new DatabaseSync(':memory:')
  seed.exec('PRAGMA user_version=1')
  const head = Buffer.from(seed.serialize()); seed.close()
  head[20] = 80; head.writeUInt16BE(4016, 105)   // 预留字节数；空的第 1 页内容区从可用区末尾开始
  const db = new DatabaseSync(':memory:')
  db.deserialize(head); build(db)
  const plain = Buffer.from(db.serialize()); db.close()
  return plain
}
export function encryptPage(plain: Buffer, number: number, key: Buffer, salt: Buffer): Buffer {
  const skip = number === 1 ? 16 : 0, iv = crypto.randomBytes(16)
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv).setAutoPadding(false)
  const body = Buffer.concat([cipher.update(plain.subarray(skip, 4016)), cipher.final(), iv])
  const macKey = crypto.pbkdf2Sync(key, salt.map(b => b ^ 0x3a), 2, 32, 'sha512'), pageNumber = Buffer.alloc(4)
  pageNumber.writeUInt32LE(number)
  return Buffer.concat([number === 1 ? salt : Buffer.alloc(0), body, crypto.createHmac('sha512', macKey).update(body).update(pageNumber).digest()])
}
export const encrypt = (plain: Buffer, key: Buffer, salt: Buffer) =>
  Buffer.concat(Array.from({ length: plain.length / 4096 }, (_, i) => encryptPage(plain.subarray(i * 4096, (i + 1) * 4096), i + 1, key, salt)))

/** 造一个加密库写到 file，返回它的密钥。 */
export function encryptedDatabase(file: string, build: (db: DatabaseSync) => void) {
  const key = crypto.randomBytes(32)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, encrypt(plainDatabase(build), key, crypto.randomBytes(16)))
  return key
}

/** 把 key 按读取器的缓存格式存进 LOCALAPPDATA/weread-skill/chat-keys（DPAPI，仅 Windows）。 */
export function cacheKey(file: string, key: Buffer) {
  const entropy = crypto.createHash('sha256').update(Buffer.concat([Buffer.from(path.resolve(file).toUpperCase()), fs.readFileSync(file).subarray(0, 16)])).digest()
  const directory = path.join(process.env.LOCALAPPDATA!, 'weread-skill', 'chat-keys')
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(directory, entropy.toString('hex') + '.bin'), protect(key, entropy)!)
  return path.join(directory, entropy.toString('hex') + '.bin')
}

/** 一个微信账号的几张表：联系人、群、会话，和两个消息分库。 */
export const schema = {
  contact(db: DatabaseSync) {
    db.exec(`CREATE TABLE contact(username TEXT, nick_name TEXT, remark TEXT, alias TEXT, verify_flag INTEGER, description TEXT, is_in_chat_room INTEGER);
      CREATE TABLE name2id(username TEXT); CREATE TABLE chat_room(username TEXT, owner TEXT, ext_buffer BLOB);
      CREATE TABLE chat_room_info_detail(username_ TEXT, announcement_ TEXT, announcement_editor_ TEXT, announcement_publish_time_ INTEGER);
      CREATE TABLE chatroom_member(room_id INTEGER, member_id INTEGER);`)
    for (const [name, nick, flag] of [['wxid_self', '我', 0], ['alice', '同名', 0], ['bob', '同名', 0], ['g@chatroom', '测试群', 0], ['gh_test', '公众号', 8], ['filehelper', '文件传输助手', 0]] as const) {
      db.prepare('INSERT INTO contact VALUES (?,?,?,?,?,?,?)').run(name, nick, '', '', flag, '说明', 1)
      db.prepare('INSERT INTO name2id VALUES (?)').run(name)
    }
    const member = Buffer.concat([Buffer.from([0x0a, 5]), Buffer.from('alice'), Buffer.from([0x12, 6]), Buffer.from('群名')])
    db.prepare("INSERT INTO chat_room VALUES ('g@chatroom', 'alice', ?)").run(Buffer.concat([Buffer.from([0x0a, member.length]), member]))
    db.exec("INSERT INTO chat_room_info_detail VALUES ('g@chatroom', '公告', 'alice', 100); INSERT INTO chatroom_member VALUES (4, 1), (4, 2), (4, 3)")
  },
  session(db: DatabaseSync) {
    db.exec('CREATE TABLE SessionTable(username TEXT, last_timestamp INTEGER, unread_count INTEGER, summary TEXT, is_hidden INTEGER, last_msg_sender TEXT)')
    for (const [name, time] of [['alice', 100], ['g@chatroom', 200], ['gh_test', 300]] as const) db.prepare("INSERT INTO SessionTable VALUES (?, ?, 1, '摘要', 0, 'alice')").run(name, time)
  },
  /** 消息分库：users 是 Name2Id 里的人，每个会话一张 Msg_<md5> 表。 */
  shard(users: string[]) {
    return (db: DatabaseSync) => {
      db.exec('CREATE TABLE Name2Id(user_name TEXT, is_session INTEGER)')
      for (const user of users) {
        db.prepare('INSERT INTO Name2Id VALUES (?, 1)').run(user)
        if (user !== 'wxid_self') db.exec(`CREATE TABLE Msg_${md5(user)}(local_id INTEGER, server_id INTEGER, local_type INTEGER, sort_seq INTEGER, real_sender_id INTEGER, create_time INTEGER, message_content BLOB, compress_content BLOB, packed_info_data BLOB, source BLOB)`)
      }
    }
  },
  /** 往分库的一个会话里加一条消息。 */
  message(db: DatabaseSync, local: number, server: bigint, when: number, text: string | Buffer, { kind = 1, sender = 'alice', room = 'g@chatroom', seq = when } = {}) {
    const senderId = (db.prepare('SELECT rowid FROM Name2Id WHERE user_name=?').get(sender) as any).rowid
    db.prepare(`INSERT INTO Msg_${md5(room)} VALUES (?,?,?,?,?,?,?,NULL,NULL,NULL)`).run(local, server, kind, seq, senderId, when, text)
  },
}
