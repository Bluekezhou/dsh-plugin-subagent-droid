// One-shot, non-ACP backends have no DSH permission bridge. Never grant writes,
// shell, approval prompts or extra CLI flags, regardless of Droid's policy.
import { randomUUID } from 'node:crypto'
import { settleRunResult, subprocessRunHandle } from '@deepseek-ai/dsh-subagent'
import { assertId } from './tool.js'

const efforts = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
}

export function batchArgv(backend, config, options) {
  if (typeof backend !== 'string' || !Object.hasOwn(efforts, backend)) throw new Error('Unsupported CLI backend')
  const model = assertId('model', options?.model)
  const effort = options?.reasoningEffort
  if (effort !== undefined && !efforts[backend].includes(effort)) throw new Error('Unsupported reasoning effort')
  const selection = model ? ['--model', model] : []
  if (backend === 'claude') {
    return [config.claudeCommand, '--print', '--output-format', 'json', '--no-session-persistence',
      '--safe-mode', '--restricted', '--strict-mcp-config', '--disable-slash-commands',
      '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--tools', 'Read,Glob,Grep',
      ...selection, ...(effort ? ['--effort', effort] : [])]
  }
  return [config.codexCommand, 'exec', '--json', '--ephemeral', '--ignore-user-config',
    '--sandbox', 'read-only', '-c', 'approval_policy="never"', '-c', 'web_search="disabled"',
    '-c', 'mcp_servers={}', '--disable', 'hooks', '--disable', 'plugins', '--disable', 'shell_tool',
    '--disable', 'multi_agent', ...selection, ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []), '-']
}

// Only the final answer belongs in the parent transcript. Never forward error
// bodies, intermediate messages, thinking, tool output or a truncated tail.
export function finalText(backend, stdout) {
  if (!stdout || stdout.lossy) return undefined
  let text
  try {
    if (backend === 'claude') {
      const event = JSON.parse(stdout.text)
      if (event.type === 'result' && event.subtype === 'success' && !event.is_error) text = event.result
    } else if (backend === 'codex') {
      let complete = false
      for (const line of stdout.text.split('\n')) {
        if (!line.trim()) continue
        const event = JSON.parse(line)
        if (event.type === 'error' || event.type === 'turn.failed') return undefined
        if (event.type === 'turn.started') { complete = false; text = undefined }
        if (event.type === 'item.completed' && event.item?.type === 'agent_message') text = event.item.text
        if (event.type === 'turn.completed') complete = true
      }
      if (!complete) return undefined
    }
  } catch { return undefined }
  return typeof text === 'string' && text.trim() ? text : undefined
}

export function startBatchRun(ctx, request, config, backend, cwd) {
  const argv = batchArgv(backend, config, request.agentOptions)
  const data = request.prompt.filter(b => b.type === 'text').map(b => b.text).join('\n')
  if (!data.trim()) throw new Error('CLI subagents require a text prompt')
  const { signal } = request
  signal.throwIfAborted()
  let child
  try {
    child = ctx.subprocess.spawn({ argv, cwd, graceMs: config.disposeGraceMs,
      stdio: { stdin: { data }, stdout: { maxBytes: 4 * 1024 * 1024 }, stderr: { maxBytes: 1 } } })
  } catch { throw new Error(`CLI subagent ${backend}: process start failed`) }
  let cancelled = false
  let cancel
  const aborted = new Promise(resolve => { cancel = resolve })
  const requestCancel = () => {
    if (cancelled) return
    cancelled = true
    cancel()
    child.terminate()
  }
  signal.addEventListener('abort', requestCancel, { once: true })
  if (signal.aborted) requestCancel()
  const result = settleRunResult({
    signal, onAbort: requestCancel, cancelled: () => cancelled, collectOutput: () => [],
    collectDiagnostic: () => `CLI subagent ${backend}: process failure`,
    onError: () => ctx.logger.warn('subagent-cli: %s process failure', backend),
    async attempt() {
      const outcome = await Promise.race([child.done, aborted])
      if (cancelled) return { output: [], stopReason: 'aborted' }
      const ok = outcome.exitCode === 0 && !outcome.signal
      const stdout = ok ? child.collected.stdout?.readFrom(0) : undefined
      const text = finalText(backend, stdout)
      if (text) return { output: [{ type: 'text', text }], stopReason: 'completed' }
      const category = !ok ? 'process-exit' : stdout?.lossy ? 'output-limit' : 'invalid-result'
      ctx.logger.warn('subagent-cli: %s %s', backend, category)
      return { output: [], stopReason: 'error', diagnostic: `CLI subagent ${backend}: ${category}` }
    },
  })
  return subprocessRunHandle({ id: randomUUID(), signal, result, onAbort: requestCancel, requestCancel,
    teardown: async () => { await child.waitForExit() } })
}
