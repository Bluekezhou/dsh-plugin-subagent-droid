// Test-only resolver: map @deepseek-ai/* imports to the local DSH installation.
import { register } from 'node:module'

const root = process.env.DSH_INSTALL_DIR ?? `${process.env.HOME}/.local/share/dsh/node_modules/`
register('data:text/javascript,' + encodeURIComponent(`
  import { pathToFileURL } from 'node:url';
  const root = ${JSON.stringify(root)};
  export async function resolve(specifier, context, next) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return await next(specifier, context); } catch {
        return next(specifier, { ...context, parentURL: pathToFileURL(root + 'index.js').href });
      }
    }
    return next(specifier, context);
  }
`), import.meta.url)
