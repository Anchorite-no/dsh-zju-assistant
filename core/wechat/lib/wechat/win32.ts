import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { SkillError, failWith } from '../config.ts'

// Win32 calls through koffi: find the WeChat process, read its memory, and protect cached keys with DPAPI.
// 只读：打开进程只要 PROCESS_QUERY_INFORMATION | PROCESS_VM_READ，不写、不注入。
// 用的是 koffi 的平台包（@koromix/koffi-win32-x64 等）里的原生模块：koffi 主包带安装脚本，插件管理器装依赖时会拦下要人批准，
// 平台包没有脚本，原生模块本身就导出完整的 API。开发时装了 koffi 主包也认。
let api: ReturnType<typeof bind> | undefined
function loadKoffi(): any {
  const require = createRequire(import.meta.url)
  for (const name of [`@koromix/koffi-${process.platform}-${process.arch}`, 'koffi']) {
    try { return require(name) } catch {}
  }
  throw failWith('native_module_missing')
}
function bind() {
  if (process.platform !== 'win32') throw new SkillError('unsupported_platform', '这部分只在 Windows 上可用。')
  const koffi = loadKoffi()
  const kernel32 = koffi.load('kernel32.dll'), crypt32 = koffi.load('crypt32.dll'), shell32 = koffi.load('shell32.dll')
  koffi.struct('PROCESSENTRY32W', { dwSize: 'uint32', cntUsage: 'uint32', th32ProcessID: 'uint32', th32DefaultHeapID: 'uintptr_t', th32ModuleID: 'uint32',
    cntThreads: 'uint32', th32ParentProcessID: 'uint32', pcPriClassBase: 'int32', dwFlags: 'uint32', szExeFile: koffi.array('char16_t', 260, 'String') })
  koffi.struct('MEMORY_BASIC_INFORMATION', { BaseAddress: 'uint64', AllocationBase: 'uint64', AllocationProtect: 'uint32', PartitionId: 'uint16',
    RegionSize: 'uint64', State: 'uint32', Protect: 'uint32', Type: 'uint32' })
  koffi.struct('DATA_BLOB', { cbData: 'uint32', pbData: 'void *' })
  return {
    koffi,
    entrySize: koffi.sizeof('PROCESSENTRY32W') as number,
    snapshot: kernel32.func('void *CreateToolhelp32Snapshot(uint32 flags, uint32 pid)'),
    first: kernel32.func('bool Process32FirstW(void *snapshot, _Inout_ PROCESSENTRY32W *entry)'),
    next: kernel32.func('bool Process32NextW(void *snapshot, _Inout_ PROCESSENTRY32W *entry)'),
    open: kernel32.func('void *OpenProcess(uint32 access, bool inherit, uint32 pid)'),
    query: kernel32.func('size_t VirtualQueryEx(void *process, uint64 address, _Out_ MEMORY_BASIC_INFORMATION *info, size_t size)'),
    read: kernel32.func('bool ReadProcessMemory(void *process, uint64 address, _Out_ uint8_t *buffer, size_t size, _Out_ size_t *read)'),
    close: kernel32.func('bool CloseHandle(void *handle)'),
    localFree: kernel32.func('void *LocalFree(void *memory)'),
    copyOut: kernel32.func('void RtlMoveMemory(_Out_ uint8_t *destination, void *source, size_t size)'),
    copyIn: kernel32.func('void RtlMoveMemory(void *destination, const uint8_t *source, size_t size)'),
    protect: crypt32.func('bool CryptProtectData(DATA_BLOB *input, const char16_t *description, DATA_BLOB *entropy, void *reserved, void *prompt, uint32 flags, _Out_ DATA_BLOB *output)'),
    unprotect: crypt32.func('bool CryptUnprotectData(DATA_BLOB *input, void *description, DATA_BLOB *entropy, void *reserved, void *prompt, uint32 flags, _Out_ DATA_BLOB *output)'),
    folderPath: shell32.func('int32 SHGetFolderPathW(void *window, int32 folder, void *token, uint32 flags, _Out_ uint8_t *path)'),
  }
}
const win32 = () => api ??= bind()

/** 微信主进程的 PID；没有运行时返回 0。子进程的父进程也是 Weixin.exe，据此区分主进程。 */
export function windowsPid(): number {
  const w = win32(), handle = w.snapshot(2, 0)
  const processes: { pid: number; parent: number }[] = []
  try {
    const entry: any = { dwSize: w.entrySize }
    for (let ok = w.first(handle, entry); ok; ok = w.next(handle, entry))
      if (entry.szExeFile.toLowerCase() === 'weixin.exe') processes.push({ pid: entry.th32ProcessID, parent: entry.th32ParentProcessID })
  } finally { w.close(handle) }
  const ids = new Set(processes.map(p => p.pid)), main = processes.filter(p => !ids.has(p.parent))
  if (main.length > 1) throw failWith('multiple_wechat_processes')
  return main[0]?.pid ?? 0
}

/** 「我的文档」的实际位置（可能被挪到别的盘或 OneDrive）；取不到时用用户目录下的 Documents。 */
export function documentsFolder(): string {
  try {
    const w = win32(), buffer = Buffer.alloc(520)
    if (w.folderPath(null, 5, null, 0, buffer) === 0) {   // CSIDL_PERSONAL
      const text = buffer.toString('utf16le'), end = text.indexOf('\0')
      if (end > 0) return text.slice(0, end)
    }
  } catch {}
  return path.join(os.homedir(), 'Documents')
}

export interface ScanOptions { privateOnly: boolean; maxBytes: number; maxSeconds: number; overlap: number }
export type ReadAt = (address: number, size: number) => Buffer | null

/** 按 1 MiB 分块读微信进程的可读写内存，相邻块重叠 overlap 字节。visit 返回 true 时停止并返回 true。 */
export function scanMemory(pid: number, options: ScanOptions, visit: (chunk: Buffer, base: number, readAt: ReadAt) => boolean): boolean {
  const w = win32(), handle = w.open(0x410, false, pid)   // PROCESS_QUERY_INFORMATION | PROCESS_VM_READ
  if (!handle) return false
  const buffer = Buffer.alloc(1 << 20), got = [0], deadline = Date.now() + options.maxSeconds * 1000
  const readAt: ReadAt = (address, size) => {
    if (address < 0x10000 || address > 0x7FFFFFFF0000) return null
    const value = Buffer.alloc(size), count = [0]
    return w.read(handle, address, value, size, count) && Number(count[0]) === size ? value : (value.fill(0), null)
  }
  let address = 0, scanned = 0
  try {
    while (address < 0x7FFFFFFF0000 && scanned < options.maxBytes && Date.now() < deadline) {
      const region: any = {}
      if (!w.query(handle, address, region, 48)) break
      const start = Number(region.BaseAddress), size = Number(region.RegionSize)
      if (start + size <= address) break
      address = start + size
      const protect = region.Protect & 0xff   // 只看已提交、非 guard、可读写的页
      if (region.State !== 0x1000 || (options.privateOnly && region.Type !== 0x20000) || region.Protect & 0x100 || ![0x04, 0x08, 0x40, 0x80].includes(protect)) continue
      for (let offset = 0; offset < size && scanned < options.maxBytes && Date.now() < deadline;) {
        const wanted = Math.min(buffer.length, size - offset)
        got[0] = 0
        w.read(handle, start + offset, buffer, wanted, got)
        const count = Math.min(wanted, Number(got[0]))
        scanned += count
        if (visit(buffer.subarray(0, count), start + offset, readAt)) return true
        if (wanted <= options.overlap) break
        offset += wanted - options.overlap
      }
    }
  } finally { buffer.fill(0); w.close(handle) }
  return false
}

function dpapi(encrypt: boolean, data: Buffer, entropy: Buffer): Buffer | null {
  const w = win32(), output: any = {}
  const blob = (value: Buffer) => ({ cbData: value.length, pbData: value })
  const ok = encrypt ? w.protect(blob(data), '', blob(entropy), null, null, 1, output) : w.unprotect(blob(data), null, blob(entropy), null, null, 1, output)
  if (!ok) return null
  // 复制出来再清零释放。不用 koffi.view：它把原生内存包成外部 ArrayBuffer，Electron 的内存沙箱不允许，宿主以 Electron 当 Node 跑时会直接崩溃。
  const result = Buffer.alloc(output.cbData)
  try { w.copyOut(result, output.pbData, result.length) }
  finally { w.copyIn(output.pbData, Buffer.alloc(result.length), result.length); w.localFree(output.pbData) }
  return result
}
/** Windows DPAPI，绑定当前 Windows 用户。 */
export const protect = (data: Buffer, entropy: Buffer) => dpapi(true, data, entropy)
export const unprotect = (data: Buffer, entropy: Buffer) => dpapi(false, data, entropy)
