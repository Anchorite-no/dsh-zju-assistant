import os from 'node:os'
import { Worker } from 'node:worker_threads'
import { PAGE, decryptPage, decryptRange } from './page-crypto.mjs'

// SQLCipher 页解密。整库解密时把页分段交给多个工作线程并行做（单线程 120 MB 约 1 秒）。
export { PAGE, decryptPage, decryptRange }

// 工作线程池：需要时创建，空闲 2 秒就退出（它们持有的共享内存才能释放）；空闲时不阻止进程退出。
interface Task { input: SharedArrayBuffer; output: SharedArrayBuffer; from: number; to: number; key: Buffer; macKey: Buffer; done: (ok: boolean) => void }
const queue: Task[] = [], idle: Worker[] = []
let pool: Worker[] | undefined, idleTimer: NodeJS.Timeout | undefined
function dispatch() {
  while (queue.length && idle.length) {
    const worker = idle.pop()!, task = queue.shift()!
    worker.ref()
    worker.once('message', (ok: boolean) => {
      task.done(ok); worker.unref(); idle.push(worker); dispatch()
      if (!queue.length && idle.length === pool?.length) idleTimer = setTimeout(() => { pool?.forEach(w => w.terminate()); pool = undefined; idle.length = 0 }, 2000).unref()
    })
    worker.postMessage({ input: task.input, output: task.output, from: task.from, to: task.to, key: task.key, macKey: task.macKey })
  }
}
function workers() {
  clearTimeout(idleTimer)
  if (pool) return
  pool = Array.from({ length: Math.min(8, Math.max(1, os.availableParallelism() - 1)) }, () => {
    const worker = new Worker(new URL('./page-worker.mjs', import.meta.url))
    worker.unref()
    worker.on('error', () => {})
    return worker
  })
  idle.push(...pool)
}

/** 并行解密第 from～to 页。input、output 都要放在 SharedArrayBuffer 里，工作线程直接读写。 */
export async function decryptParallel(input: Buffer, output: Buffer, from: number, to: number, key: Buffer, macKey: Buffer): Promise<boolean> {
  if (to - from < 2000) return decryptRange(input, output, from, to, key, macKey)   // 小库不值得分发
  workers()
  const chunk = 1024, tasks: Promise<boolean>[] = []
  for (let start = from; start <= to; start += chunk)
    tasks.push(new Promise(done => queue.push({ input: input.buffer as SharedArrayBuffer, output: output.buffer as SharedArrayBuffer,
      from: start, to: Math.min(to, start + chunk - 1), key, macKey, done })))
  dispatch()
  return (await Promise.all(tasks)).every(Boolean)
}
