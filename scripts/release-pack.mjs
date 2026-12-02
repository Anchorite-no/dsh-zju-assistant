/**
 * 发版打包：核对版本号，打出两个 npm 包，留下清单、校验值和一页摘要。发版工作流（.github/workflows/release.yml）用它，本机发版前也可以照样跑一遍对结果。
 * 每个包先 npm pack --dry-run 出清单（prepack 照常构建、拷 core、查发布范围），再真打包；两次的清单和 integrity 要一字不差，发出去的就是清单里的那些文件。
 * 联网时再和 npm 上的 latest 逐个文件比，增删和大小变了的写进摘要；npm 上已经有这个版本时比 integrity。
 * 用法：node scripts/release-pack.mjs --version X.Y.Z --out <目录> [--commit <sha>] [--verify-log <npm run verify 的输出>] [--offline]
 * 产出都在 --out 下：两个 .tgz、pack-campus-dry.json、pack-bundle-dry.json、pack-campus.json、pack-bundle.json、release-manifest.json、summary.md。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { values: args } = parseArgs({
  options: { version: { type: 'string' }, out: { type: 'string' }, commit: { type: 'string' }, 'verify-log': { type: 'string' }, offline: { type: 'boolean' } },
})
if (!args.version || !args.out) throw new Error('用法：node scripts/release-pack.mjs --version X.Y.Z --out <目录> [--commit <sha>] [--verify-log <文件>] [--offline]')
const version = args.version
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) throw new Error(`版本号要写成 X.Y.Z：${version}`)
const out = path.resolve(args.out)

/** 先发实现包，再发依赖它的组合包。 */
const PACKAGES = [
  { key: 'campus', dir: 'plugin', name: 'dsh-zju-campus' },
  { key: 'bundle', dir: 'plugin/bundle', name: 'dsh-zju-assistant' },
]

const git = (...argv) => {
  const result = spawnSync('git', argv, { cwd: root, encoding: 'utf8', windowsHide: true })
  return result.status === 0 ? result.stdout.trim() : null
}
const npmCli = [
  process.env.npm_execpath,
  path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
].find(file => file && file.endsWith('npm-cli.js') && fs.existsSync(file))
if (!npmCli) throw new Error('找不到 npm（npm-cli.js），请用 Node 自带的 npm。')
/** 跑 npm，标准输出拿回来解析，生命周期脚本的输出和进度照常打到标准错误。 */
function npm(argv, cwd) {
  const result = spawnSync(process.execPath, [npmCli, ...argv], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true, maxBuffer: 64 << 20 })
  if (result.status !== 0) throw new Error(`npm ${argv.join(' ')} 失败（${result.status}），在 ${cwd}`)
  return result.stdout
}
/** prepack 里脚本自己 console.log 的话（「core 已拷到」「发布文件检查通过」）也在标准输出，排在 JSON 前面：转到标准错误，只解析后面的 JSON。 */
const packJson = stdout => {
  const start = stdout.search(/^\[$/m)
  if (start < 0) throw new Error(`npm pack --json 没有输出 JSON：\n${stdout}`)
  if (start > 0) process.stderr.write(stdout.slice(0, start))
  const parsed = JSON.parse(stdout.slice(start))
  if (!Array.isArray(parsed) || parsed.length !== 1) throw new Error('npm pack --json 的输出不是一个包。')
  return parsed[0]
}

// 版本号：四个 package.json、锁文件和组合包对实现包的依赖都得是这次要发的版本。
const read = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'))
const lock = read('package-lock.json'), bundle = read('plugin/bundle/package.json')
const found = {
  'package.json 的 version': read('package.json').version,
  'package-lock.json 的 version': lock.version,
  'package-lock.json 的 packages[""].version': lock.packages?.['']?.version,
  'plugin/package.json 的 version': read('plugin/package.json').version,
  'plugin/bundle/package.json 的 version': bundle.version,
  'plugin/bundle/package.json 对 dsh-zju-campus 的依赖': bundle.dependencies?.['dsh-zju-campus'],
}
const wrong = Object.entries(found).filter(([, value]) => value !== version)
if (wrong.length) throw new Error(`版本号和要发的 ${version} 对不上：\n${wrong.map(([where, value]) => `  ${where}：${value}`).join('\n')}`)
for (const pkg of PACKAGES) {
  const name = read(`${pkg.dir}/package.json`).name
  if (name !== pkg.name) throw new Error(`${pkg.dir}/package.json 的包名是 ${name}，不是 ${pkg.name}。`)
}

// 工作区要和提交一致：改过的跟踪文件、没跟踪也没忽略的文件都可能被打进包里。
const status = git('status', '--porcelain')
if (status === null) console.warn('不在 Git 仓库里，跳过工作区检查。')
else if (status) throw new Error(`工作区有没提交的改动，打出来的包会和提交对不上：\n${status}`)
const commit = args.commit || git('rev-parse', 'HEAD')
if (args.commit && git('rev-parse', 'HEAD') !== args.commit) throw new Error(`当前检出的不是 ${args.commit}。`)

fs.mkdirSync(out, { recursive: true })
const results = []
for (const pkg of PACKAGES) {
  const cwd = path.join(root, pkg.dir)
  console.error(`\n== npm pack --dry-run：${pkg.name}`)
  const dry = packJson(npm(['pack', '--dry-run', '--json'], cwd))
  fs.writeFileSync(path.join(out, `pack-${pkg.key}-dry.json`), JSON.stringify([dry], null, 2) + '\n')
  console.error(`\n== npm pack：${pkg.name}`)
  const real = packJson(npm(['pack', '--json', '--pack-destination', out], cwd))
  fs.writeFileSync(path.join(out, `pack-${pkg.key}.json`), JSON.stringify([real], null, 2) + '\n')
  if (real.name !== pkg.name || real.version !== version) throw new Error(`打出来的是 ${real.name}@${real.version}，不是 ${pkg.name}@${version}。`)
  const listing = p => p.files.map(file => `${file.path}\t${file.size}\t${file.mode}`).join('\n')
  if (listing(dry) !== listing(real)) throw new Error(`${pkg.name} 两次打包的文件清单不一样，先查清楚再发。`)
  if (dry.integrity !== real.integrity) throw new Error(`${pkg.name} 两次打包的 integrity 不一样（${dry.integrity} / ${real.integrity}），先查清楚再发。`)
  const data = fs.readFileSync(path.join(out, real.filename))
  const integrity = 'sha512-' + crypto.createHash('sha512').update(data).digest('base64')
  if (integrity !== real.integrity) throw new Error(`${real.filename} 落盘后的 integrity 和 npm pack 报的不一样。`)
  results.push({
    name: pkg.name, version, filename: real.filename, files: real.files.length, size: real.size, unpackedSize: real.unpackedSize,
    integrity, sha256: crypto.createHash('sha256').update(data).digest('hex'), listing: real.files,
  })
}

// 和 npm 上的比：这个版本已经有了就比 integrity，没有就和 latest 逐个文件比。
if (!args.offline) {
  for (const result of results) {
    const response = await fetch(`https://registry.npmjs.org/${result.name}`, { headers: { accept: 'application/vnd.npm.install-v1+json' }, signal: AbortSignal.timeout(30_000) })
    if (!response.ok) throw new Error(`读不到 npm 上 ${result.name} 的版本信息（HTTP ${response.status}）。`)
    const doc = await response.json()
    const published = doc.versions?.[version]?.dist?.integrity
    if (published) result.published = { integrity: published, same: published === result.integrity }
    const latest = doc['dist-tags']?.latest
    if (!latest || latest === version) continue
    console.error(`\n== 读 npm 上的 ${result.name}@${latest} 的清单`)
    const before = new Map(packJson(npm(['pack', `${result.name}@${latest}`, '--dry-run', '--json'], out)).files.map(file => [file.path, file.size]))
    const after = new Map(result.listing.map(file => [file.path, file.size]))
    result.against = {
      version: latest,
      added: [...after.keys()].filter(file => !before.has(file)),
      removed: [...before.keys()].filter(file => !after.has(file)),
      resized: [...after].filter(([file, size]) => before.has(file) && before.get(file) !== size).map(([file]) => file),
    }
  }
}

/** 从 node --test 的 spec 输出里取总数和跳过的项（「﹣ 名字 (耗时) # 原因」）。 */
function readVerifyLog(file) {
  const text = fs.readFileSync(file, 'utf8')
  const count = key => Number(text.match(new RegExp(`^ℹ ${key} (\\d+)$`, 'm'))?.[1] ?? NaN)
  const skipped = [...text.matchAll(/^\s*﹣ (.+) \([\d.]+m?s\)(?: # (.*))?$/gm)]
    .map(match => ({ name: match[1], reason: match[2] && match[2] !== 'SKIP' ? match[2] : '测试没写原因' }))
  return { tests: count('tests'), pass: count('pass'), fail: count('fail'), cancelled: count('cancelled'), skipped: count('skipped'), todo: count('todo'), list: skipped }
}
const verify = args['verify-log'] ? readVerifyLog(args['verify-log']) : null

const npmVersion = npm(['--version'], root).trim()
const manifest = {
  version, commit, node: process.version, npm: npmVersion, verify: verify && { ...verify, list: undefined, skippedTests: verify.list },
  packages: results.map(({ listing, ...rest }) => rest),
}
fs.writeFileSync(path.join(out, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n')

const bytes = n => `${n.toLocaleString('en-US')} B`
const lines = [
  `## ${version} 的发版清单`, '',
  `提交 \`${commit ?? '未知'}\`，Node ${process.version}，npm ${npmVersion}。`, '',
  '| 包 | 文件数 | 压缩后 | 解开后 |', '| --- | --- | --- | --- |',
  ...results.map(r => `| \`${r.name}@${r.version}\` | ${r.files} | ${bytes(r.size)} | ${bytes(r.unpackedSize)} |`), '',
  ...results.flatMap(r => [`- \`${r.filename}\``, `  - SHA-256 \`${r.sha256}\``, `  - integrity \`${r.integrity}\``]), '',
]
if (verify) {
  lines.push('### npm run verify', '', `${verify.tests} 项，${verify.pass} 通过，${verify.fail} 失败，${verify.cancelled} 取消，${verify.skipped} 跳过。`, '')
  if (verify.list.length) lines.push('跳过的项（原因是测试自己写的）：', '', ...verify.list.map(item => `- ${item.name}：${item.reason}`), '')
}
if (!args.offline) {
  lines.push('### 和 npm 上的版本比', '')
  for (const r of results) {
    if (r.published) lines.push(`- \`${r.name}@${version}\` npm 上已经有了，integrity ${r.published.same ? '和这次打的一致' : `**不一致**（npm 上是 \`${r.published.integrity}\`）`}。`)
    else if (!r.against) lines.push(`- \`${r.name}\`：npm 上还没有可比的版本。`)
    else {
      const { version: v, added, removed, resized } = r.against
      lines.push(`- \`${r.name}\` 比 ${v}：新增 ${added.length} 个文件，删掉 ${removed.length} 个，大小变了 ${resized.length} 个。`)
      for (const [label, files] of [['新增', added], ['删掉', removed], ['大小变了', resized]]) {
        if (files.length) lines.push(`  - ${label}：${files.slice(0, 30).map(file => `\`${file}\``).join('、')}${files.length > 30 ? ` 等 ${files.length} 个` : ''}`)
      }
    }
  }
  lines.push('')
}
lines.push('### npm pack --dry-run 清单', '')
for (const r of results) {
  lines.push(`<details><summary>${r.name}（${r.files} 个文件）</summary>`, '', '```', ...r.listing.map(file => `${String(file.size).padStart(9)}  ${file.path}`), '```', '', '</details>', '')
}
fs.writeFileSync(path.join(out, 'summary.md'), lines.join('\n'))
console.error(`\n打包完成，清单和摘要在 ${out}`)
for (const r of results) console.error(`  ${r.filename}  ${r.files} 个文件  sha256 ${r.sha256}`)
