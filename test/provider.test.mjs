import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply, Config, droidArgv, droidSelection } from '../lib/index.js'
import { classify, pickOption } from '../lib/permission.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const fakeAgent = path.join(here, 'fake-agent.mjs')
const scratch = mkdtempSync(path.join(process.env.TEST_TMP ?? tmpdir(), 'sdroid-'))
const workspace = path.join(scratch, 'ws')
mkdirSync(workspace)

function shimSpawn(spawned, env) {
  return (spec) => {
    spawned.push(spec)
    const child = spawn(process.execPath, [fakeAgent], { cwd: spec.cwd, env: { PATH: process.env.PATH, ...env, ...spec.env }, stdio: ['pipe', 'pipe', 'inherit'] })
    const done = new Promise((resolve) => child.on('exit', (exitCode, signal) => resolve({ exitCode, signal })))
    let exited = false
    done.then(() => { exited = true })
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      done,
      terminate() { child.kill('SIGTERM') },
      async waitForExit(signal) {
        if (exited) return true
        return await new Promise((resolve) => {
          done.then(() => resolve(true))
          signal?.addEventListener('abort', () => resolve(false), { once: true })
        })
      },
    }
  }
}

function setup({ env = {}, config = {}, services = {} } = {}) {
  const spawned = []
  const logs = []
  const activations = []
  const tools = []
  const listeners = {}
  let provider
  const ctx = {
    subagents: { registerProvider(p) { provider = p }, startActivation: async (spec) => { activations.push(spec); return { name: spec.name ?? 'agent-1' } } },
    tools: { register(def) { tools.push(def); return () => {} } },
    effect: (fn) => { const off = fn(); return typeof off === 'function' ? off : () => {} },
    subprocess: { spawn: services.spawn ?? shimSpawn(spawned, env) },
    logger: { warn(...args) { logs.push(args) }, info() {} },
    on: (name, fn) => { listeners[name] = fn; return () => {} },
    get: (name) => services[name],
  }
  apply(ctx, Config({ command: 'droid', modelCatalog: false, ...config }))
  return { logs, provider, spawned, activations, tools, listeners }
}

const session = { id: 'parent', header: { cwd: workspace } }
const parent = { session }
const request = (extra = {}) => ({ cwd: workspace, prompt: [{ type: 'text', text: 'hi' }], parent, signal: new AbortController().signal, ...extra })
const text = (result) => result.output.map((b) => b.text).join('')

test('argv carries acp output and optional model flags', () => {
  assert.deepEqual(droidArgv(Config({})), ['droid', 'exec', '--output-format', 'acp'])
  assert.deepEqual(droidArgv(Config({ model: 'm', reasoningEffort: 'high', extraArgs: ['--x'] })),
    ['droid', 'exec', '--output-format', 'acp', '--x'])
})

test('per-call model and effort override configured defaults', async () => {
  assert.deepEqual(droidSelection(Config({ model: 'a', reasoningEffort: 'low' }), { model: 'b' }), { model: 'b', reasoningEffort: 'low' })
  assert.deepEqual(droidSelection(Config({}), {}), { model: undefined, reasoningEffort: undefined })
  const { provider } = setup({ env: { FAKE_MODE: 'ok' }, config: { reasoningEffort: 'low' } })
  const run = await provider.start(request({ agentOptions: { provider: 'droid', model: 'claude-fable-5.2' } }))
  const result = await run.result
  await run.dispose()
  assert.match(text(result), /model=claude-fable-5\.2 effort=low$/)
  await assert.rejects(provider.start(request({ agentOptions: { model: '--skip-permissions-unsafe' } })), /category: configuration/)
  await assert.rejects(provider.start(request({ agentOptions: { model: 'no-such-model' } })), /stage: set-model; category: configuration/)
})

test('subagent_droid tool forwards model and effort through startActivation', async () => {
  const { tools, activations } = setup()
  assert.equal(tools.length, 2)
  const tool = tools[0]
  assert.equal(tool.name, 'subagent_droid')
  const exec = { agent: parent, signal: new AbortController().signal }
  const out = await tool.execute({ description: 'scan', prompt: 'do it', model: 'claude-opus-5', reasoning_effort: 'xhigh', name: 'scan-1' }, exec)
  assert.equal(JSON.stringify(out).includes('scan-1'), true)
  assert.equal(activations[0].provider, 'droid')
  assert.equal(activations[0].delivery, 'parent')
  assert.deepEqual(activations[0].agentOptions, { provider: 'droid', model: 'claude-opus-5', reasoningEffort: 'xhigh' })
  await tool.execute({ description: 'plain', prompt: 'x' }, exec)
  assert.equal('agentOptions' in activations[1], false)
  await assert.rejects(async () => tool.execute({ description: 'bad', prompt: 'x', model: '-rf' }, exec))
})

test('startup reads the Droid model catalog once and lists it in the tool description', async () => {
  let key
  const credentials = { resolve: async () => (key ? { value: key, source: 'file' } : undefined) }
  const { tools, spawned, listeners } = setup({ env: { FAKE_MODE: 'ok' }, services: { credentials }, config: { modelCatalog: true } })
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(spawned.length, 0, 'no probe without a key')
  assert.equal(tools.length, 2)
  assert.doesNotMatch(tools[0].description, /Fable 5\.2/)
  key = 'fk-later'
  listeners['credentials/reference-updated']('FACTORY_API_KEY')
  for (let i = 0; i < 100 && tools.length < 3; i++) await new Promise((r) => setTimeout(r, 20))
  assert.equal(spawned.length, 1)
  assert.equal(tools.length, 3)
  assert.deepEqual(spawned[0].stdio.stderr, { maxBytes: 1 })
  const description = tools[2].description
  assert.match(description, /\nclaude-opus-5-5 \(default\) 1\.6x \[low\|medium\*\|high\]/)
  assert.match(description, /\nclaude-fable-5\.2 3\.2x \[low\|high\*\]/)
  listeners['credentials/reference-updated']('FACTORY_API_KEY')
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(spawned.length, 1, 'catalog is read only once')
})

test('classify mirrors DSH policy', () => {
  const ws = { mode: 'workspace-write', workspaceRoot: workspace }
  assert.equal(classify({ permission: 'dsh', kind: 'read', paths: [], sandbox: undefined }), 'allow')
  assert.equal(classify({ permission: 'dsh', kind: 'edit', paths: [path.join(workspace, 'a/b.txt')], sandbox: ws }), 'allow')
  assert.equal(classify({ permission: 'dsh', kind: 'edit', paths: [path.join(workspace, '../escape.txt')], sandbox: ws }), 'ask')
  assert.equal(classify({ permission: 'dsh', kind: 'edit', paths: [], sandbox: ws }), 'ask')
  assert.equal(classify({ permission: 'dsh', kind: 'edit', paths: [path.join(workspace, 'a')], sandbox: { ...ws, mode: 'read-only' } }), 'ask')
  assert.equal(classify({ permission: 'dsh', kind: 'execute', paths: [], sandbox: ws }), 'ask')
  assert.equal(classify({ permission: 'dsh', kind: 'execute', paths: [], sandbox: { ...ws, mode: 'danger-full-access' } }), 'allow')
  assert.equal(classify({ permission: 'reject', kind: 'execute', paths: [], sandbox: undefined }), 'deny')
  assert.equal(classify({ permission: 'reject', kind: 'search', paths: [], sandbox: undefined }), 'allow')
  assert.equal(classify({ permission: 'allow', kind: 'execute', paths: [], sandbox: undefined }), 'allow')
  assert.equal(pickOption([{ optionId: 'x', kind: 'allow_always' }, { optionId: 'y', kind: 'allow_once' }], true), 'y')
  assert.equal(pickOption([{ optionId: 'x', kind: 'allow_always' }], false), undefined)
})

test('a run returns the streamed answer and forwards the stored key', async () => {
  const credentials = { resolve: async (ref) => (ref === 'FACTORY_API_KEY' ? { value: 'fk-stored', source: 'file' } : undefined) }
  const { provider, spawned } = setup({ env: { FAKE_MODE: 'ok' }, services: { credentials } })
  const run = await provider.start(request())
  const result = await run.result
  await run.dispose()
  assert.equal(result.stopReason, 'completed')
  assert.equal(text(result), 'Hello world key=fk-stored mode=normal model=claude-opus-5-5 effort=medium')
  assert.deepEqual(spawned[0].argv, ['droid', 'exec', '--output-format', 'acp'])
  assert.equal(spawned[0].cwd, workspace)
  assert.deepEqual(spawned[0].stdio.stderr, { maxBytes: 1 })
})

test('startup fails closed when Droid does not offer the configured mode', async () => {
  const { provider } = setup({ env: { FAKE_MODE: 'nomodes' } })
  await assert.rejects(provider.start(request()), /stage: set-mode; category: configuration/)
})

test('session/new auth failure rejects startup with a safe message', async () => {
  const { provider } = setup({ env: { FAKE_MODE: 'auth' } })
  await assert.rejects(provider.start(request()), (error) => {
    assert.match(error.message, /provider: Droid; stage: new-session; category: authentication\)/)
    return true
  })
})

for (const [name, kind, file, services, expected] of [
  ['workspace edit passes', 'edit', 'ok.txt', { sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: workspace }) } }, '"optionId":"a1"'],
  ['execute without approval service is denied', 'execute', '', { sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: workspace }) } }, '"optionId":"r1"'],
  ['execute approved once passes', 'execute', '', { approval: { request: async () => 'allowed-once' } }, '"optionId":"a1"'],
  ['approval throwing (turn closed) is denied', 'execute', '', { approval: { request: async () => { throw new Error('outside an open turn') } } }, '"optionId":"r1"'],
]) {
  test(`permission: ${name}`, async () => {
    const env = { FAKE_MODE: 'permit', FAKE_KIND: kind, ...(file ? { FAKE_PATH: path.join(workspace, file) } : {}) }
    const { provider } = setup({ env, services })
    const run = await provider.start(request())
    const result = await run.result
    await run.dispose()
    assert.equal(result.stopReason, 'completed')
    assert.ok(text(result).includes(expected), text(result))
    if (expected.includes('r1')) assert.match(result.diagnostic ?? '', /Droid permission \(policy: dsh; request: execute; decision: denied/)
  })
}

test('approval request carries the parent agent and a readable reason', async () => {
  let seen
  const approval = { request: async (req) => { seen = req; return 'rejected' } }
  const { provider } = setup({ env: { FAKE_MODE: 'permit', FAKE_KIND: 'execute' }, services: { approval } })
  const run = await provider.start(request())
  const result = await run.result
  await run.dispose()
  assert.equal(seen.agent, parent)
  assert.equal(seen.toolName, 'subagent_droid')
  assert.match(seen.reason, /Droid subagent requests execute: do thing/)
  assert.match(result.diagnostic, /reason: rejected/)
})

test('cancellation settles as aborted and disposes the child', async () => {
  const { provider } = setup({ env: { FAKE_MODE: 'hang' } })
  const controller = new AbortController()
  const run = await provider.start(request({ signal: controller.signal }))
  controller.abort()
  const result = await run.result
  await run.dispose()
  assert.equal(result.stopReason, 'aborted')
})

function batchFixture({ text = '', lossy = false, exitCode = 0, hang = false } = {}) {
  const specs = []
  let terminated = 0, waited = 0, lookups = 0
  const f = setup({ config: { extraArgs: ['--do-not-forward'], permission: 'allow' }, services: {
    credentials: { resolve() { lookups++ } },
    spawn(spec) {
      specs.push(spec)
      return {
        collected: { stdout: { readFrom: () => ({ text, lossy }) } },
        done: hang ? new Promise(() => {}) : Promise.resolve({ exitCode, signal: null }),
        terminate() { terminated++ }, async waitForExit() { waited++; return true },
      }
    },
  } })
  return { ...f, specs, calls: () => ({ terminated, waited, lookups }) }
}

for (const backend of ['codex', 'claude']) {
  test(`subagent_cli ${backend}: restricted flags, no Droid secrets, final answer only`, async () => {
    const f = batchFixture({ text: backend === 'claude'
      ? JSON.stringify({ type: 'result', subtype: 'success', result: '最终结果', other: 'private' })
      : [{ type: 'turn.started' }, { type: 'item.completed', item: { type: 'agent_message', text: 'private' } },
        { type: 'item.completed', item: { type: 'agent_message', text: '最终结果' } }, { type: 'turn.completed' }].map(e => JSON.stringify(e)).join('\n') })
    const tool = f.tools.find(t => t.name === 'subagent_cli')
    await tool.execute({ backend, prompt: '--private-prompt', description: 'test', model: 'test-model', reasoning_effort: 'high' }, { agent: parent, signal: request().signal })
    const activation = f.activations[0]
    assert.deepEqual(activation.agentOptions, { provider: 'droid', backend, model: 'test-model', reasoningEffort: 'high' })
    const run = await f.provider.start(request(activation))
    assert.equal(text(await run.result), '最终结果')
    await run.dispose()
    const [spec] = f.specs
    assert.equal(spec.stdio.stdin.data, '--private-prompt')
    assert.equal(spec.cwd, workspace)
    assert.equal(f.calls().lookups, 0)
    assert.equal(spec.env, undefined)
    assert.equal(spec.argv[0], backend)
    assert.ok(spec.argv.includes('test-model'))
    assert.doesNotMatch(spec.argv.join(' '), /private-prompt|do-not-forward|bypass|danger|workspace-write/)
    if (backend === 'codex') {
      assert.match(spec.argv.join(' '), /--sandbox read-only -c approval_policy="never"/)
      assert.match(spec.argv.join(' '), /--disable shell_tool/)
    } else {
      assert.match(spec.argv.join(' '), /--restricted --strict-mcp-config/)
      assert.match(spec.argv.join(' '), /--permission-mode dontAsk --permission-prompts none --tools Read,Glob,Grep/)
    }
  })
}

test('generic Droid keeps old options; disabled tools, invalid backend and flag injection fail closed', async () => {
  const f = batchFixture()
  const tool = f.tools[1], exec = { agent: parent, signal: request().signal }
  const args = { description: 'test', prompt: 'hi' }
  await tool.execute({ ...args, backend: 'droid' }, exec)
  assert.equal(f.activations[0].provider, 'droid')
  assert.equal(f.activations[0].agentOptions, undefined)
  for (const backend of [undefined, 'unknown', '__proto__']) await assert.rejects(async () => tool.execute({ ...args, backend }, exec))
  for (const agentOptions of [{ backend: 'claude', model: '--bad' }, { backend: 'codex', reasoningEffort: 'custom' }, { backend: 'xyz' }, { backend: ['claude'] }]) {
    await assert.rejects(f.provider.start(request({ agentOptions })))
  }
  assert.equal(f.specs.length, 0)
  const disabled = setup({ config: { toolName: '' } })
  assert.equal(disabled.tools.length, 0)
  await assert.rejects(disabled.provider.start(request({ agentOptions: { backend: 'codex' } })), /disabled/)
  assert.equal(setup({ config: { cliToolName: '' } }).tools.length, 1)
  assert.equal(setup({ config: { toolName: 'subagent_cli' } }).tools.length, 1)
})

test('batch cancellation is prompt and disposal is idempotent', async () => {
  const f = batchFixture({ hang: true })
  const abort = new AbortController()
  const run = await f.provider.start(request({ signal: abort.signal, agentOptions: { backend: 'codex' } }))
  abort.abort()
  assert.equal((await run.result).stopReason, 'aborted')
  await Promise.all([run.dispose(), run.dispose()])
  assert.deepEqual(f.calls(), { terminated: 1, waited: 1, lookups: 0 })
})

test('broken, truncated, incomplete and failed CLI outputs are not disclosed', async () => {
  for (const [backend, opts] of [
    ['codex', { text: 'private' }], ['codex', { text: '{"type":"item.completed","item":{"type":"agent_message","text":"private"}}' }],
    ['claude', { text: '{"type":"result","subtype":"success","result":"private"}', lossy: true }],
    ['claude', { text: '{"type":"result","subtype":"error","result":"private"}' }], ['claude', { text: 'private', exitCode: 1 }],
  ]) {
    const f = batchFixture(opts)
    const run = await f.provider.start(request({ agentOptions: { backend } }))
    const result = await run.result
    await run.dispose()
    assert.equal(result.stopReason, 'error')
    assert.doesNotMatch(JSON.stringify([result, f.logs]), /private/)
  }
})

test('Droid never logs raw credential lookup or process failures', async () => {
  const secret = () => { throw new Error('private-token') }
  const f = setup({ services: { credentials: { resolve: secret }, spawn: secret } })
  await assert.rejects(f.provider.start(request()), e => !e.cause && !e.message.includes('private-token'))
  assert.equal(f.logs.length, 2)
  assert.doesNotMatch(JSON.stringify(f.logs), /private-token/)
})
