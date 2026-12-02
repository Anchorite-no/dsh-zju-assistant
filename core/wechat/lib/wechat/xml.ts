// 微信消息里的 XML 只需要元素、属性和文字。这里实现一个小解析器：标签不配对、属性重复这类坏结构返回 null；
// text 是元素开头到第一个子元素之前的文字，没有文字时为 null。
// 微信自己写出的 XML 有几处不合规范，照常读（和以前用 htmlparser2 时一样，2026-12-02 真实数据里约 6.3 万条有 21 条）：
// 根元素里面又出现的 <?xml …?> 声明当作处理指令跳过（大的合并转发常见），认不出的 & 原样保留，根元素结束后的内容不看。
export interface XmlElement { tag: string; attrs: Record<string, string>; text: string | null; children: XmlElement[] }

const named: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }
const invalid = /[\x00-\x08\x0b\x0c\x0e-\x1f￾￿]/

function unescape(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, name: string) => {
    if (Object.hasOwn(named, name)) return named[name]!
    const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : /^#/.test(name) ? Number(name.slice(1)) : NaN
    return code === 9 || code === 10 || code === 13 || (code >= 0x20 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff)
      ? String.fromCodePoint(code) : all
  })
}

export function parseXml(source: unknown): XmlElement | null {
  if (typeof source !== 'string' || invalid.test(source)) return null
  const xml = source.replace(/\r\n?/g, '\n')
  const stack: XmlElement[] = []
  let root: XmlElement | null = null, at = 0
  const addText = (text: string) => {
    const parent = stack.at(-1)
    if (!parent) { if (text.trim()) throw new Error('text outside root'); return }
    if (parent.children.length) return   // 子元素之后的文字（tail）用不到
    parent.text = (parent.text ?? '') + text
  }
  try {
    while (at < xml.length) {
      const open = xml.indexOf('<', at)
      if (open < 0) { addText(unescape(xml.slice(at))); break }
      if (open > at) addText(unescape(xml.slice(at, open)))
      if (xml.startsWith('<!--', open)) { at = xml.indexOf('-->', open + 4); if (at < 0) return null; at += 3; continue }
      if (xml.startsWith('<![CDATA[', open)) {
        const end = xml.indexOf(']]>', open + 9)
        if (end < 0 || !stack.length) return null
        addText(xml.slice(open + 9, end)); at = end + 3; continue
      }
      if (xml.startsWith('<?', open)) {   // XML 声明和处理指令；夹在元素里的声明也跳过
        at = xml.indexOf('?>', open); if (at < 0) return null; at += 2; continue
      }
      if (xml.startsWith('<!', open)) {   // DOCTYPE，只能在根元素之前
        if (root) return null
        at = xml.indexOf('>', open); if (at < 0) return null; at += 1; continue
      }
      if (xml[open + 1] === '/') {
        const end = xml.indexOf('>', open)
        if (end < 0 || stack.pop()?.tag !== xml.slice(open + 2, end).trim()) return null
        if (!stack.length) return root   // 根元素结束：后面的不看
        at = end + 1; continue
      }
      const tag = /^<([^\s/>=<]+)/.exec(xml.slice(open))
      if (!tag || root && !stack.length) return null   // 第二个根元素
      const element: XmlElement = { tag: tag[1], attrs: {}, text: null, children: [] }
      let cursor = open + tag[0].length
      for (;;) {
        const attr = /^\s+([^\s/>=<]+)\s*=\s*("([^"<]*)"|'([^'<]*)')/.exec(xml.slice(cursor, cursor + 65536))
        if (!attr) break
        if (attr[1] in element.attrs) return null
        element.attrs[attr[1]] = unescape((attr[3] ?? attr[4]).replace(/[\t\n]/g, ' '))
        cursor += attr[0].length
      }
      const close = /^\s*(\/?)>/.exec(xml.slice(cursor, cursor + 8))
      if (!close) return null
      stack.at(-1)?.children.push(element)
      root ??= element
      if (!close[1]) stack.push(element)
      else if (!stack.length) return root   // 自闭合的根元素
      at = cursor + close[0].length
    }
  } catch { return null }
  return root && !stack.length ? root : null
}

/** ElementTree 风格的路径：'a/b' 找子元素，'.//a' 找所有后代。 */
export function findAll(element: XmlElement | null | undefined, path: string): XmlElement[] {
  if (!element) return []
  let current = [element], descendants = false
  for (const step of path.split('/')) {
    if (step === '.') continue
    if (step === '') { descendants = true; continue }
    const next: XmlElement[] = []
    const visit = (node: XmlElement) => {
      for (const child of node.children) {
        if (child.tag === step) next.push(child)
        if (descendants) visit(child)
      }
    }
    current.forEach(visit)
    current = next; descendants = false
  }
  return current
}
export const find = (element: XmlElement | null | undefined, path: string) => findAll(element, path)[0] ?? null
/** 找不到元素时为 null；找到但没有文字时为 ''。 */
export const findText = (element: XmlElement | null | undefined, path: string) => { const found = find(element, path); return found ? found.text ?? '' : null }
