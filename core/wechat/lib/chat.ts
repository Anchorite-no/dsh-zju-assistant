import { wechatProfile } from './wechat/profile.ts'
import { queryChat, type Query } from './wechat/query.ts'
import { saveMedia } from './chat-media.ts'

export const messageTypes = ['text', 'image', 'voice', 'video', 'file', 'link', 'quote', 'forward', 'miniapp', 'channel', 'contact', 'location', 'sticker', 'call', 'system', 'transfer', 'red_packet', 'app', 'unknown']

/** core/chat/common.mjs 的 argumentsFor 解析出来的参数：since、until 是毫秒。 */
export interface ParsedQuery {
  op: Query['op']; limit: number; chat?: string; query?: string; sender?: string; kind?: string; type?: string
  since?: number; until?: number; cursor?: string; message?: string; out?: string; offline?: boolean
}

/**
 * 换成读取器的查询：时间换成 Unix 秒。create_time 是整秒，向上取整后「>= 起点」「< 终点」和按毫秒比较的结果一样。
 * 只带查询条件，--data-dir、--profile 这类不进分页游标的范围。
 */
export function readerQuery(parsed: ParsedQuery): Query {
  const query: Query = { op: parsed.op, limit: parsed.limit }
  for (const key of ['chat', 'query', 'sender', 'kind', 'type', 'cursor', 'message'] as const) if (parsed[key] !== undefined) query[key] = parsed[key]
  for (const key of ['since', 'until'] as const) if (parsed[key] !== undefined) query[key] = Math.ceil(parsed[key]! / 1000)
  if (parsed.offline) query.offline = true
  return query
}

/** 跑一条 chat 查询；download 再把媒体存到 out。dataDir 是选定的聊天数据位置，空的时候自己找。 */
export async function chatQuery(parsed: ParsedQuery, dataDir?: string) {
  const result = await queryChat(readerQuery(parsed), wechatProfile(dataDir))
  // 跳过了微信近来没打开过、内存里没有密钥的旧消息库：结果不全，照实交代。
  if (result.partial)
    result.partialNote = `有 ${result.skippedShards} 个较早的聊天记录库这次没能解开（微信最近没有打开过它），结果里少了那一段时间的消息。只查最近的消息时加 --since 就不会碰到它。`
  return parsed.op === 'download' ? saveMedia(result, parsed.out!) : result
}
