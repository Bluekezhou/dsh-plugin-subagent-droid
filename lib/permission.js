// Decide how to answer a Droid `session/request_permission` under DSH policy.
// Pure apart from filesystem path resolution, so it can be unit-tested.

import { existsSync, realpathSync } from 'node:fs'
import path from 'node:path'

/** ACP tool kinds that cannot modify anything. */
export const READ_KINDS = new Set(['read', 'search', 'think'])
/** ACP tool kinds whose effect is confined to the files they name. */
export const FILE_KINDS = new Set(['edit', 'delete', 'move'])
/** Every ACP tool kind (closed vocabulary; anything else is "other"). */
export const ACP_TOOL_KINDS = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'])

/** Normalize a tool kind to the closed ACP vocabulary. */
export function toolKind(kind) {
  return typeof kind === 'string' && ACP_TOOL_KINDS.has(kind) ? kind : 'other'
}

/** Resolve symlinks through the nearest existing ancestor, so a not-yet-created file is checked by its real parent. */
export function physicalPath(target) {
  let current = path.resolve(target)
  const tail = []
  while (!existsSync(current)) {
    const parent = path.dirname(current)
    if (parent === current) break
    tail.unshift(path.basename(current))
    current = parent
  }
  let base
  try {
    base = realpathSync(current)
  } catch {
    base = current
  }
  return path.join(base, ...tail)
}

/** Whether `target` lies inside `root` (both physical, absolute). */
export function isInside(root, target) {
  const relative = path.relative(root, target)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/**
 * Paths a permission request names, resolved against the child cwd.
 * @returns {string[]}
 */
export function requestPaths(toolCall, cwd) {
  const paths = []
  for (const location of Array.isArray(toolCall?.locations) ? toolCall.locations : []) {
    if (typeof location?.path === 'string' && location.path !== '') paths.push(path.resolve(cwd, location.path))
  }
  return paths
}

/**
 * Classify one permission request.
 * @param {object} input
 * @param {'dsh' | 'reject' | 'allow'} input.permission - configured policy.
 * @param {string} input.kind - normalized ACP tool kind.
 * @param {string[]} input.paths - absolute paths the request names.
 * @param {{ mode: string, workspaceRoot: string, additionalWritableRoots?: readonly string[] } | undefined} input.sandbox
 *   - the parent Session's resolved DSH sandbox policy (undefined: none mounted, treated as read-only).
 * @returns {'allow' | 'ask' | 'deny'}
 */
export function classify({ permission, kind, paths, sandbox }) {
  if (permission === 'allow') return 'allow'
  if (READ_KINDS.has(kind)) return 'allow'
  if (permission === 'reject') return 'deny'
  // permission === 'dsh': mirror the parent Session's DSH file policy.
  if (kind === 'fetch') return 'allow'
  const mode = sandbox?.mode ?? 'read-only'
  if (mode === 'danger-full-access') return 'allow'
  if (mode === 'workspace-write' && FILE_KINDS.has(kind) && paths.length > 0) {
    const roots = [sandbox.workspaceRoot, ...(sandbox.additionalWritableRoots ?? [])]
      .filter((root) => typeof root === 'string' && path.isAbsolute(root))
      .map(physicalPath)
    if (paths.every((target) => roots.some((root) => isInside(root, physicalPath(target))))) return 'allow'
  }
  return 'ask'
}

/** Pick the ACP option to answer with, preferring one-shot answers so Droid never stores a standing grant. */
export function pickOption(options, allow) {
  const list = Array.isArray(options) ? options : []
  const order = allow ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always']
  for (const kind of order) {
    const option = list.find((candidate) => candidate?.kind === kind && typeof candidate.optionId === 'string')
    if (option !== undefined) return option.optionId
  }
  return undefined
}
