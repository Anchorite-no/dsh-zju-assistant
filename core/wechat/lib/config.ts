import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { SkillError } from '../../chat/common.mjs'

// 微信聊天读取器各处共用的：错误类型（和钉钉共用 core/chat 的那个，失败结果是 { ok: false, status, message }）、
// 摘要、本机缓存放哪。这里只读微信：不放发送记录、素材库这类状态。
export { SkillError }

export const sha256 = (value: string | Uint8Array) => crypto.createHash('sha256').update(value).digest('hex')

/** Windows 上 DPAPI 加密的库密钥和图片密钥。和 weread-skill 是同一处，两边准备过的密钥可以通用。 */
export const keyCacheDir = () => path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'weread-skill', 'chat-keys')

/** macOS 上编好的读取程序放哪：按源码、权限清单和芯片区分，WECHAT_NATIVE_DIR 可以改。 */
export const nativeDir = () => process.env.WECHAT_NATIVE_DIR || path.join(os.homedir(), 'Library', 'Caches', 'weread-skill', 'native')

/** 读取器的错误码对应的说明。查询、媒体导出各处报错都从这里取，用户看到的说法只写一处。 */
export const explanations: Record<string, string> = {
  wechat_not_running: '电脑版微信没有运行，请打开并登录微信。',
  wechat_database_missing:
    '未找到本机微信的聊天数据。在微信「设置 → 账号与存储」里改过存储位置的，请把聊天数据位置设成那里（命令行用 --data-dir）。',
  wechat_folder_unrecognized:
    '这个文件夹里没有微信聊天数据。请选微信「设置 → 账号与存储」里显示的存储位置，或者它下面 xwechat_files 里的账号文件夹。',
  multiple_wechat_processes: '同时运行了多个微信，请保留一个账号后重试。',
  multiple_wechat_profiles: '找到了多个微信账号的数据，请把聊天数据位置选到正在登录的那个账号的文件夹（xwechat_files 下面那一层）。',
  wechat_key_unavailable: '未取得数据库密钥，请确认微信已登录；当前微信版本也可能不兼容。',
  wechat_offline_key_unavailable: '尚未准备好离线密钥，请打开并登录微信后再试，不要加 --offline。',
  wechat_key_cache_failed: '无法保存由 Windows 当前用户加密保护的密钥缓存。',
  runtime_missing: '应用的 Node 运行时不支持内存数据库，请更新应用。',
  native_module_missing: '缺少读取微信用的 koffi 组件（@koromix/koffi-win32-x64），请重新安装插件。',
  macos_build_failed: '无法编译或签名 Mac 上读微信用的小程序，需要 Xcode 命令行工具（在终端运行 xcode-select --install）。',
  wechat_memory_denied:
    'macOS 不让读取微信进程。请在系统弹出的开发者工具授权里允许；系统完整性保护（SIP）开着时，官方微信多半仍然读不了，这里不会去改系统保护或微信。',
  snapshot_failed: '微信数据库快照未通过校验，请稍后重试。',
  local_reader_failed: '读取本机微信失败。',
  unsupported_platform: '微信聊天读取只支持 Windows 和 macOS。',
  chat_not_found: '没有找到匹配的个人或群聊，请用 chat list / contacts 查询名称和 ID。',
  chat_ambiguous: '名称匹配到多个联系人或群聊，请根据 candidates 使用准确 ID。',
  chat_not_group: '群成员查询需要群聊 ID。',
  chat_kind_unsupported: 'chat 只查个人和群聊；公众号文章请用「微信公众号」。',
  invalid_cursor: '分页游标无效或不属于当前查询，请保持筛选条件不变，或去掉 --cursor 重新查询。',
  message_not_found: '没有找到这条消息，请使用 chat read/search 返回的消息 ID。',
  message_has_no_media: '这条消息没有可导出的媒体或附件。',
  chat_schema_unsupported: '当前微信数据库结构或消息编码无法解析。',
  media_not_local: '这份媒体没有缓存在电脑上，请先在微信中打开或下载它。',
  voice_audio_ambiguous: '找到多段不同的语音数据，无法确定是哪一段。',
  image_key_unavailable: '没有取得图片密钥。请打开并登录微信，在微信里打开这张图片后重试。',
  image_xor_unavailable: '没有找到可验证的图片尾部密钥，请在微信中打开图片后重试。',
  unsupported_image: '无法识别这种图片缓存格式。',
  image_decode_failed: '图片缓存解密失败。',
  media_conversion_failed: '媒体转换失败，已保存的源文件保留在输出目录。',
  sticker_not_found: '这张表情不在微信的收藏或商店表情里。',
  sticker_media_unavailable: '没有找到内容校验通过的表情缓存，微信 CDN 也未返回可用原图。',
}

/** 按错误码报错，说明取自 explanations。 */
export const failWith = (code: string, details?: Record<string, unknown>) =>
  new SkillError(code, explanations[code] ?? explanations.local_reader_failed, details)
