import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { evaluatePluginCompatibility, getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import ToolsService from '@deepseek-ai/dsh-tools'
import * as nativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import Campus from './index.mjs'
import courses from './rows/courses.mjs'

const manifest = file => JSON.parse(fs.readFileSync(new URL(file, import.meta.url), 'utf8'))

test('DSH accepts both packages without exemptions and the development versions match the host', () => {
  const runtime = getDshRuntimeVersion()
  const campus = manifest('../package.json'), bundle = manifest('../bundle/package.json')
  assert.equal(runtime, manifest('../../package.json').dependencies['@deepseek-ai/dsh'])
  for (const pkg of [campus, bundle]) {
    assert.equal(evaluatePluginCompatibility(pkg), undefined)
    assert.ok(evaluatePluginCompatibility(pkg, {}, '0.2.2-rc.5'))
    assert.ok(evaluatePluginCompatibility(pkg, {}, '0.4.0-alpha.1'))
  }
  for (const [name, range] of Object.entries(campus.peerDependencies)) {
    if (!name.startsWith('@deepseek-ai/dsh-')) continue
    assert.equal(range, campus.engines.dsh)
    assert.equal(campus.devDependencies[name], runtime)
  }
})

test('DSH native registry exposes the campus schemas, updates the skill and removes contributions on unload', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-dsh-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const ctx = new Context(), mounted = []
  const mount = async plugin => {
    const fiber = ctx.plugin(plugin)
    mounted.push(fiber)
    await fiber
  }
  t.after(async () => {
    for (const fiber of mounted.reverse()) await fiber.dispose()
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  })
  let describe
  ctx.provide('connection', { fetch: { register: () => () => {} } })
  ctx.provide('systemPrompt', { tools: fn => { describe = fn } })
  await mount(ToolsService)
  await mount(nativeRegistry)
  await mount(SkillRegistry)
  await mount(Campus)
  await mount(courses)
  const skill = async () => (await ctx.skills.get('zju-campus')).content
  assert.deepEqual((await ctx.skills.list()).map(s => s.name), ['zju-campus'])
  assert.match(await skill(), /zhiyun timetable --from .* --to /)
  assert.match(await skill(), /lab grades/)
  assert.ok(describe({}).schemas.some(schema => schema.name === 'zju'))
  const zju = ctx.tools.get('zju')
  const exec = { signal: AbortSignal.timeout(15_000) }
  const { help } = await zju.execute({ args: ['zhiyun', 'timetable', '--help'] }, exec)
  assert.match(help, /--from VALUE.*--to VALUE/)
  await mounted.pop().dispose()
  assert.doesNotMatch(await skill(), /lab grades|zhiyun timetable/)
  await assert.rejects(zju.execute({ args: ['lab', 'grades'] }, exec), /课程与学习/)
  await mounted.pop().dispose()
  assert.deepEqual(ctx.tools.getAll(), [])
  assert.deepEqual(await ctx.skills.list(), [])
})
