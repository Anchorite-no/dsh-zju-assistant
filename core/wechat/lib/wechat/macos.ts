import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { SkillError, sha256, nativeDir, explanations } from '../config.ts'

// macOS 上读微信进程内存必须由带调试权限签名的程序来做：scripts/macos/memory.c。
// 首次使用时用系统 clang 编译、codesign 签名，之后按源码哈希复用。它只返回密钥，不返回内存内容。
const source = fileURLToPath(new URL('../../scripts/macos/memory.c', import.meta.url))
const entitlements = fileURLToPath(new URL('../../scripts/macos/debugger.plist', import.meta.url))
const fail = (code: string) => new SkillError(code, explanations[code] ?? explanations.local_reader_failed)

/** WeChat 进程的 PID；没有运行时返回 0。 */
export function macosPid(): number {
  // 没有匹配时 pgrep 返回 1；别的退出码或者跑不起来算检查失败，不当成微信没开。
  const result = spawnSync('/usr/bin/pgrep', ['-x', 'WeChat'], { encoding: 'utf8', timeout: 5000 })
  if (result.error || (result.status !== 0 && result.status !== 1)) throw fail('local_reader_failed')
  const pids = result.stdout.split(/\s+/).filter(Boolean)
  if (pids.length > 1 || (pids[0] && !/^\d+$/.test(pids[0]))) throw fail('multiple_wechat_processes')
  return Number(pids[0] ?? 0)
}

function reader(): string {
  const id = sha256(Buffer.concat([fs.readFileSync(source), fs.readFileSync(entitlements), Buffer.from(process.arch)])).slice(0, 20)
  const directory = nativeDir(), binary = path.join(directory, 'macos-memory-' + id)
  if (fs.existsSync(binary)) return binary
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temporary = fs.mkdtempSync(path.join(directory, 'build-')), output = path.join(temporary, 'macos-memory')
  try {
    execFileSync('/usr/bin/clang', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', source, '-o', output], { stdio: 'ignore', timeout: 60000 })
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--entitlements', entitlements, output], { stdio: 'ignore', timeout: 60000 })
    fs.chmodSync(output, 0o700)
    fs.renameSync(output, binary)   // 编译签名完成后再放到位，并发调用不会拿到半成品
  } catch { throw fail('macos_build_failed') }
  finally { fs.rmSync(temporary, { recursive: true, force: true }) }
  return binary
}

/** 运行读取程序。协议：stdin 写请求，成功时 stdout 返回结果，失败时 stderr 是 {"error": 代码}。 */
function run(pid: number, request: Buffer): Buffer {
  if (pid <= 0) throw fail('wechat_not_running')
  const result = spawnSync(reader(), [String(pid)], { input: request, timeout: 100000, maxBuffer: 1 << 20 })
  request.fill(0)
  if (result.error || result.signal) throw fail('wechat_key_unavailable')   // 超时被杀：扫完也没找到
  if (result.status !== 0) {
    let code = 'local_reader_failed'
    try { code = JSON.parse(result.stderr.toString()).error } catch {}
    throw fail(['wechat_not_running', 'wechat_memory_denied', 'wechat_key_unavailable', 'image_key_unavailable'].includes(code) ? code : 'local_reader_failed')
  }
  return result.stdout
}

/** 一次取多个库的密钥：请求是 "WRK1" + 数量 + 每个库的第一页，返回 "WRK1" + 数量 + 每个库 32 字节密钥。 */
export function macosKeys(pid: number, pages: Buffer[]): Buffer[] {
  const count = Buffer.alloc(4); count.writeUInt32LE(pages.length)
  const response = run(pid, Buffer.concat([Buffer.from('WRK1'), count, ...pages]))
  if (response.length !== 8 + pages.length * 32 || !response.subarray(0, 8).equals(Buffer.concat([Buffer.from('WRK1'), count]))) throw fail('local_reader_failed')
  const keys = pages.map((_, i) => Buffer.from(response.subarray(8 + i * 32, 40 + i * 32)))
  response.fill(0)
  return keys
}

/** 取图片 AES 密钥：请求是 "WRI1" + 明文长度 + 密文长度 + 账号长度 + 加密的开头 + 账号（wxid），返回 "WRI1" + 16 字节密钥。 */
export function macosImageKey(pid: number, encrypted: Buffer, plainSize: number, account: string): Buffer {
  const sizes = Buffer.alloc(12)
  sizes.writeUInt32LE(plainSize, 0); sizes.writeUInt32LE(encrypted.length, 4); sizes.writeUInt32LE(Buffer.byteLength(account), 8)
  const response = run(pid, Buffer.concat([Buffer.from('WRI1'), sizes, encrypted, Buffer.from(account)]))
  if (response.length !== 20 || response.toString('latin1', 0, 4) !== 'WRI1') throw fail('image_key_unavailable')
  const key = Buffer.from(response.subarray(4)); response.fill(0)
  return key
}

/** 微信 4.x for Mac 放账号数据的地方，一个账号一个文件夹，里面是 db_storage。 */
export const macosDataRoot = () => path.join(os.homedir(), 'Library', 'Containers', 'com.tencent.xinWeChat', 'Data', 'Documents', 'xwechat_files')
