import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { resolve as resolveHook, resolveSync as resolveSyncHook } from './plugin-test-hooks'

const pluginRoot = realpathSync(mkdtempSync(join(tmpdir(), 'orca-plugin-test-')))
let resolve: typeof resolveHook
let resolveSync: typeof resolveSyncHook

beforeAll(async () => {
  writeFileSync(join(pluginRoot, 'entry.ts'), '')
  writeFileSync(join(pluginRoot, 'helper.ts'), 'export const value = 1')
  vi.stubEnv('ORCA_PLUGIN_TEST_ROOT', pluginRoot)
  ;({ resolve, resolveSync } = await import('./plugin-test-hooks'))
  vi.unstubAllEnvs()
})

afterAll(() => {
  rmSync(pluginRoot, { recursive: true, force: true })
})

it.each([
  ['./helper?v=1', '/helper.ts?v=1'],
  ['./helper?raw=100%', '/helper.ts?raw=100%'],
  ['./helper#hash', '/helper.ts#hash']
])('preserves the URL suffix when resolving %s', async (specifier, expected) => {
  const parentURL = pathToFileURL(join(pluginRoot, 'entry.ts')).href
  const unexpected = (): never => {
    throw new Error('Expected the plugin hook to resolve the import')
  }
  const result = await resolve(specifier, { parentURL }, async () => unexpected())
  // module.registerHooks (Node 26 deprecates module.register) must resolve the same file.
  const syncResult = resolveSync(
    specifier,
    { parentURL, conditions: [], importAttributes: {} },
    unexpected
  )

  const url = { url: pathToFileURL(pluginRoot).href + expected, shortCircuit: true }
  expect(result).toEqual(url)
  expect(syncResult).toEqual(url)
})
