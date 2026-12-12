// Model-facing `subagent_droid` tool. A thin wrapper over ctx.subagents.startActivation
// (which owns background execution, naming, and the completion notice), adding the
// Droid-specific `model` and `reasoning_effort` parameters that the generic
// DSH subagent tool cannot carry (it only accepts DSH LLM routes).

import { defineTool } from '@deepseek-ai/dsh-tools'
import { describeCatalog } from './models.js'

/** Droid model / effort ids: plain tokens only, so nothing can be read as an extra CLI flag. */
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/

export function assertId(field, value) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw new Error(`${field} must be a CLI id (letters, digits, . _ : / -)`)
  }
  return value
}

const DESCRIPTION = 'Delegate a self-contained task to the local Factory Droid CLI (a separate coding agent with its own models and tools). '
  + 'It does not share this conversation\'s context, so include everything it needs in `prompt`. '
  + 'Droid works in the given directory; its file edits and commands follow this Session\'s DSH permissions and may ask the user for approval while your turn is still open. '
  + 'This tool starts the run and immediately returns its name; the completion notice with Droid\'s final answer arrives automatically. '
  + 'This backend does not accept follow-up messages.'

/**
 * Register the tool for one Droid provider.
 * @param ctx - plugin context with `tools` and `subagents`.
 * @param options - { providerName, toolName, defaultModel, defaultReasoningEffort }
 * @returns the tool disposer.
 */
export function registerDroidTool(ctx, { providerName, toolName, defaultModel, defaultReasoningEffort, catalog, generic = false }) {
  const listed = describeCatalog(catalog)
  const modelHint = `Droid model id. Omit to use ${defaultModel ? `the configured default (${defaultModel})` : 'Droid\'s default'}. `
    + (listed
      ? 'Use an id from the model list in the tool description; unknown ids fail when Droid starts.'
      : 'Examples: claude-opus-5-5, claude-opus-5, claude-fable-5.2, auto. Unknown ids fail when Droid starts.')
  const effortHint = `Droid reasoning effort, e.g. low, medium, high, xhigh, max. Omit to use ${defaultReasoningEffort ? `the configured default (${defaultReasoningEffort})` : 'the model default'}.`
  const definition = defineTool({
    name: toolName,
    description: generic ? 'Delegate a standalone text task to a local CLI. Droid uses its existing DSH approval bridge; Codex and Claude Code are restricted to read-only analysis without shell access. No parent history or follow-ups. Returns a name; completion arrives automatically. CLI usage may incur charges.' : listed
      ? `${DESCRIPTION}\n\nDroid models, one per line: id, Factory token rate, [reasoning efforts, * = model default]. Read when the plugin started:\n${listed}`
      : DESCRIPTION,
    parameters: {
      ...(generic ? { backend: { type: 'string', required: true, enum: ['droid', 'codex', 'claude'], description: 'Local CLI backend.' } } : {}),
      description: {
        type: 'string',
        required: true,
        description: 'A short (3-5 word) description of the delegated task, for display. Use the language of the user\'s current request.',
      },
      prompt: { type: 'string', required: true, description: 'The complete, self-contained task for the CLI.' },
      cwd: {
        type: 'string',
        description: 'CLI working directory. Relative paths use your current directory; omitted inherits it.',
      },
      name: {
        type: 'string',
        description: 'Optional short name for this run, unique among the subagents you create: lower-case letters, digits, and hyphens, starting with a letter, at most 32 characters.',
      },
      model: { type: 'string', description: generic ? 'Backend model id. Omit to use its default.' : modelHint },
      reasoning_effort: { type: 'string', description: generic ? 'Optional reasoning effort supported by this backend and model.' : effortHint },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true, const: 'activation' },
          name: { type: 'string', required: true },
        },
      },
      render: (args, value) => [{ type: 'text', text: `started ${generic ? args.backend : 'Droid'} subagent ${value.name}${args.model ? ` (${args.model})` : ''}` }],
      presentationMeta: (_args, value) => ({ kind: value.kind, name: value.name }),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec.agent
      if (!parent) throw new Error(`${toolName} requires a calling agent`)
      const backend = generic ? args.backend : 'droid'
      if (!['droid', 'codex', 'claude'].includes(backend)) throw new Error('Unsupported CLI backend')
      const model = assertId('model', args.model)
      const reasoningEffort = assertId('reasoning_effort', args.reasoning_effort)
      const agentOptions = backend === 'droid' && model === undefined && reasoningEffort === undefined
        ? undefined
        : { provider: providerName, ...(backend === 'droid' ? {} : { backend }), ...(model === undefined ? {} : { model }), ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
      exec.signal.throwIfAborted()
      const started = await ctx.subagents.startActivation({
        provider: providerName,
        label: args.description,
        ...(args.name === undefined ? {} : { name: args.name }),
        ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
        prompt: [{ type: 'text', text: args.prompt }],
        parent,
        ...(agentOptions === undefined ? {} : { agentOptions }),
        signal: exec.signal,
        delivery: 'parent',
      })
      return { kind: 'activation', name: started.name }
    },
  })
  return ctx.effect(() => ctx.tools.register(definition))
}
