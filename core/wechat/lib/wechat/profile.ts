import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { failWith } from '../config.ts'
import { documentsFolder } from './win32.ts'
import { macosDataRoot } from './macos.ts'

// 找本机微信账号的数据文件夹：<账号>/db_storage/contact/contact.db 在的那一层。账号文件夹多半叫 wxid_*，但不是每个都是。
// 指定了文件夹（--data-dir，或插件设置里选的聊天数据位置）时只认那里；没指定时 Windows 先照微信「设置 → 账号与存储」
// 记在 config/*.ini 里的存储位置找，再找两个默认位置；macOS 读 ~/Library/Containers/com.tencent.xinWeChat 下的那一处。

export interface Profile { name: string; root: string; storage: string }

const isAccount = (folder: string) => {
  try { return fs.statSync(path.join(folder, 'db_storage', 'contact', 'contact.db')).isFile() } catch { return false }
}

/** 一个文件夹里的账号：账号文件夹本身、它的 db_storage、放账号的 xwechat_files，或者 xwechat_files 的上一层（微信设置里显示的存储位置）。 */
export function accountsIn(folder: string): string[] {
  let full: string
  try {
    full = fs.realpathSync.native(folder)
    if (!fs.statSync(full).isDirectory()) return []
  } catch { return [] }
  if (isAccount(full)) return [full]
  if (path.basename(full).toLowerCase() === 'db_storage' && isAccount(path.dirname(full))) return [path.dirname(full)]
  for (const base of [full, path.join(full, 'xwechat_files')]) {
    let names: string[] = []
    try { names = fs.readdirSync(base, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort() } catch {}
    const found = names.map(name => path.join(base, name)).filter(isAccount)
    if (found.length) return found
  }
  return []
}

/**
 * Windows 上微信放 xwechat_files 的地方。「设置 → 账号与存储」把它记在 %APPDATA%/Tencent/xwechat/config/*.ini 的第一行：
 * 默认位置写成 "Appdata:Tencent\xwechat"，挪过的写文件夹的完整路径。最近写过的 ini 优先，最后是两个常见的默认位置。
 */
export function storageFolders(): string[] {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  const config = path.join(appData, 'Tencent', 'xwechat', 'config'), folders: string[] = []
  let files: { file: string; time: number }[] = []
  try {
    files = fs.readdirSync(config, { withFileTypes: true }).filter(e => e.isFile() && /\.ini$/i.test(e.name))
      .map(e => ({ file: path.join(config, e.name), time: fs.statSync(path.join(config, e.name)).mtimeMs })).sort((a, b) => b.time - a.time)
  } catch {}
  let documents: string | undefined
  for (const { file } of files) {
    try {
      const line = fs.readFileSync(file, 'utf8').split(/\r?\n/).find(l => l.trim())?.replace(/^[\s\0]+|[\s\0]+$/g, '')
      if (!line) continue
      const rest = (prefix: RegExp) => line.replace(prefix, '').replace(/^[\\/]+/, '')
      if (/^appdata:/i.test(line)) folders.push(path.join(appData, rest(/^appdata:/i)))
      else if (/^mydocuments?:/i.test(line)) folders.push(path.join(documents ??= documentsFolder(), rest(/^mydocuments?:/i)))
      else if (/^(?:[a-z]:[\\/]|\\\\)/i.test(line)) folders.push(line)
    } catch {}
  }
  folders.push(path.join(appData, 'Tencent', 'xwechat'), documents ?? documentsFolder())
  return folders
}

/** 找到的账号；chosen 是指定的文件夹。一个都没有时报错：指定了文件夹的说那里认不出，没指定的说本机没找到。 */
export function wechatProfiles(chosen?: string): string[] {
  if (chosen) {
    const found = accountsIn(chosen)
    if (!found.length) throw failWith('wechat_folder_unrecognized')
    return found
  }
  if (process.platform === 'darwin') {
    const found = accountsIn(macosDataRoot())
    if (!found.length) throw failWith('wechat_database_missing')
    return found
  }
  if (process.platform !== 'win32') throw failWith('unsupported_platform')
  for (const folder of storageFolders()) {
    const found = accountsIn(folder)
    if (found.length) return found
  }
  throw failWith('wechat_database_missing')
}

/** 要读的那一个账号。有几个账号时不猜：请用户把聊天数据位置指到正在登录的那个账号的文件夹。 */
export function wechatProfile(chosen?: string): Profile {
  const found = wechatProfiles(chosen)
  if (found.length !== 1) throw failWith('multiple_wechat_profiles')
  const root = found[0]!
  return { name: path.basename(root), root, storage: path.join(root, 'db_storage') }
}
