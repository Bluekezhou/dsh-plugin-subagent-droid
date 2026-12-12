// Fake ACP agent for tests. Behavior is chosen by FAKE_MODE:
//   ok        — streams "Hello " "world" and ends the turn
//   permit    — asks permission (FAKE_KIND, FAKE_PATH), then reports the decision as text
//   auth      — session/new fails with an auth error
//   hang      — never answers session/prompt (for cancellation)
import readline from 'node:readline'

const mode = process.env.FAKE_MODE ?? 'ok'
let id = 1000
const pending = new Map()
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
const ask = (method, params) => new Promise((resolve) => { const n = ++id; pending.set(n, resolve); send({ id: n, method, params }) })
const chunk = (sessionId, text) => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const msg = JSON.parse(line)
  if (msg.id !== undefined && !msg.method) { pending.get(msg.id)?.(msg); pending.delete(msg.id); return }
  if (msg.method === 'initialize') return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  if (msg.method === 'session/new') {
    if (mode === 'auth') return send({ id: msg.id, error: { code: -32000, message: 'Authentication required' } })
    const modes = mode === 'nomodes' ? undefined : { currentModeId: 'auto-medium', availableModes: [{ id: 'normal' }, { id: 'auto-medium' }] }
    const configOptions = [
      { id: 'model', currentValue: 'claude-opus-5-5', options: [{ value: 'claude-opus-5-5' }, { value: 'claude-fable-5.2' }] },
      { id: 'reasoning_effort', currentValue: 'medium', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
    ]
    globalThis.config = configOptions
    const models = { currentModelId: 'claude-opus-5-5', availableModels: [
      { modelId: 'claude-opus-5-5', name: 'Opus 5.5', description: '1.6x Factory token rate', _meta: { factory: { supportedReasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' } } },
      { modelId: 'claude-fable-5.2', name: 'Fable 5.2', description: '3.2x Factory token rate', _meta: { factory: { supportedReasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' } } },
    ] }
    return send({ id: msg.id, result: { sessionId: 's-1', ...(modes ? { modes } : {}), configOptions, models } })
  }
  if (msg.method === 'session/set_config_option') {
    const option = globalThis.config.find((o) => o.id === msg.params.configId)
    option.currentValue = msg.params.value
    return send({ id: msg.id, result: { configOptions: globalThis.config } })
  }
  if (msg.method === 'session/set_mode') { globalThis.currentMode = msg.params.modeId; return send({ id: msg.id, result: {} }) }
  if (msg.method === 'session/cancel') { process.exit(0) }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId
    if (mode === 'hang') return
    if (mode === 'permit') {
      const answer = await ask('session/request_permission', {
        sessionId: sid,
        toolCall: { toolCallId: 't1', title: 'do thing', kind: process.env.FAKE_KIND, locations: process.env.FAKE_PATH ? [{ path: process.env.FAKE_PATH }] : [] },
        options: [
          { optionId: 'a1', name: 'Allow', kind: 'allow_once' },
          { optionId: 'a2', name: 'Always', kind: 'allow_always' },
          { optionId: 'r1', name: 'Reject', kind: 'reject_once' },
        ],
      })
      chunk(sid, `decision=${JSON.stringify(answer.result.outcome)}`)
      return send({ id: msg.id, result: { stopReason: 'end_turn' } })
    }
    chunk(sid, 'Hello ')
    chunk(sid, `world key=${process.env.FACTORY_API_KEY ?? 'none'} mode=${globalThis.currentMode ?? 'default'} model=${globalThis.config?.[0].currentValue} effort=${globalThis.config?.[1].currentValue}`)
    return send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
  if (msg.id !== undefined) send({ id: msg.id, error: { code: -32601, message: 'nope' } })
})
