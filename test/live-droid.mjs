// Live check: drive the real droid CLI through the plugin provider.
// The Factory key is read from the DSH credential store and never printed.
import { spawn } from 'node:child_process'
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseCredentialsDocument } from '@deepseek-ai/dsh-credentials-local'
import { apply, Config } from '../lib/index.js'

const file = path.join(process.env.HOME, '.dsh', '.credentials.yaml')
const doc = parseCredentialsDocument(readFileSync(file, 'utf8'), file)
const key = doc.refs.get('FACTORY_API_KEY')
console.log('stored key present:', typeof key === 'string' && key.length > 0)

const ws = mkdtempSync('/var/tmp/sdroid-live-')
writeFileSync(path.join(ws, 'README.md'), 'first line of readme\nsecond\n')

const asked = []
const mode = process.env.LIVE_MODE ?? 'workspace-write'
const answer = process.env.LIVE_ANSWER ?? 'rejected'
const services = {
  credentials: { resolve: async () => (key ? { value: key, source: 'file' } : undefined) },
  sandboxPolicy: { resolve: () => ({ mode, workspaceRoot: ws }) },
  approval: { request: async (req) => { asked.push(req.reason); return answer } },
}
function spawnShim(spec) {
  const [cmd, ...args] = spec.argv
  const child = spawn(cmd, args, { cwd: spec.cwd, env: { ...process.env, ...spec.env }, stdio: ['pipe', 'pipe', 'inherit'] })
  const done = new Promise((resolve) => child.on('exit', (exitCode, signal) => resolve({ exitCode, signal })))
  let exited = false; done.then(() => { exited = true })
  return { stdin: child.stdin, stdout: child.stdout, done, terminate: () => child.kill('SIGTERM'),
    waitForExit: (signal) => exited ? Promise.resolve(true) : new Promise((r) => { done.then(() => r(true)); signal?.addEventListener('abort', () => r(false), { once: true }) }) }
}
let provider
apply({ subagents: { registerProvider: (p) => { provider = p } }, subprocess: { spawn: spawnShim }, logger: { warn: (...a) => console.log('WARN', ...a) }, get: (n) => services[n] },
  Config({ model: process.env.LIVE_MODEL ?? '', toolName: '' }))

const prompt = process.env.LIVE_PROMPT ?? 'Do exactly these steps: 1) read README.md and quote its first line; 2) run the shell command `ls -la` and report its output; 3) create a file notes.txt containing "hi". Report clearly which steps succeeded or were denied.'
const controller = new AbortController()
const timer = setTimeout(() => controller.abort(), 240000)
const t0 = Date.now()
try {
  const agentOptions = process.env.LIVE_CALL_MODEL ? { provider: 'droid', model: process.env.LIVE_CALL_MODEL } : undefined
  const run = await provider.start({ cwd: ws, prompt: [{ type: 'text', text: prompt }], parent: { session: { id: 'p' } }, signal: controller.signal, ...(agentOptions ? { agentOptions } : {}) })
  const result = await run.result
  await run.dispose()
  console.log('stopReason:', result.stopReason, `(${Math.round((Date.now() - t0) / 1000)}s)`)
  console.log('diagnostic:', result.diagnostic ?? '(none)')
  console.log('approval requests:', JSON.stringify(asked, null, 1))
  console.log('--- output ---\n' + result.output.map((b) => b.text).join(''))
} catch (error) {
  console.log('START FAILED:', error.message)
} finally {
  clearTimeout(timer)
  console.log('notes.txt exists:', (() => { try { readFileSync(path.join(ws, 'notes.txt')); return true } catch { return false } })())
  console.log('workspace:', ws)
}
