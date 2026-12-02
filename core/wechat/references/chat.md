# 本机微信聊天查询

入口为 `node <SKILL>/scripts/wechat.mjs chat <子命令>`。需要 Windows 或 macOS，和应用自带的 Node 24（要有 `node:sqlite` 的内存数据库）。只读本机已同步的数据，不代表手机或云端的完整历史。读取器照 weixin-skill（d96a535）的 TypeScript 读取部分改写，发送、撤回这类要注入微信进程的部分不带。2026-12-02 在 Windows 微信 4.2.1.11 上用真实数据核对过。

## 密钥和解密

微信 4.x 的库是 SQLCipher 4：每页先用 HMAC-SHA512 认证，再 AES-256-CBC 解密，合并 WAL 里校验和正确、已提交的帧；读的过程中库变了就重读。明文只在内存里，直接放进 `node:sqlite` 的内存库，用完清零，不写明文文件。大库（几千页以上）分给几个工作线程并行解密。同一进程里再查同一个库，库文件没变就只解密微信新写入 WAL 的部分。

**Windows**：密钥在运行中的微信进程内存里（只用 `PROCESS_QUERY_INFORMATION | PROCESS_VM_READ` 读，不写、不注入），候选密钥都用该库首页的 HMAC 验过。取到后经 Windows DPAPI（当前用户）加密，以库的完整路径和盐为熵，存到 `%LOCALAPPDATA%/weread-skill/chat-keys/`；之后关着微信也能查，读出来的缓存仍要通过 HMAC 验证。V2 图片的 AES 密钥也这样缓存。调 Win32 用 koffi 的 Windows 平台包（`@koromix/koffi-win32-x64` 等，随插件安装）。

首次在微信登录时执行 `node scripts/wechat.mjs chat search --type text --limit 1`，会为联系人、会话和当前所有消息分库准备密钥。`list/contacts/info/members/read/search` 和 `stickers list` 都可加 `--offline`，完全不碰微信进程。`wechat_offline_key_unavailable` 表示所需的库还没准备、密钥变了或当前 Windows 用户解不开缓存：打开并登录微信，不加 `--offline` 重跑上面的命令。查询不会自动启动微信。关着微信不会同步新消息。删除缓存目录只会清掉离线密钥，下次重新准备，不会删除聊天数据。

微信内存里只有最近打开过的消息分库的密钥。很久没动的旧分库取不到密钥时跳过它，结果带 `partial: true`、`skippedShards` 和 `partialNote`；要的消息分库一个都解不开时整体报错。下载（`download`）要那条消息所在的分库，不跳过。给了 `--since` 时，最后写入（库文件或它的 WAL）比起点早两天以上的分库不读。

**macOS**：第一次用时用 `/usr/bin/clang` 编译 `scripts/macos/memory.c`，`codesign` 临时签名并只给它 `com.apple.security.cs.debugger` 权限，按源码版本存在 `~/Library/Caches/weread-skill/native/`（`WECHAT_NATIVE_DIR` 可以改）。它只接受同一用户的 `WeChat.app` 进程，收到各库首页，扫进程里可读写的内存，候选密钥用 HMAC 认证过才经管道交回；要的库有一个没找到就整体报 `wechat_key_unavailable`。每次都从运行中的微信取密钥，不缓存，`--offline` 报 `invalid_input`。`macos_build_failed` 是编译或签名失败（缺 Xcode 命令行工具时运行 `xcode-select --install`）；`wechat_memory_denied` 是系统不让读微信进程。按 Apple 的说明，调试权限绕不过系统完整性保护，SIP 开着时官方微信多半会这样，这里不改 SIP、不重签名微信、也不操作微信界面。Mac 版只用合成数据测过。

## 账号数据在哪

账号文件夹是 `xwechat_files/<账号>`，里面有 `db_storage/contact/contact.db`。Windows 上先照 `%APPDATA%/Tencent/xwechat/config/*.ini` 第一行记的存储位置找（「设置 → 账号与存储」改过位置的会记在那里），再找 `%APPDATA%/Tencent/xwechat` 和「我的文档」。macOS 读 `~/Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files`。`--data-dir`（插件里是「聊天数据位置」，经 `WECHAT_DATA_DIR` 传入）认账号文件夹、它的 `db_storage`、`xwechat_files` 或它的上一层。找到几个账号时 `profiles` 都列出来，查询报 `multiple_wechat_profiles`，不猜。

## 命令

| 子命令 | 参数与用途 |
|---|---|
| `list` | 会话按最近消息时间倒序；`--kind personal\|group`、`--query 文字` |
| `contacts` | 本地联系人按名称排序；`--query 文字` 匹配名称、昵称、备注、微信号和 ID；可加 `--kind` |
| `info --chat 名称或ID` | 联系人资料与本地会话状态；群聊增加本地群主 ID、成员数和已同步的公告字段 |
| `members --chat 群名或ID` | 本地群成员，含 `groupNickname`、`nameSource`、`isOwner`；可用 `--query` 筛选成员 |
| `read --chat 名称或ID` | 一个会话的消息，按时间倒序 |
| `search [--query 文字]` | 在文本、引用和转发内容中做字面子串搜索；也可以只用 `--type file` 等筛选条件；至少指定一个关键词、会话、发送者、类型或时间条件。不带 `--chat` 时只搜个人和群聊 |
| `download --message 消息ID --out 目录` | 保存这条消息中的本地图片、语音、视频、附件和表情，包括已缓存的转发附件 |
| `stickers list [--query 文字]` | 微信收藏表情和商店表情：`md5`、`caption`（微信自带的说明）、`source`（`favorites` 或 `store`）；`--query` 搜 MD5 和说明 |
| `stickers download --md5 MD5 --out 目录` | 按 MD5 导出一张收藏或商店表情的原图 |

除 `info`、`download` 和 `stickers download` 外都接受 `--limit 1..500`（默认 50）；`list/contacts/members/read/search` 还接受 `--cursor`。结果里的 `hasMore`、`nextCursor` 表示是否还有下一页；继续时保持原筛选条件不变。游标不固定数据库快照，新同步或删除的数据可能改变后续结果。名称先精确匹配，再部分匹配；同名不自动选人，返回 `chat_ambiguous` 和候选 ID。

`read` 与 `search` 还支持：

- `--since`、`--until`：含起点、不含终点。`2026-10-13` 表示 UTC+8 当天零点；也接受 `2026-10-13T15:00:00+08:00` 或 `2026-10-13T07:00:00Z`。查询一整天应把 `until` 写为下一天。
- `--sender 名称或ID`：按发送者筛选。
- `--type 类型`：`text`、`image`、`voice`、`video`、`file`、`link`、`quote`、`forward`、`miniapp`、`channel`、`contact`、`location`、`sticker`、`call`、`system`、`transfer`、`red_packet`、`app`、`unknown`。

```sh
node scripts/wechat.mjs chat read --chat "群名" --since 2026-10-13 --until 2026-10-14 --type text
node scripts/wechat.mjs chat search --chat "联系人 ID" --query "会议" --limit 20
node scripts/wechat.mjs chat members --chat "群 ID" --query "成员名字"
node scripts/wechat.mjs chat search --type file --since 2026-10-01
node scripts/wechat.mjs chat download --message "read/search 返回的 id" --out ./downloads
node scripts/wechat.mjs chat stickers list --query 好的
```

## 返回内容

查询成功结果为 `ok: true`，集合分别在 `chats`、`contacts`、`members`、`messages`、`stickers` 中，单条资料在 `chat` 中。查询结果带 `coverage: "local_synced"`。时间是北京时间的 ISO 字符串（`2026-10-13T15:00:00+08:00`）。

联系人有 `id`、`name`、`nickname`、`remark`、`alias` 和 `kind`。资料字段只描述本地记录；联系人中可能有群成员和历史联系人，不能据此判断好友关系。有群昵称时，成员的 `nameSource` 为 `group`，名称优先使用 `groupNickname`；否则用联系人资料。群消息发送者也带群昵称。成员数与公告可能落后于实时状态。

消息有稳定的 `id`、`chatId`、`chatName`、`sender`、`isSelf`、`sentAt`、`type`、`rawType`、`text`、`contentStatus`，以及定位用的 `database`、`localId`、`serverId`。`id` 形如 `会话ID:服务器ID`，导出用它。64 位服务端消息 ID 和原始类型用字符串表示，避免 JavaScript 精度损失；无法确定的发送者或本人标记为 null。

| 内容 | 当前范围 |
|---|---|
| 文本、压缩文本 | 返回 `text`；支持关键词搜索 |
| 引用回复 | `reference` 包含原消息内容、发送者、时间和服务端 ID |
| 合并转发 | `items` 展开各条内容及嵌套转发，文字参与搜索 |
| @ | 群里真正 @ 了的成员 ID 在 `mentions`；正文里自己打的 `@名字` 只是文字 |
| 链接、小程序、视频号、文件 | 可用标题、简介和链接；小程序包含页面信息，文件包含名称、扩展名和大小 |
| 图片、语音、视频 | 查询返回大小、时长等元数据；用 download 保存实际内容 |
| 表情 | `media.md5`、`media.caption`；用 download 或 `stickers download` 取原图 |
| 位置、名片、通话、支付与系统消息 | 解析已有的对应字段或提示文字，不执行任何交互操作 |
| 撤回、拍一拍 | 撤回的消息原地变成系统消息，带 `revoked: true`，不恢复原内容；拍一拍带 `pat` 的双方 ID |
| 未知应用消息 | 返回类型和可解析的元数据 |

`contentStatus` 为 `parsed`、`metadata_only`、`empty_or_unreadable` 或 `unsupported`，表示消息载荷的解析情况，不能据此判断附件是否已缓存。搜索范围是 `text_and_nested_content`，不执行图片 OCR、语音转写或附件正文解析。附件的 AES 密钥和 CDN 地址只在内部使用，不出现在结果里。

## 媒体下载

`download` 直接使用 read/search 返回的完整消息 ID。所有媒体类型共用此命令，转发消息会逐项提取其中已缓存的附件。输出保存在 `--out` 下新建的消息目录，不覆盖已有文件；`--out` 不能在微信数据目录里面。

- 普通图片恢复为 JPEG、PNG、GIF 或 WebP；微信 WXGF 保存完整源文件，并用 FFmpeg 生成 PNG 首帧预览（要 `FFMPEG_PATH` 指向一个 FFmpeg，找不到时只有预览这一步失败，源文件照常保存）。
- 语音从本地媒体库或转发缓存读取，使用自带的 silk-wasm 转成 24 kHz 单声道 WAV。
- 视频和文件直接复制本地原始内容。只找到图片/视频缩略图时返回 `variant: "thumbnail"`。
- 表情先找账号文件夹里微信的表情缓存，没有时照表情记录里的地址从微信的表情 CDN（`emoji.qpic.cn`、`vweixinf.tc.qq.com` 等几个域名，先试 HTTPS，记录里是 HTTP 的再按原地址取一次，不跟随跳转）取原图；内容的 MD5 和记录的对得上才保存，否则报 `sticker_media_unavailable`。
- 返回 `files`、`failed`、`complete` 和输出目录。部分资源不可用时保留成功文件并列出失败项；全部失败则返回错误。别的附件没有缓存时不从网络下载，也不能恢复已过期的文件。

图片 V1/V2 在内存中解密：V1 用固定密钥；V2 的 AES 密钥在微信进程内存里找（含微信 4.1 的账户 seed 推导），用图片自身验证，Windows 上找到后经 DPAPI 缓存，下次不用微信开着。`image_key_unavailable` 时可在微信中打开图片后重试，`media_not_local` 时先在微信中下载该资源。

## 插件的聊天监控

插件按设置的间隔检查一次。一轮同步用一个读取进程（`wechat.mjs serve`，从 stdin 一行一条地收命令）完成所有聊天的读取和翻页，库只整份解密一次，做完就退出，明文不在内存里久留。这个模式只给插件内部用。

## 常见错误

| status | 处理 |
|---|---|
| `chat_not_found` | 用 `chat list` 或 `chat contacts` 查准确名称 |
| `chat_ambiguous` | 从 `candidates` 选 ID 重试 |
| `invalid_cursor` | 筛选条件和上一页不一致，去掉 `--cursor` 重查 |
| `wechat_not_running`、`wechat_key_unavailable` | 打开并登录电脑版微信 |
| `wechat_offline_key_unavailable` | 打开并登录微信，不加 `--offline` 重查 |
| `multiple_wechat_processes`、`multiple_wechat_profiles` | 只开一个微信；有多个账号数据时用 `--data-dir` 指到正在登录的那个账号的文件夹 |
| `wechat_database_missing`、`wechat_folder_unrecognized` | 用 `--data-dir` 指到微信「设置 → 账号与存储」里的存储位置 |
| `native_module_missing` | 缺少 koffi 的 Windows 平台包，重新安装插件 |
| `media_not_local` | 在微信里点开或下载它后重试 |
| `image_key_unavailable` | 打开微信，在微信里点开这张图片后重试 |
| `sticker_media_unavailable` | 本机没有缓存，CDN 也没给出对得上的原图 |
| `wechat_memory_denied`、`macos_build_failed` | 见上面 macOS 一节 |
| `chat_schema_unsupported`、`snapshot_failed` | 稍后重试，仍失败说明微信版本不兼容 |

一个命令内任一所需数据库读取或校验失败会整体报错；不静默把不完整结果当成功返回（跳过旧分库时有 `partial` 标明）。
