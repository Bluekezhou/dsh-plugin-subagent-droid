// One Droid child run over ACP: spawn, handshake, prompt, permission bridge,
// cancellation, and quiescent disposal. Adapted from the official
// @deepseek-ai/dsh-subagent-acp run loop (MIT), with the fixed allow/reject
// policy replaced by a pluggable decision callback.

import { randomUUID } from 'node:crypto'
import { AssistantOutputFold, settleRunResult, subprocessRunHandle } from '@deepseek-ai/dsh-subagent'
import { connect, PROTOCOL_VERSION } from './acp.js'

const toError = (value) => (value instanceof Error ? value : new Error(String(value)))

/** Fixed safe failure line; never carries stderr, payloads, paths, or secrets. */
function failureLine({ stage, category, stopReason, outcome }) {
  const fields = ['provider: Droid', `stage: ${stage}`, `category: ${category}`]
  if (stopReason !== undefined) fields.push(`stop reason: ${stopReason}`)
  if (outcome?.exitCode !== null && outcome?.exitCode !== undefined) fields.push(`exit code: ${outcome.exitCode}`)
  if (outcome?.signal !== null && outcome?.signal !== undefined) fields.push(`signal: ${outcome.signal}`)
  return `Subagent failure (${fields.join('; ')})`
}

function permissionLine(p) {
  return `Droid permission (policy: ${p.policy}; request: ${p.kind}; decision: ${p.decision}${p.reason ? `; reason: ${p.reason}` : ''})`
}

class DroidRunFailure extends Error {
  constructor(facts, cause) {
    super(`subagent-droid: ${failureLine(facts)}`, { cause })
    this.name = 'DroidRunFailure'
  }
}

export function configurationFailure(cause) {
  return new DroidRunFailure({ stage: 'initialize', category: 'configuration' }, cause)
}

/** Map an ACP stop reason to the DSH subagent stop vocabulary. */
export function stopReasonOf(reason) {
  switch (reason) {
    case 'end_turn': return 'completed'
    case 'max_tokens': return 'max-tokens'
    case 'refusal': return 'refusal'
    case 'cancelled': return 'aborted'
    default: return 'error'
  }
}

function toAcpPrompt(prompt) {
  const blocks = []
  for (const block of prompt ?? []) if (block?.type === 'text') blocks.push({ type: 'text', text: block.text })
  return blocks
}

async function exitsWithin(child, ms) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  try {
    return await child.waitForExit(controller.signal)
  } finally {
    clearTimeout(timer)
  }
}

/** stdin EOF, bounded wait, then the seam's SIGTERM→SIGKILL ladder until whole-range exit. */
async function disposeChild(child, eofGraceMs) {
  child.stdin?.end()
  let exited = false
  try { exited = await exitsWithin(child, eofGraceMs) } catch { /* escalate */ }
  if (exited) return
  child.terminate()
  await child.waitForExit()
}

/**
 * Start one published Droid run.
 * @param request - the resolved subagent start request.
 * @param spec - { argv, cwd, env, disposeEofGraceMs, disposeGraceMs, spawn, decide, onError, policyName }
 *   where `decide(params, signal)` resolves `{ allow: boolean, kind, reason? }`.
 */
export async function startDroidRun(request, spec) {
  if (request.signal.aborted) throw new Error('subagent request was aborted before the Droid child started')
  const id = randomUUID()
  let child
  try {
    child = spec.spawn({
      argv: spec.argv,
      cwd: spec.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' },
      graceMs: spec.disposeGraceMs,
      env: spec.env,
    })
  } catch (error) {
    spec.onError?.(toError(error))
    throw new DroidRunFailure({ stage: 'process', category: 'process-start' }, error)
  }
  if (child.stdin === undefined || child.stdout === undefined) {
    throw new Error('subagent-droid: subprocess implementation dropped a piped protocol stream')
  }

  let processOutcome
  const processDone = child.done.then((outcome) => { processOutcome = outcome; return outcome })
  processDone.catch(() => {})
  const processRejected = processDone.then(() => new Promise(() => {}))
  processRejected.catch(() => {})

  let disposal
  const disposeProcess = () => (disposal ??= disposeChild(child, spec.disposeEofGraceMs))

  const fold = new AssistantOutputFold()
  const flags = { cancelled: false }
  let latestPermission
  const permissionAborts = new Set()

  const connection = connect({
    input: child.stdout,
    output: child.stdin,
    onNotification(method, params) {
      if (method !== 'session/update') return
      const update = params?.update
      if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        fold.pushText(update.content.text)
      }
    },
    async onRequest(method, params) {
      if (method !== 'session/request_permission') {
        // No fs/terminal client capabilities are advertised.
        throw Object.assign(new Error('Method not found'), { code: -32601 })
      }
      const controller = new AbortController()
      permissionAborts.add(controller)
      try {
        const decision = await spec.decide(params, AbortSignal.any([controller.signal, request.signal]))
        latestPermission = { policy: spec.policyName, kind: decision.kind, decision: decision.allow ? 'allowed' : 'denied', reason: decision.reason }
        if (flags.cancelled) return { outcome: { outcome: 'cancelled' } }
        const optionId = decision.optionId
        return optionId === undefined ? { outcome: { outcome: 'cancelled' } } : { outcome: { outcome: 'selected', optionId } }
      } catch {
        latestPermission = { policy: spec.policyName, kind: 'other', decision: 'denied', reason: 'decision-failed' }
        return { outcome: { outcome: 'cancelled' } }
      } finally {
        permissionAborts.delete(controller)
      }
    },
  })

  let sessionId
  let stage = 'initialize'
  let signalCancelSettled
  const cancelSettled = new Promise((resolve) => { signalCancelSettled = resolve })
  const requestCancel = () => {
    if (flags.cancelled) return
    flags.cancelled = true
    signalCancelSettled()
    for (const controller of permissionAborts) controller.abort()
    if (sessionId !== undefined) connection.notify('session/cancel', { sessionId })
  }
  const onAbort = () => requestCancel()
  request.signal.addEventListener('abort', onAbort, { once: true })
  const collectOutput = () => fold.collect() ?? []

  try {
    await Promise.race([
      (async () => {
        await connection.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
        stage = 'new-session'
        const session = await connection.request('session/new', { cwd: spec.cwd, mcpServers: [] })
        if (typeof session?.sessionId !== 'string') {
          throw new DroidRunFailure({ stage: 'new-session', category: 'protocol' }, new Error('missing session id'))
        }
        sessionId = session.sessionId
        // Droid's ACP sessions default to an autonomy level that auto-approves
        // edits and commands, which would bypass the DSH permission bridge.
        // Switch to the configured mode (default `normal`: reads only) and fail
        // closed when Droid does not offer or accept it.
        if (spec.mode) {
          stage = 'set-mode'
          const offered = Array.isArray(session.modes?.availableModes)
            ? session.modes.availableModes.map((mode) => mode?.id)
            : []
          if (!offered.includes(spec.mode)) {
            throw new DroidRunFailure({ stage: 'set-mode', category: 'configuration' }, new Error(`Droid does not offer mode ${spec.mode}`))
          }
          if (session.modes?.currentModeId !== spec.mode) {
            await connection.request('session/set_mode', { sessionId: session.sessionId, modeId: spec.mode })
          }
        }
        // `droid exec --model/--reasoning-effort` are ignored in ACP mode, so the
        // model and effort are applied as session config options. An id Droid
        // does not offer fails the start instead of silently using the default.
        let options = Array.isArray(session.configOptions) ? session.configOptions : []
        for (const [configId, value] of [['model', spec.model], ['reasoning_effort', spec.reasoningEffort]]) {
          if (!value) continue
          stage = `set-${configId.replace('_', '-')}`
          const option = options.find((candidate) => candidate?.id === configId)
          const offered = Array.isArray(option?.options) ? option.options.map((entry) => entry?.value) : []
          if (!offered.includes(value)) {
            throw new DroidRunFailure({ stage, category: 'configuration' }, new Error(`Droid does not offer ${configId} ${value}; offered: ${offered.join(', ')}`))
          }
          if (option.currentValue === value) continue
          const updated = await connection.request('session/set_config_option', { sessionId: session.sessionId, configId, value })
          // Changing the model can change the effort options; use the fresh list.
          if (Array.isArray(updated?.configOptions)) options = updated.configOptions
        }
      })(),
      processRejected,
      cancelSettled.then(() => { throw new Error('subagent cancelled before the Droid session started') }),
    ])
  } catch (error) {
    request.signal.removeEventListener('abort', onAbort)
    const cancelled = flags.cancelled
    // Classify before teardown: disposal itself produces an exit outcome.
    const exitedEarly = processOutcome
    const category = error?.name === 'RpcError'
      ? (/auth/i.test(error.message) ? 'authentication' : 'remote-rejected')
      : (exitedEarly !== undefined ? 'process-exit' : 'transport')
    if (!cancelled) spec.onError?.(toError(error instanceof DroidRunFailure ? error.cause : error))
    try {
      await disposeProcess()
    } catch (cleanupError) {
      spec.onError?.(toError(cleanupError))
    }
    if (cancelled) throw new Error('subagent request was aborted before the Droid child started')
    if (error instanceof DroidRunFailure) throw error
    throw new DroidRunFailure({ stage, category, ...(exitedEarly ? { outcome: exitedEarly } : {}) }, error)
  }

  const remoteSessionId = sessionId
  let diagnostic
  const result = settleRunResult({
    attempt: async () => {
      try {
        const promptResult = await Promise.race([
          connection.request('session/prompt', { sessionId: remoteSessionId, prompt: toAcpPrompt(request.prompt) }),
          cancelSettled.then(() => { throw new Error('subagent cancelled while the Droid prompt was running') }),
        ])
        const stopReason = stopReasonOf(promptResult?.stopReason)
        const lines = []
        if (stopReason === 'error') lines.push(failureLine({ stage: 'prompt', category: 'remote-stop', stopReason: String(promptResult?.stopReason ?? 'unknown') }))
        if (latestPermission !== undefined && latestPermission.decision === 'denied') lines.push(permissionLine(latestPermission))
        diagnostic = lines.length > 0 ? lines.join('\n') : undefined
        return { output: collectOutput(), ...(diagnostic === undefined ? {} : { diagnostic }), stopReason }
      } catch (error) {
        if (!flags.cancelled) {
          const facts = processOutcome === undefined
            ? { stage: 'prompt', category: 'transport' }
            : { stage: 'process', category: 'process-exit', outcome: processOutcome }
          diagnostic = latestPermission === undefined ? failureLine(facts) : `${failureLine(facts)}\n${permissionLine(latestPermission)}`
        }
        throw error
      }
    },
    collectOutput,
    collectDiagnostic: () => diagnostic,
    cancelled: () => flags.cancelled,
    onError: spec.onError,
    signal: request.signal,
    onAbort,
  })

  return subprocessRunHandle({
    id,
    result,
    signal: request.signal,
    onAbort,
    requestCancel,
    teardown: async () => {
      try {
        await disposeProcess()
      } catch (error) {
        spec.onError?.(toError(error))
        throw new DroidRunFailure({ stage: 'teardown', category: 'unknown' }, error)
      }
    },
  })
}
