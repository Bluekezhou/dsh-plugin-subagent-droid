// Read Droid's model catalog once: open an ACP session (no prompt, so no model
// call and no quota), take the offered models and their reasoning efforts, and
// close the process. Used to show real model ids in the tool description.

import { connect, PROTOCOL_VERSION } from './acp.js'

/** Parse "3.2x Factory token rate" → "3.2x". */
function rateOf(description) {
  const match = typeof description === 'string' ? /(\d+(?:\.\d+)?)x/.exec(description) : null
  return match ? `${match[1]}x` : undefined
}

/**
 * Normalize the catalog from a `session/new` result.
 * @returns {{ id: string, name?: string, rate?: string, efforts: string[], defaultEffort?: string }[]}
 */
export function catalogFromSession(session) {
  const out = []
  const seen = new Set()
  const push = (id, name, description, meta) => {
    if (typeof id !== 'string' || id === '' || seen.has(id)) return
    seen.add(id)
    const factory = meta?.factory ?? {}
    out.push({
      id,
      ...(typeof name === 'string' && name !== id ? { name } : {}),
      ...(rateOf(description) ? { rate: rateOf(description) } : {}),
      efforts: Array.isArray(factory.supportedReasoningEfforts) ? factory.supportedReasoningEfforts.filter((e) => typeof e === 'string') : [],
      ...(typeof factory.defaultReasoningEffort === 'string' ? { defaultEffort: factory.defaultReasoningEffort } : {}),
    })
  }
  for (const model of Array.isArray(session?.models?.availableModels) ? session.models.availableModels : []) {
    push(model?.modelId, model?.name, model?.description, model?._meta)
  }
  const option = (Array.isArray(session?.configOptions) ? session.configOptions : []).find((o) => o?.id === 'model')
  for (const entry of Array.isArray(option?.options) ? option.options : []) {
    push(entry?.value, entry?.name, entry?.description, entry?._meta)
  }
  const current = session?.models?.currentModelId ?? option?.currentValue
  return { models: out, ...(typeof current === 'string' ? { defaultModel: current } : {}) }
}

/** One compact line per model for a tool description; deprecated models are left out. */
export function describeCatalog(catalog, { max = 120 } = {}) {
  if (!catalog || catalog.models.length === 0) return ''
  const usable = catalog.models.filter((m) => !/deprecated/i.test(m.name ?? ''))
  const lines = usable.slice(0, max).map((m) => {
    const efforts = m.efforts.length > 0 ? ` [${m.efforts.map((e) => (e === m.defaultEffort ? `${e}*` : e)).join('|')}]` : ''
    return `${m.id}${m.id === catalog.defaultModel ? ' (default)' : ''}${m.rate ? ` ${m.rate}` : ''}${efforts}`
  })
  if (usable.length > max) lines.push(`… ${usable.length - max} more`)
  return lines.join('\n')
}

/**
 * Spawn Droid in ACP mode, read the catalog, and dispose the process.
 * @param {{ spawn: Function, argv: string[], cwd: string, env: object, graceMs: number, timeoutMs: number, signal?: AbortSignal }} options
 */
export async function probeCatalog({ spawn, argv, cwd, env, graceMs, timeoutMs, signal }) {
  const child = spawn({ argv, cwd, env, graceMs, stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 1 } } })
  child.done?.catch?.(() => {})
  const connection = connect({ input: child.stdout, output: child.stdin, onNotification() {}, onRequest: async () => ({ outcome: { outcome: 'cancelled' } }) })
  const timeout = AbortSignal.timeout(timeoutMs)
  const bound = signal ? AbortSignal.any([signal, timeout]) : timeout
  const aborted = new Promise((_, reject) => {
    const fail = () => reject(new Error(timeout.aborted ? 'model catalog probe timed out' : 'model catalog probe aborted'))
    if (bound.aborted) fail()
    else bound.addEventListener('abort', fail, { once: true })
  })
  aborted.catch(() => {})
  try {
    await Promise.race([connection.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }), aborted])
    const session = await Promise.race([connection.request('session/new', { cwd, mcpServers: [] }), aborted])
    return catalogFromSession(session)
  } finally {
    child.stdin?.end()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), graceMs)
    let exited = false
    try { exited = await child.waitForExit(controller.signal) } catch { /* escalate */ } finally { clearTimeout(timer) }
    if (!exited) {
      child.terminate()
      await child.waitForExit().catch(() => {})
    }
  }
}
