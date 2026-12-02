import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { temporary, encryptedDatabase, cacheKey, schema } from './helpers.ts'

const script = fileURLToPath(new URL('../scripts/wechat.mjs', import.meta.url))
const windows = { skip: process.platform !== 'win32' }

/** 造一个只有 contact.db 占位的账号文件夹；这里只找文件夹，不解密。 */
function account(folder: string) {
  fs.mkdirSync(path.join(folder, 'db_storage', 'contact'), { recursive: true })
  fs.writeFileSync(path.join(folder, 'db_storage', 'contact', 'contact.db'), 'x')
  return folder
}
/** 跑一条命令；env 里的 WECHAT_DATA_DIR 先去掉，再按给的值设上。 */
function cli(args: string[], env: Record<string, string | undefined> = {}) {
  const merged: Record<string, string | undefined> = { ...process.env, WECHAT_DATA_DIR: undefined, ...env }
  for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key]
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: merged as NodeJS.ProcessEnv, timeout: 60_000 })
  return JSON.parse(result.stdout)
}
const ids = (result: any) => result.profiles?.map((p: any) => p.id)

test('the storage place Weixin records in config is followed, and a chosen folder is accepted at any level', windows, t => {
  const root = temporary(t, 'wechat-位置 ')
  const appData = path.join(root, 'Roaming'), config = path.join(appData, 'Tencent', 'xwechat', 'config')
  fs.mkdirSync(config, { recursive: true })
  // 搬走以前留在默认位置的旧账号：config 里记着新位置时不该读它。
  account(path.join(appData, 'Tencent', 'xwechat', 'xwechat_files', 'wxid_old_0000'))
  const moved = path.join(root, 'D盘', '微信')
  const current = account(path.join(moved, 'xwechat_files', 'wxid_new_1a2b'))
  fs.mkdirSync(path.join(moved, 'xwechat_files', 'all_users'))
  fs.writeFileSync(path.join(config, 'aaaa.ini'), moved)
  const profiles = (args: string[] = [], dataDir?: string) => cli(['profiles', ...args], { APPDATA: appData, WECHAT_DATA_DIR: dataDir })
  assert.deepEqual(profiles().profiles, [{ id: 'wxid_new_1a2b', path: current }])

  fs.writeFileSync(path.join(config, 'aaaa.ini'), 'Appdata:Tencent\\xwechat')
  assert.deepEqual(ids(profiles()), ['wxid_old_0000'])

  // 选存储位置、xwechat_files、账号文件夹或它的 db_storage 都行；不是 wxid_ 开头的账号文件夹也认。
  const custom = account(path.join(moved, 'xwechat_files', 'zhangsan_9f9f'))
  for (const folder of [moved, path.join(moved, 'xwechat_files')])
    assert.deepEqual(ids(profiles(['--data-dir', folder])), ['wxid_new_1a2b', 'zhangsan_9f9f'])
  for (const folder of [custom, path.join(custom, 'db_storage')])
    assert.deepEqual(profiles(['--data-dir', folder]).profiles, [{ id: 'zhangsan_9f9f', path: custom }])
  assert.deepEqual(ids(profiles([], current)), ['wxid_new_1a2b'], 'the plugin passes its choice in WECHAT_DATA_DIR')
  assert.deepEqual(ids(profiles(['--data-dir', custom], current)), ['zhangsan_9f9f'], '--data-dir wins')
  const several = cli(['chat', 'list', '--data-dir', moved], { APPDATA: appData })
  assert.equal(several.status, 'multiple_wechat_profiles', 'several accounts are listed but never guessed')

  const empty = path.join(root, '空的')
  fs.mkdirSync(empty)
  for (const folder of [empty, path.join(root, 'missing')]) {
    const result = profiles(['--data-dir', folder])
    assert.equal(result.ok, false)
    assert.equal(result.status, 'wechat_folder_unrecognized')
  }
})

test('arguments are checked before anything is read, and a disabled plugin refuses to run', () => {
  assert.equal(cli(['--help']).ok, true)
  assert.equal(cli(['chat', 'send', '--chat', 'x']).status, 'invalid_input', 'nothing but reading')
  assert.equal(cli(['chat', 'read']).status, 'invalid_input')
  assert.equal(cli(['chat', 'read', '--chat', 'x', '--since', '昨天']).status, 'invalid_input')
  assert.equal(cli(['chat', 'search', '--type', 'nonsense']).status, 'invalid_input')
  assert.equal(cli(['chat', 'download', '--message', 'x:1', '--out', '.', '--offline']).status, 'invalid_input')
  assert.equal(cli(['chat', 'stickers', 'download', '--md5', 'a']).status, 'invalid_input')
  assert.equal(cli(['status'], { WECHAT_CHAT_DISABLED: '1' }).status, 'plugin_disabled')
})

/** 一个加密的微信账号：联系人、会话、两个消息分库；message_1 没有缓存的密钥（像久没打开过的旧库）。 */
function encryptedAccount(t: any) {
  const root = temporary(t, 'wechat-account-'), localAppData = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = root
  t.after(() => { process.env.LOCALAPPDATA = localAppData })
  const profile = path.join(root, 'xwechat_files', 'wxid_self_abcd'), storage = path.join(profile, 'db_storage')
  const files = {
    contact: path.join(storage, 'contact', 'contact.db'), session: path.join(storage, 'session', 'session.db'),
    shard0: path.join(storage, 'message', 'message_0.db'), shard1: path.join(storage, 'message', 'message_1.db'),
  }
  const now = Math.floor(Date.now() / 1000)
  cacheKey(files.contact, encryptedDatabase(files.contact, schema.contact))
  cacheKey(files.session, encryptedDatabase(files.session, schema.session))
  cacheKey(files.shard0, encryptedDatabase(files.shard0, db => {
    schema.shard(['wxid_self', 'alice', 'g@chatroom'])(db)
    schema.message(db, 1, 900000000000000001n, now - 60, 'alice:\n新通知')
    schema.message(db, 2, 900000000000000002n, now - 30, '我回复了', { sender: 'wxid_self' })
  }))
  encryptedDatabase(files.shard1, db => {
    schema.shard(['alice', 'g@chatroom'])(db)
    schema.message(db, 1, 900000000000000009n, now - 86400 * 400, '很久以前')
  })
  return { root, profile, env: { LOCALAPPDATA: root, APPDATA: path.join(root, 'none') } }
}

test('offline reads use the DPAPI-protected keys, skip a shard without one and say the result is partial', windows, t => {
  const { profile, env } = encryptedAccount(t)
  const read = cli(['chat', 'read', '--chat', '测试群', '--offline', '--data-dir', profile], env)
  assert.equal(read.ok, true)
  assert.equal(read.partial, true); assert.equal(read.skippedShards, 1); assert.match(read.partialNote, /较早的聊天记录库/)
  assert.deepEqual(read.messages.map((m: any) => m.text), ['我回复了', '新通知'])
  assert.equal(read.messages[0].isSelf, true)
  assert.equal(read.messages[1].sender.name, '群名')
  assert.equal(read.messages[1].chatName, '测试群')
  const recent = cli(['chat', 'read', '--chat', 'g@chatroom', '--offline', '--since', new Date(Date.now() - 3600_000).toISOString()], { ...env, WECHAT_DATA_DIR: profile })
  assert.equal(recent.ok, true)
  assert.equal(recent.messages.length, 2)
  const info = cli(['chat', 'info', '--chat', 'g@chatroom', '--offline', '--data-dir', profile], env)
  assert.equal(info.chat.ownerId, 'alice')
  assert.equal(cli(['chat', 'members', '--chat', 'g@chatroom', '--offline', '--data-dir', profile], env).members.length, 3)
  assert.equal(cli(['chat', 'list', '--offline', '--data-dir', profile], env).chats.length, 2)
  fs.rmSync(path.join(env.LOCALAPPDATA, 'weread-skill'), { recursive: true })
  assert.equal(cli(['chat', 'list', '--offline', '--data-dir', profile], env).status, 'wechat_offline_key_unavailable')
})

test('serve runs one command per line in the same process and exits when its input ends', windows, async t => {
  const { profile, env } = encryptedAccount(t)
  const child = spawn(process.execPath, [script, 'serve'], { env: { ...process.env, ...env, WECHAT_DATA_DIR: profile }, stdio: ['pipe', 'pipe', 'ignore'] })
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const ask = async (id: number, args: unknown) => {
    child.stdin.write(JSON.stringify({ id, args }) + '\n')
    return JSON.parse(String((await replies.next()).value))
  }
  const first = await ask(1, ['chat', 'read', '--chat', 'g@chatroom', '--offline'])
  assert.equal(first.id, 1); assert.equal(first.result.messages.length, 2); assert.equal(first.result.partial, true)
  const again = await ask(2, ['chat', 'read', '--chat', 'g@chatroom', '--offline', '--limit', '1'])
  assert.equal(again.result.messages.length, 1); assert.equal(again.result.hasMore, true)
  const wrong = await ask(3, ['chat', 'nothing'])
  assert.deepEqual([wrong.id, wrong.result.ok, wrong.result.status], [3, false, 'invalid_input'])
  child.stdin.write('not json\n')
  assert.equal((await ask(4, ['profiles'])).result.profiles[0].id, 'wxid_self_abcd', 'a malformed line is skipped')
  child.stdin.end()
  const code = await new Promise(resolve => child.once('close', resolve))
  assert.equal(code, 0)
})
