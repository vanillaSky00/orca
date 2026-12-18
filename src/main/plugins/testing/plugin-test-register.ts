/** `node --import orca-test-register.mjs`: installs the plugin test hooks shipped beside it. */
// Namespace import: Node 20.6 has no `registerHooks` export, and a named import of it would throw.
import * as nodeModule from 'node:module'
import type { loadSync, resolveSync } from './plugin-test-hooks'

const hooksUrl = new URL('./orca-test-hooks.mjs', import.meta.url).href

// Why: Node 26 deprecates `module.register` (DEP0205); older Node has only it.
if (typeof nodeModule.registerHooks === 'function') {
  const hooks: { resolveSync: typeof resolveSync; loadSync: typeof loadSync } = await import(
    hooksUrl
  )
  nodeModule.registerHooks({ resolve: hooks.resolveSync, load: hooks.loadSync })
} else {
  nodeModule.register(hooksUrl)
}
