// 应用调用的入口：插件关着时拒绝执行，其余交给 lib/cli.ts（只读查询本机微信，输出一行 JSON）。
// `serve` 是插件聊天监控一轮同步用的：从 stdin 一行一条地收命令，在同一进程里执行，stdin 关了就退出。
import { main, fail } from '../../chat/common.mjs'

const args = process.argv.slice(2)
if (args.length === 1 && args[0] === 'serve' && process.env.WECHAT_CHAT_DISABLED !== '1') {
  const { serve } = await import('../lib/cli.ts')
  await serve()
} else
  await main(async () => {
    if (process.env.WECHAT_CHAT_DISABLED === '1') fail('plugin_disabled', '这个聊天插件已关闭，请先在插件页打开。')
    const { run } = await import('../lib/cli.ts')
    return run(args)
  })
