// Minimal ACP (Agent Client Protocol) client over newline-delimited JSON-RPC.
// Only the subset needed to drive `droid exec --output-format acp` as a
// one-shot child: initialize, session/new, session/prompt, session/cancel, and
// the client-side handlers for session/update and session/request_permission.
// Hand-rolled to avoid third-party runtime dependencies.

export const PROTOCOL_VERSION = 1

/** JSON-RPC error raised for a failed request. */
export class RpcError extends Error {
  constructor(method, error) {
    super(`${method}: ${typeof error?.message === 'string' ? error.message : 'request failed'}`)
    this.name = 'RpcError'
    this.code = error?.code
  }
}

/**
 * Connect to an ACP agent over a Node readable/writable pair.
 * @param {{ input: import('node:stream').Readable, output: import('node:stream').Writable,
 *   onNotification: (method: string, params: any) => void,
 *   onRequest: (method: string, params: any) => Promise<any> }} options
 */
export function connect({ input, output, onNotification, onRequest }) {
  let nextId = 0
  let closed = false
  let closeError
  const pending = new Map()
  let buffer = ''

  const write = (message) => {
    if (closed || output.destroyed || output.writableEnded) return false
    try {
      output.write(`${JSON.stringify(message)}\n`)
      return true
    } catch {
      return false
    }
  }

  const failAll = (error) => {
    if (closed) return
    closed = true
    closeError = error
    for (const { reject } of pending.values()) reject(error)
    pending.clear()
  }

  const handleRequest = async (message) => {
    try {
      const result = await onRequest(message.method, message.params)
      write({ jsonrpc: '2.0', id: message.id, result: result ?? null })
    } catch (error) {
      const code = error?.code === -32601 ? -32601 : -32603
      write({ jsonrpc: '2.0', id: message.id, error: { code, message: code === -32601 ? 'Method not found' : 'Internal error' } })
    }
  }

  const handleLine = (line) => {
    if (line.trim() === '') return
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return // non-protocol output on stdout; ignore
    }
    if (message === null || typeof message !== 'object') return
    const hasMethod = typeof message.method === 'string'
    const hasId = message.id !== undefined && message.id !== null
    if (hasMethod && hasId) {
      void handleRequest(message)
    } else if (hasMethod) {
      try { onNotification(message.method, message.params) } catch { /* contained */ }
    } else if (hasId && pending.has(message.id)) {
      const entry = pending.get(message.id)
      pending.delete(message.id)
      if (message.error !== undefined) entry.reject(new RpcError(entry.method, message.error))
      else entry.resolve(message.result)
    }
  }

  input.setEncoding?.('utf8')
  input.on('data', (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      handleLine(line)
    }
  })
  input.on('end', () => failAll(new Error('ACP connection closed')))
  input.on('close', () => failAll(new Error('ACP connection closed')))
  input.on('error', (error) => failAll(error instanceof Error ? error : new Error(String(error))))

  return {
    request(method, params) {
      if (closed) return Promise.reject(closeError ?? new Error('ACP connection closed'))
      const id = ++nextId
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, method })
        if (!write({ jsonrpc: '2.0', id, method, params })) {
          pending.delete(id)
          reject(new Error('ACP connection closed'))
        }
      })
    },
    notify(method, params) {
      write({ jsonrpc: '2.0', method, params })
    },
    get closed() {
      return closed
    },
  }
}
