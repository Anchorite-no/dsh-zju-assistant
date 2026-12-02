import path from 'node:path'
import { parseArgs } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { argumentsFor } from '../../chat/common.mjs'
import { SkillError, failWith } from './config.ts'
import { wechatPid } from './wechat/database.ts'
import { wechatProfile, wechatProfiles } from './wechat/profile.ts'
import { chatQuery, messageTypes, type ParsedQuery } from './chat.ts'

// 微信聊天读取器的命令：只读。输出 JSON，成功 ok: true；失败 { ok: false, status, message }。
const usage =
  'status | profiles | chat list/contacts/info/members/read/search [--chat ID] [--query 关键词] [--since ISO] [--until ISO] [--sender ID] [--type 类型] [--kind personal|group] [--limit 1..500] [--cursor 游标] [--offline] | chat download --message ID --out 目录 | chat stickers list [--query 文字] [--limit 1..500] [--offline] | chat stickers download --md5 MD5 --out 目录；都可加 --data-dir 文件夹'

const invalid = (message: string) => new SkillError('invalid_input', message)

/** 插件设置里选的聊天数据位置经 WECHAT_DATA_DIR 传进来；命令行的 --data-dir 优先。 */
const dataDirOf = (given?: string) => given || process.env.WECHAT_DATA_DIR || undefined

/** 应用的 Node 要能把解密好的库直接放进内存数据库（node:sqlite 的 deserialize）。 */
function requireRuntime() {
  const check = new DatabaseSync(':memory:')
  const supported = typeof (check as any).deserialize === 'function'
  check.close()
  if (!supported) throw failWith('runtime_missing')
}

/** 微信在不在运行。同时开了几个也算在运行。 */
function running() {
  try { return wechatPid() > 0 }
  catch (error) { if (error instanceof SkillError && error.status === 'multiple_wechat_processes') return true; throw error }
}

function options(args: string[], spec: Record<string, 'string' | 'boolean'>) {
  try {
    return parseArgs({ args, options: Object.fromEntries(Object.entries(spec).map(([k, type]) => [k, { type }])), allowPositionals: true, strict: true })
  } catch { throw invalid('参数不支持，请使用 --help 查看命令。') }
}

/** chat stickers list / download：收藏和商店表情。 */
async function stickers(args: string[]) {
  const { positionals, values } = options(args, { query: 'string', limit: 'string', md5: 'string', out: 'string', offline: 'boolean', 'data-dir': 'string' }) as any
  const { listStickers, downloadSticker } = await import('./stickers.ts')
  const profile = () => wechatProfile(dataDirOf(values['data-dir']))
  if (positionals.length === 1 && positionals[0] === 'list') {
    const limit = Number(values.limit ?? 50)
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw invalid('limit 应为 1～500 的整数。')
    return listStickers(profile(), { query: values.query?.trim() || undefined, limit, offline: values.offline })
  }
  if (positionals.length === 1 && positionals[0] === 'download') {
    if (!values.md5 || !values.out?.trim()) throw invalid('stickers download 需要 --md5 和 --out 目录。')
    if (values.offline) throw invalid('媒体导出不支持 --offline。')
    return downloadSticker(profile(), values.md5, values.out)
  }
  throw invalid('使用 chat stickers list 或 chat stickers download --md5 MD5 --out 目录。')
}

/**
 * 在一个进程里接连执行多条命令（插件的聊天监控一轮同步里用）：stdin 每行一个 {"id":1,"args":[...]}，
 * stdout 每行回 {"id":1,"result":{...}}，result 和单独执行那条命令的输出一样。同一进程里库只整份解密一次，
 * 之后只应用微信新写入的 WAL。stdin 关了就清掉内存里的明文并退出，不常驻。
 */
export async function serve(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout) {
  const { createInterface } = await import('node:readline')
  const { publicValue } = await import('../../chat/common.mjs')
  const { forgetMirrors } = await import('./wechat/database.ts')
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      let request: any
      try { request = JSON.parse(line) } catch { continue }
      if (!Number.isSafeInteger(request?.id) || !Array.isArray(request.args) || request.args.some((a: unknown) => typeof a !== 'string')) continue
      let result: unknown
      try { result = await run(request.args) }
      catch (error) {
        result = error instanceof SkillError ? error.result()
          : { ok: false, status: 'local_reader_failed', message: '本地数据库结构或读取过程不兼容，本次没有返回不完整结果。' }
      }
      output.write(JSON.stringify({ id: request.id, result: publicValue(result) }) + '\n')
    }
  } finally { forgetMirrors() }
}

/** 执行一条命令，返回要输出的结果；预期内的失败抛 SkillError。 */
export async function run(argv: string[]): Promise<Record<string, unknown>> {
  if (argv.includes('--help')) return { ok: true, usage }
  if (!['win32', 'darwin'].includes(process.platform)) throw failWith('unsupported_platform')
  if (argv[0] === 'chat' && argv[1] === 'stickers') { requireRuntime(); return stickers(argv.slice(2)) }
  const query = argumentsFor(argv, { media: true }) as ParsedQuery & { 'data-dir'?: string; profile?: string }
  const dataDir = dataDirOf(query['data-dir'])
  if (query.op === ('status' as string)) return { ok: true, running: running() }
  if (query.op === ('profiles' as string)) return { ok: true, profiles: wechatProfiles(dataDir).map(root => ({ id: path.basename(root), path: root })) }
  if (query.type && !messageTypes.includes(query.type)) throw invalid('不支持的消息类型。')
  if (query.op === 'download') {
    if (!/^[^:]+:(?:\d+|message_\d+\.db:\d+)$/.test(query.message || '') || !query.out?.trim()) throw invalid('download 需要消息 ID 和保存目录。')
    if (query.offline) throw invalid('媒体导出不支持 --offline。')
    query.chat = query.message!.split(':')[0]
    query.limit = 1
  }
  requireRuntime()
  return chatQuery(query, dataDir)
}
