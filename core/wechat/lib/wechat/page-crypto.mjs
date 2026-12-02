import crypto from 'node:crypto'

// SQLCipher 4 的页解密。写成 .mjs：解密工作线程（page-worker.mjs）也加载它，工作线程不经 ts-loader，
// 插件从 npm 装好后 core 在 node_modules 里，那里的 .ts 只有挂了 ts-loader 的线程能跑。
export const PAGE = 4096

/**
 * 解密一页：先验 HMAC-SHA512，再 AES-256-CBC。第一页的前 16 字节是盐，解密后换回 SQLite 文件头。失败返回 null。
 * @param {Buffer} data @param {number} offset @param {number} number @param {Buffer} key @param {Buffer} macKey
 * @returns {Buffer | null}
 */
export function decryptPage(data, offset, number, key, macKey) {
  const skip = number === 1 ? 16 : 0, pageNumber = Buffer.alloc(4)
  pageNumber.writeUInt32LE(number)
  const mac = crypto.createHmac('sha512', macKey).update(data.subarray(offset + skip, offset + 4032)).update(pageNumber).digest()
  if (!crypto.timingSafeEqual(mac, data.subarray(offset + 4032, offset + PAGE))) return null
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, data.subarray(offset + 4016, offset + 4032)).setAutoPadding(false)
  const page = Buffer.alloc(PAGE)
  Buffer.concat([decipher.update(data.subarray(offset + skip, offset + 4016)), decipher.final()]).copy(page, skip)
  if (number === 1) page.write('SQLite format 3\0', 'latin1')
  return page
}

/**
 * 解密第 from～to 页（库文件里第 n 页在 (n-1)*4096），写进 output 的同一位置。有页校验失败就返回 false。
 * @param {Buffer} input @param {Buffer} output @param {number} from @param {number} to @param {Buffer} key @param {Buffer} macKey
 * @returns {boolean}
 */
export function decryptRange(input, output, from, to, key, macKey) {
  for (let n = from; n <= to; n++) {
    const page = decryptPage(input, (n - 1) * PAGE, n, key, macKey)
    if (!page) return false
    page.copy(output, (n - 1) * PAGE)
    page.fill(0)
  }
  return true
}
