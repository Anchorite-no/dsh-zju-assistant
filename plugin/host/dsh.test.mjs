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
import * as ptcRegistry from '@deepseek-ai/dsh-tool-registry-ptc'
import Campus from './index.mjs'
import courses from './rows/courses.mjs'
import mail from './rows/mail.mjs'

const manifest = file => JSON.parse(fs.readFileSync(new URL(file, import.meta.url), 'utf8'))

test('DSH accepts both packages without exemptions and the development versions match the host', () => {
  const runtime = getDshRuntimeVersion()
  const campus = manifest('../package.json'), bundle = manifest('../bundle/package.json')
  const workspace = manifest('../../package.json')
  assert.equal(runtime, workspace.dependencies['@deepseek-ai/dsh'])
  assert.equal(campus.engines.dsh, bundle.engines.dsh)
  assert.equal(campus.peerDependencies['@deepseek-ai/cordis'], workspace.devDependencies['@deepseek-ai/cordis'])
  for (const pkg of [workspace, campus]) {
    for (const [name, version] of Object.entries(pkg.devDependencies)) {
      if (name.startsWith('@deepseek-ai/dsh-')) assert.equal(version, runtime, name)
    }
  }
  for (const pkg of [campus, bundle]) {
    assert.equal(evaluatePluginCompatibility(pkg), undefined)
    for (const version of ['0.4.0-rc.1', '0.4.0', '0.4.1']) {
      assert.equal(evaluatePluginCompatibility(pkg, {}, version), undefined, version)
    }
    for (const version of ['0.3.0-rc.5', '0.4.0-alpha.3', '0.5.0-alpha.1', '0.5.0']) {
      assert.ok(evaluatePluginCompatibility(pkg, {}, version), version)
    }
  }
  for (const [name, range] of Object.entries(campus.peerDependencies)) {
    if (!name.startsWith('@deepseek-ai/dsh-')) continue
    assert.equal(range, campus.engines.dsh)
    assert.equal(campus.devDependencies[name], runtime)
  }
})

async function mountCampus(t, registry) {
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
  const sections = new Map()
  ctx.provide('connection', { fetch: { register: () => () => {} } })
  ctx.provide('systemPrompt', {
    tools: fn => { describe = fn },
    getSectionOrder: () => 0,
    section: ({ name, text }) => {
      sections.set(name, text)
      return () => { sections.delete(name) }
    },
  })
  if (registry === ptcRegistry) ctx.provide('ptcRuntime', { language: 'typescript', programFormat: 'scoped-repl' })
  await mount(ToolsService)
  await mount(registry)
  await mount(SkillRegistry)
  await mount(Campus)
  return { ctx, mount, unmount: () => mounted.pop().dispose(), describe, sections }
}

test('DSH native registry exposes the campus schemas, updates the skill and removes contributions on unload', async t => {
  const { ctx, mount, unmount, describe } = await mountCampus(t, nativeRegistry)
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
  await unmount()
  assert.doesNotMatch(await skill(), /lab grades|zhiyun timetable/)
  await assert.rejects(zju.execute({ args: ['lab', 'grades'] }, exec), /课程与学习/)
  await unmount()
  assert.deepEqual(ctx.tools.getAll(), [])
  assert.deepEqual(await ctx.skills.list(), [])
})

test('DSH code mode publishes campus tools in the SDK and follows row changes on the next step', async t => {
  const { ctx, mount, unmount, sections } = await mountCampus(t, ptcRegistry)
  const agent = {}
  const sdk = () => sections.get('tools:sdk')({ toolStep: { agent, declarations: ctx.tools.getAll(agent) } })
  assert.deepEqual(ctx.tools.getAll(agent).map(tool => tool.name), ['run_code'])
  assert.match(sdk(), /tools\.zju: /)
  assert.doesNotMatch(sdk(), /tools\.campus_mail: /)
  await mount(mail)
  assert.match(sdk(), /tools\.campus_mail: /)
  await unmount()
  assert.doesNotMatch(sdk(), /tools\.campus_mail: /)
  await unmount()
  assert.doesNotMatch(sdk(), /tools\.zju: /)
})
