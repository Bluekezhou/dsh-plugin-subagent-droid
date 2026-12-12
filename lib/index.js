/**
 * DSH plugin: Factory Droid as a subagent provider.
 *
 * Each run spawns `droid exec --output-format acp` in the delegated working
 * directory, sends the task over ACP, and returns Droid's final answer. The
 * Factory API key comes from the DSH credential store (set in Settings →
 * Droid subagent), falling back to the DSH process environment. Droid's
 * permission prompts are answered under the parent Session's DSH policy:
 * reads pass, writes inside a workspace-write boundary pass, and everything
 * else asks the DSH approval service (fail closed when nobody can answer).
 */

import z from '@deepseek-ai/schemastery'
import { assertUsableCwd, NO_START_CAPABILITIES } from '@deepseek-ai/dsh-subagent'
import { classify, pickOption, requestPaths, toolKind } from './permission.js'
import { configurationFailure, startDroidRun } from './run.js'
import { assertId, registerDroidTool } from './tool.js'
import { startBatchRun } from './batch.js'
import { probeCatalog } from './models.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

export const name = 'subagent-droid'
export const inject = ['subagents', 'subprocess', 'tools']

export const TOOL_NAME = 'subagent_droid'
const MAX_REASON = 400

export const Config = z.object({
  providerName: z.string().default('droid').description('Provider name on ctx.subagents.'),
  cliToolName: z.string().default('subagent_cli').description('Multi-backend tool; empty disables Codex and Claude Code.'),
  codexCommand: z.string().default('codex'),
  claudeCommand: z.string().default('claude'),
  command: z.string().default('droid').description('Droid CLI executable.'),
  model: z.string().default('').description('Default Droid model id; empty uses the Droid default. The tool can override it per call.'),
  reasoningEffort: z.string().default('').description('Default Droid reasoning effort; empty uses the model default. The tool can override it per call.'),
  extraArgs: z.array(z.string()).default([]).description('Extra arguments appended to `droid exec`.'),
  permission: z.union(['dsh', 'reject', 'allow']).default('dsh')
    .description('dsh: follow the Session file policy and ask DSH approval beyond it; reject: read-only; allow: approve every request.'),
  toolName: z.string().default('subagent_droid').description('Model-facing tool name; empty registers no tool.'),
  apiKeyRef: z.string().default('FACTORY_API_KEY').description('Credential reference holding the Factory API key.'),
  droidMode: z.string().default('normal')
    .description('Droid ACP session mode set before the task; `normal` auto-approves only reads so every other action reaches the DSH permission bridge. Empty keeps Droid\'s default (auto-medium).'),
  modelCatalog: z.boolean().default(true)
    .description('Read Droid\'s model list once when the plugin starts (no prompt, no quota) and show it in the tool description.'),
  disposeEofGraceMs: z.number().default(6000),
  disposeGraceMs: z.number().default(3000),
})

/** Build the argv for one run. Model and effort are not flags: ACP mode ignores them, so they are session config options. */
export function droidArgv(config) {
  return [config.command, 'exec', '--output-format', 'acp', ...config.extraArgs]
}

/** Per-call model / effort win over the configured defaults; empty means Droid's own default. */
export function droidSelection(config, overrides = {}) {
  return {
    model: overrides.model || config.model || undefined,
    reasoningEffort: overrides.reasoningEffort || config.reasoningEffort || undefined,
  }
}

function truncate(text, max) {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/** Human-readable approval reason for one permission request. */
export function approvalReason(params, kind, paths) {
  const title = typeof params?.toolCall?.title === 'string' ? params.toolCall.title.trim() : ''
  const where = paths.length > 0 ? ` [${paths.slice(0, 3).join(', ')}${paths.length > 3 ? ', …' : ''}]` : ''
  const detail = truncate(`${title}${where}`, MAX_REASON)
  return {
    reason: `Droid subagent requests ${kind}: ${detail || '(no description)'}`,
    displayReason: {
      en: `Droid subagent requests ${kind}: ${detail || '(no description)'}`,
      zh: `Droid 子代理请求执行 ${kind}：${detail || '（无描述）'}`,
    },
  }
}

class DroidProvider {
  // agentOptions carries the per-call Droid model / effort from the subagent_droid tool.
  capabilities = { ...NO_START_CAPABILITIES, agentOptions: true }
  inheritsParentContext = false

  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
    this.name = config.providerName
  }

  async resolveEnv() {
    const env = {}
    const ref = this.config.apiKeyRef
    if (!ref) return env
    const credentials = this.ctx.get('credentials')
    let value
    if (credentials !== undefined) {
      try {
        value = (await credentials.resolve(ref))?.value
      } catch (error) {
        this.ctx.logger.warn('subagent-droid: credential lookup failed')
      }
    }
    // The subprocess seam scrubs credential-shaped ambient variables; forward the key explicitly.
    value ??= process.env[ref]
    if (typeof value === 'string' && value !== '') env.FACTORY_API_KEY = value
    return env
  }

  sandboxOf(session) {
    const policy = this.ctx.get('sandboxPolicy')
    if (policy === undefined || session === undefined) return undefined
    try {
      return policy.resolve({ session })
    } catch {
      return undefined
    }
  }

  async decide(request, cwd, params, signal) {
    const kind = toolKind(params?.toolCall?.kind)
    const paths = requestPaths(params?.toolCall, cwd)
    const session = request.parent?.session
    const verdict = classify({ permission: this.config.permission, kind, paths, sandbox: this.sandboxOf(session) })
    if (verdict === 'allow') return { allow: true, kind, optionId: pickOption(params?.options, true) }
    if (verdict === 'deny') return { allow: false, kind, reason: 'policy', optionId: pickOption(params?.options, false) }
    const approval = this.ctx.get('approval')
    if (approval === undefined || request.parent === undefined) {
      return { allow: false, kind, reason: 'approval-unavailable', optionId: pickOption(params?.options, false) }
    }
    let outcome
    try {
      outcome = await approval.request({ agent: request.parent, toolName: this.config.toolName || TOOL_NAME, ...approvalReason(params, kind, paths), signal })
    } catch {
      // Typically: the parent turn already ended, so no audited question can be asked.
      return { allow: false, kind, reason: 'parent-turn-closed', optionId: pickOption(params?.options, false) }
    }
    if (outcome === 'allowed-once') return { allow: true, kind, optionId: pickOption(params?.options, true) }
    return { allow: false, kind, reason: outcome, optionId: pickOption(params?.options, false) }
  }

  async start(request) {
    if (request.signal.aborted) throw new Error('subagent request was aborted before the Droid child started')
    let cwd
    try {
      cwd = assertUsableCwd('subagent-droid', 'child cwd', request.cwd)
    } catch (error) {
      this.ctx.logger.warn('subagent-droid: invalid child cwd')
      throw configurationFailure(error)
    }
    const backend = request.agentOptions?.backend ?? 'droid'
    if (backend !== 'droid') {
      if (!this.config.toolName || !this.config.cliToolName || this.config.cliToolName === this.config.toolName) throw new Error('CLI backends disabled')
      return startBatchRun(this.ctx, request, this.config, backend, cwd)
    }
    let overrides
    try {
      overrides = {
        model: assertId('model', request.agentOptions?.model),
        reasoningEffort: assertId('reasoning_effort', request.agentOptions?.reasoningEffort),
      }
    } catch (error) {
      throw configurationFailure(error)
    }
    const env = await this.resolveEnv()
    return startDroidRun(request, {
      argv: droidArgv(this.config),
      ...droidSelection(this.config, overrides),
      cwd,
      env,
      policyName: this.config.permission,
      mode: this.config.droidMode,
      disposeEofGraceMs: this.config.disposeEofGraceMs,
      disposeGraceMs: this.config.disposeGraceMs,
      spawn: (spec) => this.ctx.subprocess.spawn(spec),
      decide: (params, signal) => this.decide(request, cwd, params, signal),
      onError: (summary) => {
        this.ctx.logger.warn('subagent-droid: %s', summary)
      },
    })
  }
}

export function apply(ctx, config) {
  for (const key of ['disposeEofGraceMs', 'disposeGraceMs']) {
    const value = config[key]
    if (!Number.isFinite(value) || value <= 0 || value > 2_147_483_647) {
      throw new Error(`subagent-droid: ${key} must be a positive finite number`)
    }
  }
  const provider = new DroidProvider(ctx, config)
  ctx.subagents.registerProvider(provider)
  if (!config.toolName) return

  const toolOptions = {
    providerName: config.providerName,
    toolName: config.toolName,
    defaultModel: config.model,
    defaultReasoningEffort: config.reasoningEffort,
  }
  let disposeTool = registerDroidTool(ctx, toolOptions)
  // Existing custom legacy names take precedence over the new default.
  if (config.cliToolName && config.cliToolName !== config.toolName) registerDroidTool(ctx, { ...toolOptions, toolName: config.cliToolName, generic: true })
  if (!config.modelCatalog) return

  // Read the catalog once in the background; the tool works without it.
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort())
  let loaded = false
  let probing = false
  const loadCatalog = async () => {
    if (loaded || probing || lifetime.signal.aborted) return
    probing = true
    let dir
    try {
      const env = await provider.resolveEnv()
      if (env.FACTORY_API_KEY === undefined) return // wait for a key (credentials/reference-updated)
      dir = mkdtempSync(path.join(tmpdir(), 'dsh-droid-models-'))
      const catalog = await probeCatalog({
        spawn: (spec) => ctx.subprocess.spawn(spec),
        argv: droidArgv(config),
        cwd: dir,
        env,
        graceMs: config.disposeGraceMs,
        timeoutMs: 60_000,
        signal: lifetime.signal,
      })
      if (lifetime.signal.aborted || catalog.models.length === 0) return
      disposeTool()
      disposeTool = registerDroidTool(ctx, { ...toolOptions, catalog })
      loaded = true
      ctx.logger.info('subagent-droid: cached %d Droid models', catalog.models.length)
    } catch (error) {
      if (!lifetime.signal.aborted) ctx.logger.warn('subagent-droid: model catalog unavailable')
    } finally {
      probing = false
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
    }
  }
  ctx.on('credentials/reference-updated', (ref) => {
    if (ref === config.apiKeyRef) void loadCatalog()
  })
  void loadCatalog()
}
