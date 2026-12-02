import { parentPort } from 'node:worker_threads'
import { decryptRange } from './page-crypto.mjs'

// 解密线程：在共享内存里解密一段页。
parentPort.on('message', ({ input, output, from, to, key, macKey }) => {
  let ok = false
  try { ok = decryptRange(Buffer.from(input), Buffer.from(output), from, to, Buffer.from(key), Buffer.from(macKey)) } catch {}
  parentPort.postMessage(ok)
})
