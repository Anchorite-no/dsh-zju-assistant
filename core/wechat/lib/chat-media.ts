import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { decode } from 'silk-wasm'
import { SkillError, sha256, explanations } from './config.ts'
import { decodeImage } from './wechat/image.ts'
import type { StickerSource } from './stickers.ts'

/** WXGF 预览要的 FFmpeg：用户在 FFMPEG_PATH 里指定的，或者开发时装的 ffmpeg-static。插件不带它，找不到时只有这一种图转不了，别的媒体照常存。 */
function findFfmpeg(): string | null {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH
  try { return createRequire(import.meta.url)('ffmpeg-static') as string | null } catch { return null }
}

interface Resource { kind: string; name?: string; size?: number; path?: string; data?: Buffer; variant?: string; status?: string; sticker?: StickerSource }
interface ResolvedMedia { messageId: string; profilePath: string; resources: Resource[] }

/** 16 位单声道 PCM → WAV。 */
export function wave(pcm: Uint8Array, rate = 24000) {
  const header = Buffer.alloc(44)
  header.write('RIFF'); header.writeUInt32LE(pcm.byteLength + 36, 4); header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34)
  header.write('data', 36); header.writeUInt32LE(pcm.byteLength, 40)
  return Buffer.concat([header, pcm])
}

/** 保留完整的 WXGF 源文件，另生成一张 PNG 首帧预览。WXGF 是包了一层头的 HEVC 码流，见 https://sarv.blog/posts/wxam/ */
export async function wxgfPreview(file: string) {
  const ffmpeg = findFfmpeg()
  if (!ffmpeg || !fs.existsSync(ffmpeg)) throw new SkillError('media_conversion_failed', '这张图是 WXGF 格式，转成能看的图要 FFmpeg：请安装后把它的位置写进环境变量 FFMPEG_PATH。')
  const bytes = fs.readFileSync(file)
  const offset = bytes.indexOf(Buffer.from([0, 0, 0, 1, 0x40, 1]))   // HEVC 码流起点
  if (offset < 0) throw new SkillError('media_conversion_failed', explanations.media_conversion_failed)
  const preview = file.replace(/\.wxgf$/, '.png')
  await new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpeg, ['-v', 'error', '-f', 'hevc', '-i', 'pipe:0', '-frames:v', '1', '-n', preview], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] })
    child.on('error', reject)
    child.on('close', code => code === 0 ? resolve() : reject(new SkillError('media_conversion_failed', explanations.media_conversion_failed)))
    child.stdin.on('error', () => {})
    child.stdin.end(bytes.subarray(offset))
  })
  return preview
}

/** 把一条消息的本地媒体保存到 out 下新建的目录：语音转 WAV，图片解密，表情取原图，其他原样复制。 */
export async function saveMedia(result: ResolvedMedia, out: string) {
  if (!result.resources.some(r => r.path || r.data || r.sticker)) throw new SkillError('media_not_local', explanations.media_not_local)
  const root = path.resolve(out), relative = path.relative(result.profilePath, root)
  if (!relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)))
    throw new SkillError('invalid_input', '请把媒体保存到微信数据目录之外。')
  fs.mkdirSync(root, { recursive: true })
  const directory = fs.mkdtempSync(path.join(root, 'message-' + sha256(result.messageId).slice(0, 10) + '-'))
  const files: Record<string, unknown>[] = [], failed: Record<string, unknown>[] = []
  for (const [i, resource] of result.resources.entries()) {
    const index = i + 1
    if (resource.status) { failed.push({ index, kind: resource.kind, status: resource.status, message: explanations[resource.status] }); continue }
    const prefix = path.join(directory, String(index).padStart(3, '0'))
    try {
      let file: string, preview: string | undefined
      if (resource.kind === 'sticker' && resource.sticker) {
        const { resolveSticker } = await import('./stickers.ts')
        const image = await resolveSticker(resource.sticker, result.profilePath)
        file = prefix + '.' + image.format
        fs.writeFileSync(file, image.bytes, { flag: 'wx' })
        if (image.format === 'wxgf') preview = await wxgfPreview(file)
      } else if (resource.kind === 'voice') {
        const pcm = await decode(resource.data ?? fs.readFileSync(resource.path!), 24000)
        file = prefix + '.wav'
        fs.writeFileSync(file, wave(pcm.data), { flag: 'wx' })
      } else if (resource.kind === 'image' || resource.variant === 'thumbnail' || path.extname(resource.path!).toLowerCase() === '.dat') {
        const image = decodeImage(resource.path!, result.profilePath)
        file = prefix + '.' + image.format
        try { fs.writeFileSync(file, image.bytes, { flag: 'wx' }) } finally { image.bytes.fill(0) }
        if (image.format === 'wxgf') preview = await wxgfPreview(file)
      } else {
        const name = path.basename(resource.name || resource.path!).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[ .]+$/, '').slice(-160)
        file = prefix + '-' + name
        fs.copyFileSync(resource.path!, file, fs.constants.COPYFILE_EXCL)
      }
      files.push({ index, kind: resource.kind, file, ...(preview ? { preview, previewFrames: 1 } : {}), variant: resource.variant, bytes: fs.statSync(file).size })
    } catch (error: any) {
      const status = error instanceof SkillError ? error.status : 'media_export_failed'
      failed.push({ index, kind: resource.kind, status, message: error instanceof SkillError ? error.message : '保存媒体失败。' })
    }
  }
  if (!files.length) throw new SkillError(String(failed[0]?.status ?? 'media_export_failed'), String(failed[0]?.message ?? '没有保存任何媒体。'), { directory, failed })
  return { ok: true, messageId: result.messageId, directory, files, failed, complete: failed.length === 0 }
}
