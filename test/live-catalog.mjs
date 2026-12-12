// Print the tool-description model list the plugin builds from the real droid.
import { spawn } from 'node:child_process'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'
import { parseCredentialsDocument } from '@deepseek-ai/dsh-credentials-local'
import { describeCatalog, probeCatalog } from '../lib/models.js'

const file = path.join(process.env.HOME, '.dsh', '.credentials.yaml')
const key = parseCredentialsDocument(readFileSync(file, 'utf8'), file).refs.get('FACTORY_API_KEY')
const dir = mkdtempSync('/var/tmp/sdroid-cat-')
const shim = (spec) => {
  const [cmd, ...args] = spec.argv
  const child = spawn(cmd, args, { cwd: spec.cwd, env: { ...process.env, ...spec.env }, stdio: ['pipe', 'pipe', 'ignore'] })
  const done = new Promise((r) => child.on('exit', (exitCode, signal) => r({ exitCode, signal })))
  let exited = false; done.then(() => { exited = true })
  return { stdin: child.stdin, stdout: child.stdout, done, terminate: () => child.kill('SIGTERM'),
    waitForExit: (signal) => exited ? Promise.resolve(true) : new Promise((r) => { done.then(() => r(true)); signal?.addEventListener('abort', () => r(false), { once: true }) }) }
}
const t0 = Date.now()
const catalog = await probeCatalog({ spawn: shim, argv: ['droid', 'exec', '--output-format', 'acp'], cwd: dir, env: { FACTORY_API_KEY: key }, graceMs: 3000, timeoutMs: 60000 })
const text = describeCatalog(catalog)
console.log(`${catalog.models.length} models, ${text.length} chars, ${Date.now() - t0} ms\n${text}`)
rmSync(dir, { recursive: true, force: true })
