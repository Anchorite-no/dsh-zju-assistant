import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { SkillError, sha256, keyCacheDir, failWith as fail } from '../config.ts'
import { scanMemory, protect, unprotect, windowsPid, type ReadAt } from './win32.ts'
import { macosPid, macosKeys } from './macos.ts'
import { PAGE, decryptPage, decryptRange, decryptParallel } from './pages.ts'

// 微信 4.x 的 SQLCipher 4 数据库：4096 字节页，页尾 16 字节 IV + 64 字节 HMAC-SHA512，AES-256-CBC。
// 密钥只在内存里；解密后的库直接 deserialize 进 SQLite，不写明文文件。
// Windows 和 macOS 只是取密钥的方式不同：Windows 在本进程里扫微信内存并用 DPAPI 缓存，macOS 交给签名过的读取程序、不缓存。
const mac = () => process.platform === 'darwin'
const keyCache = keyCacheDir

/** 微信主进程的 PID；没有运行时为 0。 */
export function wechatPid(): number {
  if (mac()) return macosPid()
  if (process.platform === 'win32') return windowsPid()
  throw fail('unsupported_platform')
}

function readHeader(file: string): Buffer {
  const fd = fs.openSync(file, 'r'), page = Buffer.alloc(PAGE)
  try { if (fs.readSync(fd, page, 0, PAGE, 0) !== PAGE) throw fail('snapshot_failed') } finally { fs.closeSync(fd) }
  return page
}

/** 用第一页的 HMAC 验证密钥。 */
function verify(key: Buffer, page: Buffer): boolean {
  if (key.length !== 32) return false
  const macKey = crypto.pbkdf2Sync(key, page.subarray(0, 16).map(b => b ^ 0x3a), 2, 32, 'sha512')
  const mac = crypto.createHmac('sha512', macKey).update(page.subarray(16, 4032)).update(Buffer.from([1, 0, 0, 0])).digest()
  macKey.fill(0)
  return crypto.timingSafeEqual(mac, page.subarray(4032, PAGE))
}

const hexKey = (data: Buffer, start: number, length = 64) => {
  const text = data.toString('latin1', start, start + length)
  return text.length === length && /^[0-9a-fA-F]+$/.test(text) ? Buffer.from(text, 'hex') : null
}
const pointer = (data: Buffer, offset: number) => Number(data.readBigUInt64LE(offset))

/** 运行时把密钥写成 x'<64 位十六进制密钥><32 位十六进制盐>' 再异或保存。格式参考 https://github.com/TANGandXUE/wcdb-key-tool */
function keyFromBlob(blob: Buffer, salt: Buffer, page: Buffer): Buffer | null {
  const quoted = (b: Buffer) => b[0] === 120 && b[1] === 39 && b[98] === 39   // x'...'
  for (const suffix of [salt.toString('hex'), salt.toString('hex').toUpperCase()].map(s => Buffer.from(s))) {
    const mask = Buffer.alloc(32)
    for (let j = 66; j < 98; j++) mask[j % 32] = blob[j] ^ suffix[j - 66]
    const decoded = Buffer.from(blob.map((b, j) => b ^ mask[j % 32]))
    const key = quoted(decoded) ? hexKey(decoded, 2) : null
    if (key && verify(key, page)) return key
  }
  const mask = Buffer.from('d2c7442458020000004889442450488b450048844c2448488944254048584c24', 'hex')
  const decoded = Buffer.from(blob.map((b, j) => b ^ mask[j % mask.length]))
  const key = quoted(decoded) ? hexKey(decoded, 2) : null, embedded = quoted(decoded) ? hexKey(decoded, 66, 32) : null
  return key && embedded?.subarray(0, 16).equals(salt) && verify(key, page) ? key : null
}

/** 从 SQLCipher codec 结构体出发找密钥：先确认它引用的盐就是这个库的盐，再读它指向的密钥。 */
function keyFromCodec(readAt: ReadAt, address: number, salt: Buffer, page: Buffer): Buffer | null {
  const codec = readAt(address, 144)
  if (!codec) return null
  for (const saltOffset of [64, 72]) {
    if (!readAt(pointer(codec, saltOffset), 16)?.equals(salt)) continue
    for (const cipherOffset of [saltOffset + 32, saltOffset + 40]) {
      const cipher = readAt(pointer(codec, cipherOffset), 64)
      if (!cipher) continue
      if (codec.readInt32LE(32) === 99) {
        const blob = readAt(pointer(cipher, 32), 99)
        const key = blob && keyFromBlob(blob, salt, page)
        if (key) return key
      }
      for (let offset = 8; offset <= 56; offset += 8) {
        const key = readAt(pointer(cipher, offset), 32)
        if (key && verify(key, page)) return key
      }
    }
  }
  return null
}

/** 在微信进程内存里找这个库的密钥：SQLCipher codec 结构体，或盐附近的原始密钥和十六进制密钥。 */
function findKey(pid: number, page: Buffer): Buffer | null {
  const salt = page.subarray(0, 16), lower = Buffer.from(salt.toString('hex')), upper = Buffer.from(salt.toString('hex').toUpperCase())
  const signature = Buffer.alloc(28)
  ;[256000, 2, 16, 32, 16, 16, 4096].forEach((value, i) => signature.writeInt32LE(value, i * 4))   // codec 里的 KDF 迭代数、页大小等字段
  const seen = new Set<string>()
  let found: Buffer | null = null
  const attempt = (key: Buffer | null) => {
    if (!key) return false
    const id = crypto.createHash('sha256').update(key).digest('hex')
    if (seen.has(id)) return false
    seen.add(id)
    if (verify(key, page)) { found = Buffer.from(key); return true }
    return false
  }
  scanMemory(pid, { privateOnly: true, maxBytes: 768 << 20, maxSeconds: 50, overlap: 256 }, (chunk, base, readAt) => {
    for (let hit = chunk.indexOf(signature); hit >= 0; hit = chunk.indexOf(signature, hit + signature.length)) {
      const key = keyFromCodec(readAt, base + hit - 4, salt, page)
      if (key) { found = key; return true }
    }
    for (const needle of [salt, lower, upper]) {
      for (let hit = chunk.indexOf(needle); hit >= 0; hit = chunk.indexOf(needle, hit + needle.length)) {
        const offsets = needle === salt ? [hit - 32, hit - 40, hit - 48, hit + 16, hit + 24, hit + 32] : [hit - 64]
        for (const at of offsets) {
          if (at < 0 || at + (needle === salt ? 32 : 64) > chunk.length) continue
          if (attempt(needle === salt ? chunk.subarray(at, at + 32) : hexKey(chunk, at))) return true
        }
      }
    }
    return false
  })
  return found
}

// 密钥缓存：DPAPI（当前 Windows 用户）加密，以数据库完整路径和盐为熵，读出后仍要通过 HMAC 验证。
const entropyOf = (file: string, page: Buffer) => crypto.createHash('sha256').update(Buffer.concat([Buffer.from(path.resolve(file).toUpperCase()), page.subarray(0, 16)])).digest()
const cacheFile = (entropy: Buffer) => path.join(keyCache(), entropy.toString('hex') + '.bin')

function cachedKey(file: string, page: Buffer): Buffer | null {
  const entropy = entropyOf(file, page)
  try {
    const blob = fs.readFileSync(cacheFile(entropy))
    const key = blob.length && blob.length <= 16384 ? unprotect(blob, entropy) : null
    return key && verify(key, page) ? key : null
  } catch { return null }
}

function storeKey(file: string, page: Buffer, key: Buffer) {
  const entropy = entropyOf(file, page), blob = protect(key, entropy)
  if (!blob) throw fail('wechat_key_cache_failed')
  fs.mkdirSync(keyCache(), { recursive: true })
  const temporary = path.join(keyCache(), crypto.randomUUID() + '.tmp')
  try { fs.writeFileSync(temporary, blob, { flag: 'wx' }); fs.renameSync(temporary, cacheFile(entropy)) }
  catch { throw fail('wechat_key_cache_failed') }
  finally { fs.rmSync(temporary, { force: true }) }
}

/**
 * 每个库的密钥。Windows 先用缓存，没有时从运行中的微信（pid > 0）取并缓存；macOS 每次由读取程序一起取。
 * skippable(file) 为真的库取不到密钥时不报错、对应位置是 null（Windows 上久没打开过的旧消息分库，微信内存里没有它的密钥）。
 */
function databaseKeys(files: string[], pid: number, skippable: (file: string) => boolean): (Buffer | null)[] {
  const pages = files.map(file => { try { return readHeader(file) } catch (error) { throw error instanceof SkillError ? error : fail('wechat_database_missing') } })
  if (mac()) {
    const keys = macosKeys(pid, pages)
    if (keys.some((key, i) => !verify(key, pages[i]!))) { keys.forEach(key => key.fill(0)); throw fail('wechat_key_unavailable') }
    return keys
  }
  const keys: (Buffer | null)[] = []
  try {
    for (const [i, file] of files.entries()) {
      const page = pages[i]!, cached = cachedKey(file, page)
      if (cached) { keys.push(cached); continue }
      const key = pid > 0 ? findKey(pid, page) : null
      if (!key) {
        if (skippable(file)) { keys.push(null); continue }
        throw fail(pid > 0 ? 'wechat_key_unavailable' : 'wechat_offline_key_unavailable')
      }
      keys.push(key)
      storeKey(file, page, key)
    }
  } catch (error) { keys.forEach(key => key?.fill(0)); throw error }
  return keys
}

/** SQLite WAL 头和帧的校验和。 */
function checksum(data: Buffer, start: number, length: number, little: boolean, sums: [number, number]) {
  let [s0, s1] = sums
  for (let i = start; i < start + length; i += 8) {
    const a = little ? data.readUInt32LE(i) : data.readUInt32BE(i), b = little ? data.readUInt32LE(i + 4) : data.readUInt32BE(i + 4)
    s0 = (s0 + a + s1) >>> 0
    s1 = (s1 + b + s0) >>> 0
  }
  return [s0, s1] as [number, number]
}

// ---- 进程内的明文镜像 ----
// 微信收到消息时往 <库>-wal 末尾追加帧。同一个进程里再次打开同一个库时，库文件没变就只解密新提交的帧，
// 不用重新解密整个库；库文件变了（微信做了 checkpoint）或 WAL 重置了，才整份重来。整份解密用多个线程并行。
const FRAME = PAGE + 24
interface Mirror {
  keyId: string; macKey: Buffer; db: { size: number; mtime: number }
  plain: Buffer; pages: number; filePages: number; fromWal: Set<number>
  wal: { salt: string; little: boolean; offset: number; sums: [number, number] } | null
}
const mirrors = new Map<string, Mirror>()
const fileState = (file: string) => { const s = fs.statSync(file, { throwIfNoEntry: false }); return s ? { size: s.size, mtime: s.mtimeMs } : null }
const page = (data: Buffer, offset: number, number: number, key: Buffer, macKey: Buffer) => decryptPage(data, offset, number, key, macKey) ?? (() => { throw fail('snapshot_failed') })()

function readFrom(fd: number, start: number, end: number, into?: Buffer): Buffer {
  const data = into ?? Buffer.alloc(Math.max(0, end - start))
  let done = 0
  while (done < data.length) { const n = fs.readSync(fd, data, done, data.length - done, start + done); if (!n) break; done += n }
  return data.subarray(0, done)
}

/** 应用 WAL 里新提交的帧。返回 false 表示 WAL 已重置（换了一代），需要整份重建。 */
function applyWal(file: string, m: Mirror, key: Buffer, maxPages: number): boolean {
  let fd: number
  try { fd = fs.openSync(file + '-wal', 'r') } catch { return !m.wal }
  try {
    const size = fs.fstatSync(fd).size, header = readFrom(fd, 0, 32)
    if (header.length < 32) return !m.wal
    const magic = header.readUInt32BE(0), little = magic === 0x377f0682
    const sums = magic === 0x377f0682 || magic === 0x377f0683 ? checksum(header, 0, 24, little, [0, 0]) : [-1, -1]
    // SQLite 也是这样：头不完整或校验不对的 WAL 当作空的。
    if (header.readUInt32BE(4) !== 3007000 || header.readUInt32BE(8) !== PAGE || sums[0] !== header.readUInt32BE(24) || sums[1] !== header.readUInt32BE(28)) return !m.wal
    const salt = header.toString('hex', 16, 24)
    if (m.wal && (m.wal.salt !== salt || size < m.wal.offset)) return false
    m.wal ??= { salt, little, offset: 32, sums: sums as [number, number] }
    const data = readFrom(fd, m.wal.offset, size), pending = new Map<number, number>()
    let running = m.wal.sums
    for (let at = 0; at + FRAME <= data.length; at += FRAME) {
      // 盐不对是上一代的残留，校验和不对是还没写完的帧：都表示日志到此为止。
      if (data.toString('hex', at + 8, at + 16) !== salt) break
      running = checksum(data, at + 24, PAGE, m.wal.little, checksum(data, at, 8, m.wal.little, running))
      if (running[0] !== data.readUInt32BE(at + 16) || running[1] !== data.readUInt32BE(at + 20)) break
      const number = data.readUInt32BE(at)
      if (!number || number > maxPages) throw fail('snapshot_failed')
      pending.set(number, at + 24)
      const commit = data.readUInt32BE(at + 4)
      if (!commit) continue
      if (commit > maxPages) throw fail('snapshot_failed')
      if (commit * PAGE > m.plain.length) {   // 库变大了
        const grown = Buffer.alloc(Math.max(commit * PAGE, m.plain.length * 2))
        m.plain.copy(grown); m.plain.fill(0); m.plain = grown
      }
      for (const [n, offset] of pending) { page(data, offset, n, key, m.macKey).copy(m.plain, (n - 1) * PAGE); m.fromWal.add(n) }
      pending.clear()
      m.pages = commit
      m.wal.offset += at + FRAME
      m.wal.sums = running
    }
    return true
  } finally { fs.closeSync(fd) }
}

/** 读出库文件（放进共享内存，工作线程能直接读），解密第一页。读的过程中库文件变了就重读。 */
function readDatabase(file: string, key: Buffer, maxPages: number) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = fileState(file)
    if (!before) throw fail('wechat_database_missing')
    if (before.size < PAGE || before.size % PAGE || before.size > maxPages * PAGE) throw fail('snapshot_failed')
    const db = Buffer.from(new SharedArrayBuffer(before.size)), fd = fs.openSync(file, 'r')
    try { readFrom(fd, 0, before.size, db) } finally { fs.closeSync(fd) }
    const after = fileState(file)
    if (!after || after.size !== before.size || after.mtime !== before.mtime) continue
    const macKey = crypto.pbkdf2Sync(key, db.subarray(0, 16).map(b => b ^ 0x3a), 2, 32, 'sha512')
    const first = page(db, 0, 1, key, macKey), filePages = Math.min(first.readUInt32BE(28) || db.length / PAGE, db.length / PAGE)
    const plain = Buffer.from(new SharedArrayBuffer(db.length))
    first.copy(plain)
    return { db, state: after, macKey, plain, filePages }
  }
  throw fail('snapshot_failed')
}

const mirrorOf = (r: ReturnType<typeof readDatabase>, key: Buffer): Mirror =>
  ({ keyId: sha256(key), macKey: r.macKey, db: r.state, plain: r.plain, pages: r.filePages, filePages: r.filePages, fromWal: new Set(), wal: null })

/** 整份解密一个库再叠加 WAL（单线程）。 */
function buildMirrorSync(file: string, key: Buffer, maxPages: number): Mirror {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = readDatabase(file, key, maxPages)
    if (!decryptRange(r.db, r.plain, 2, r.filePages, key, r.macKey)) throw fail('snapshot_failed')
    const m = mirrorOf(r, key)
    if (applyWal(file, m, key, maxPages)) return m
  }
  throw fail('snapshot_failed')
}

/** 同上，用工作线程并行解密。 */
async function buildMirror(file: string, key: Buffer, maxPages: number): Promise<Mirror> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = readDatabase(file, key, maxPages)
    if (!await decryptParallel(r.db, r.plain, 2, r.filePages, key, r.macKey)) throw fail('snapshot_failed')
    const m = mirrorOf(r, key)
    if (applyWal(file, m, key, maxPages)) return m
  }
  throw fail('snapshot_failed')
}

/** 缓存的镜像还能用（库文件没变），顺便应用 WAL 新提交的部分。 */
function refreshed(file: string, key: Buffer, maxPages: number): Mirror | null {
  const m = mirrors.get(file), now = fileState(file)
  return m && m.keyId === sha256(key) && now && now.size === m.db.size && now.mtime === m.db.mtime && applyWal(file, m, key, maxPages) ? m : null
}
function keep(file: string, m: Mirror) {
  const old = mirrors.get(file)
  if (old && old !== m) old.plain.fill(0)
  mirrors.set(file, m)
}

/** 这个库当前的明文（库文件 + 已提交的 WAL）。结果属于缓存，调用方不要修改。 */
function snapshot(file: string, key: Buffer, maxPages: number): Buffer {
  let m = refreshed(file, key, maxPages)
  if (!m) keep(file, m = buildMirrorSync(file, key, maxPages))
  for (let n = m.filePages + 1; n <= m.pages; n++) if (!m.fromWal.has(n)) throw fail('snapshot_failed')   // 库文件里缺页
  m.plain[18] = 1; m.plain[19] = 1   // WAL 已合并；deserialize 需要回滚日志模式的文件头
  return m.plain.subarray(0, m.pages * PAGE)
}

/** 用已知密钥解密，并在内存里只读打开一个库。 */
export function openDatabase(file: string, key: Buffer, maxPages = 131072): DatabaseSync {
  try {
    const db = new DatabaseSync(':memory:')
    db.deserialize(snapshot(file, key, maxPages))   // deserialize 会复制一份，缓存的明文不受影响
    db.exec('PRAGMA query_only=ON')
    return db
  } catch (error) {
    throw error instanceof SkillError ? error : fail('snapshot_failed')
  }
}

/** 进程里缓存的明文全部清零丢掉（一轮查询做完、不再需要复用时）。 */
export function forgetMirrors() {
  for (const m of mirrors.values()) { m.plain.fill(0); m.macKey.fill(0) }
  mirrors.clear()
}

export interface OpenOptions {
  /** 取不到密钥时可以跳过的库；跳过的数目在 skipped 里。 */
  skippable?: (file: string) => boolean
  maxPages?: number
}
/**
 * 取齐密钥，把需要整份解密的库一起并行解密好，再返回逐个打开、交给调用方、关闭的迭代器。pid 为 0 时只用缓存的密钥（仅 Windows）。
 * 跳过的库不在 entries 里；跳过了库、却一个可跳过的库都没打开时（要的消息分库全都解不开）整体报错，不当成没有消息。
 */
export async function openDatabases(files: string[], pid: number, { skippable = () => false, maxPages = 131072 }: OpenOptions = {}) {
  const all = databaseKeys(files, pid, skippable)
  const open = files.flatMap((file, i) => all[i] ? [{ file, key: all[i]! }] : []), skipped = files.length - open.length
  const forget = () => open.forEach(({ key }) => key.fill(0))
  if (skipped && !open.some(({ file }) => skippable(file))) { forget(); throw fail(pid > 0 ? 'wechat_key_unavailable' : 'wechat_offline_key_unavailable') }
  try {
    await Promise.all(open.map(async ({ file, key }) => { if (!refreshed(file, key, maxPages)) keep(file, await buildMirror(file, key, maxPages)) }))
  } catch (error) {
    forget()
    throw error instanceof SkillError ? error : fail('snapshot_failed')
  }
  const entries = (function* (): Generator<[string, DatabaseSync]> {
    try {
      for (const { file, key } of open) {
        const db = openDatabase(file, key, maxPages)
        try { yield [path.basename(file), db] } finally { db.close() }
      }
    } finally { forget() }
  })()
  return { entries, skipped }
}
