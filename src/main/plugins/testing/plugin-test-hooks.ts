/**
 * Node module hooks for running a plugin's own tests in plain Node: `orca` and `orca/testing`
 * resolve to the files Orca ships beside this one, and plugin sources (.ts, .tsx, .mts, .jsx) are
 * transpiled and resolved exactly as Orca's build-less loader does, so a test runs the code Orca
 * runs. Bundled to resources/plugins/declarative/orca-test-hooks.mjs (see orca-test-register.mjs).
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import type { LoadHookSync, ResolveHookSync } from 'node:module'
import { posix, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { pathInsidePluginRoot } from '../../../shared/plugins/artifacts/plugin-root-containment'
import { isPluginWorkerSourcePath } from '../../../shared/plugins/frames/plugin-frame-source-modules'
import { parseJsonWithoutByteOrderMark } from '../../../shared/text/byte-order-mark'
import {
  resolvePluginModuleSpecifier,
  resolvePluginModuleSpecifierSync,
  type PluginModuleSpecifierResolution
} from '../panels/frame-serving/plugin-frame-module-resolution'
import { formatPluginTranspileFailure } from '../panels/source-transpilation/plugin-source-transpile-failure'
import { transpilePluginSource } from '../panels/source-transpilation/plugin-source-transpiler'
import { pluginModuleCandidatePaths } from '../source-loading/plugin-module-candidate-paths'
import { transformPluginSource } from '../source-loading/plugin-source-sucrase-transform'
import {
  isOrcaSpecifier,
  pluginWorkerOrcaImportMessage
} from '../workers/child-runtime/plugin-worker-orca-import'

type ResolveResult = { url: string; shortCircuit?: boolean; format?: string }
type NextResolve = (specifier: string, context: ResolveContext) => Promise<ResolveResult>
type ResolveContext = { parentURL?: string }
type LoadResult = {
  format: string
  source?: string | ArrayBuffer | Uint8Array
  shortCircuit?: boolean
}
type NextLoad = (url: string, context: unknown) => Promise<LoadResult>

const ORCA_FILES: Record<string, string> = {
  orca: './orca-runtime.mjs',
  'orca/jsx-runtime': './orca-runtime.mjs',
  'orca/jsx-dev-runtime': './orca-runtime.mjs',
  'orca/testing': './orca-testing.mjs'
}
const SOURCE_EXTENSION = /\.(?:tsx?|mts|jsx)$/i
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/i
const SCRIPT_FILE = /\.[cm]?[jt]sx?$/i

/** The plugin folder under test; files outside it (and node_modules) load as Node loads them.
 *  Real path, because Node's module URLs are (macOS /var is /private/var). */
const pluginRoot = realpathSync(process.env.ORCA_PLUGIN_TEST_ROOT ?? process.cwd())

function pluginRelativePath(url: string): string | null {
  if (!url.startsWith('file:')) {
    return null
  }
  const path = pathInsidePluginRoot(pluginRoot, fileURLToPath(url))
  if (path === null || path.split(sep).includes('node_modules')) {
    return null
  }
  return path.split(sep).join(posix.sep)
}

const isFile = (path: string): boolean => existsSync(path) && statSync(path).isFile()

/** The manifest's worker `main`, as a file URL; null when the plugin has none. */
function workerEntryUrl(): string | null {
  try {
    const manifest = parseJsonWithoutByteOrderMark(
      readFileSync(`${pluginRoot}${sep}orca-plugin.json`, 'utf8')
    )
    const main =
      typeof manifest === 'object' && manifest !== null && 'main' in manifest ? manifest.main : null
    return typeof main === 'string'
      ? pathToFileURL(`${pluginRoot}${sep}${main.split(/[\\/]/).join(sep)}`).href
      : null
  } catch {
    return null
  }
}

/** The worker's module graph: its files load and resolve as Orca's worker host does, not as
 *  frame modules (Node resolution, packages allowed, `.ts`/`.mts` only, no `orca` at run time). */
const workerModules = new Set<string>()
const workerEntry = workerEntryUrl()
if (workerEntry) {
  workerModules.add(workerEntry)
}

/** A worker's relative import Node can't find, by Orca's extension rules; rethrows when none fits. */
function resolveWorkerFallback(
  specifier: string,
  context: ResolveContext,
  error: unknown
): ResolveResult {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    throw error
  }
  const target = new URL(specifier, context.parentURL)
  const found = pluginModuleCandidatePaths(target.pathname.replace(/\/$/, ''))
    .map((candidate) => Object.assign(new URL(target.href), { pathname: candidate }))
    .find((url) => pluginRelativePath(url.href) !== null && isFile(fileURLToPath(url)))
  if (!found) {
    throw error
  }
  return { url: found.href, shortCircuit: true }
}

function addWorkerModule<T extends { url: string }>(result: T): T {
  if (pluginRelativePath(result.url) !== null) {
    workerModules.add(result.url)
  }
  return result
}

async function resolveWorkerImport(
  specifier: string,
  context: ResolveContext,
  nextResolve: NextResolve
): Promise<ResolveResult> {
  if (isOrcaSpecifier(specifier)) {
    throw new Error(pluginWorkerOrcaImportMessage(specifier))
  }
  try {
    return addWorkerModule(await nextResolve(specifier, context))
  } catch (error) {
    return addWorkerModule(resolveWorkerFallback(specifier, context, error))
  }
}

function resolveWorkerImportSync(
  specifier: string,
  context: ResolveContext,
  nextResolve: Parameters<ResolveHookSync>[2]
): ReturnType<ResolveHookSync> {
  if (isOrcaSpecifier(specifier)) {
    throw new Error(pluginWorkerOrcaImportMessage(specifier))
  }
  try {
    return addWorkerModule(nextResolve(specifier, context))
  } catch (error) {
    return addWorkerModule(resolveWorkerFallback(specifier, context, error))
  }
}

type ResolveRoute =
  | { kind: 'done'; result: ResolveResult }
  | { kind: 'worker' }
  | { kind: 'plugin'; from: string }
  | { kind: 'node' }

function resolveRoute(specifier: string, context: ResolveContext): ResolveRoute {
  const orcaFile = ORCA_FILES[specifier]
  if (orcaFile) {
    return {
      kind: 'done',
      result: { url: new URL(orcaFile, import.meta.url).href, shortCircuit: true }
    }
  }
  if (context.parentURL && workerModules.has(context.parentURL)) {
    return { kind: 'worker' }
  }
  const parent = context.parentURL ? pluginRelativePath(context.parentURL) : null
  // Only a plugin's own module imports by Orca's rules; the entry point's parent is a folder.
  const from = parent !== null && SCRIPT_FILE.test(parent) ? parent : null
  const relativeImport = specifier.startsWith('.') || specifier.startsWith('/')
  // Tests may import any package Node can; plugin sources get Orca's rules, so a test fails where
  // Orca would refuse the import.
  if (from === null || specifier.startsWith('node:') || (TEST_FILE.test(from) && !relativeImport)) {
    return { kind: 'node' }
  }
  return { kind: 'plugin', from }
}

const isPluginFile = (candidate: string): boolean =>
  isFile(`${pluginRoot}${sep}${candidate.split(posix.sep).join(sep)}`)

/** The file a plugin source's import names; null when Node resolves it as written. */
function pluginImportResult(
  from: string,
  resolution: PluginModuleSpecifierResolution
): ResolveResult | null {
  if (resolution.kind === 'refuse') {
    throw new Error(`${from}: ${resolution.reason}`)
  }
  if (resolution.kind === 'keep') {
    return null
  }
  const [pathPart] = resolution.specifier.split(/[?#]/, 1)
  const suffix = resolution.specifier.slice(pathPart.length)
  const target = posix.join(posix.dirname(from), decodeURIComponent(pathPart))
  return {
    url: pathToFileURL(`${pluginRoot}${sep}${target.split(posix.sep).join(sep)}`).href + suffix,
    shortCircuit: true
  }
}

/** For `module.register` (Node before `module.registerHooks`). */
export async function resolve(
  specifier: string,
  context: ResolveContext,
  nextResolve: NextResolve
): Promise<ResolveResult> {
  const route = resolveRoute(specifier, context)
  if (route.kind === 'done') {
    return route.result
  }
  if (route.kind === 'worker') {
    return resolveWorkerImport(specifier, context, nextResolve)
  }
  if (route.kind === 'node') {
    return nextResolve(specifier, context)
  }
  const resolution = await resolvePluginModuleSpecifier(route.from, specifier, async (candidate) =>
    isPluginFile(candidate)
  )
  return pluginImportResult(route.from, resolution) ?? nextResolve(specifier, context)
}

/** For `module.registerHooks`: the same resolution, in the importing thread. */
export const resolveSync: ResolveHookSync = (specifier, context, nextResolve) => {
  const route = resolveRoute(specifier, context)
  if (route.kind === 'done') {
    return route.result
  }
  if (route.kind === 'worker') {
    return resolveWorkerImportSync(specifier, context, nextResolve)
  }
  if (route.kind === 'node') {
    return nextResolve(specifier, context)
  }
  const resolution = resolvePluginModuleSpecifierSync(route.from, specifier, isPluginFile)
  return pluginImportResult(route.from, resolution) ?? nextResolve(specifier, context)
}

type PluginSourceLoad = { path: string; worker: boolean }

/** A plugin file Orca's loader transforms; null when Node loads it as it is. */
function pluginSourceLoad(url: string): PluginSourceLoad | null {
  const path = pluginRelativePath(url)
  if (path !== null && workerModules.has(url)) {
    return isPluginWorkerSourcePath(path) ? { path, worker: true } : null
  }
  return path !== null && SOURCE_EXTENSION.test(path) ? { path, worker: false } : null
}

function loadPluginSource({ path, worker }: PluginSourceLoad, source: string): LoadResult {
  if (worker) {
    // Why ESM: Orca's worker host loads `.ts` as a module whatever package.json says.
    return { format: 'module', source: transformPluginSource(path, source), shortCircuit: true }
  }
  const transpiled = transpilePluginSource(path, source)
  if (!transpiled.ok) {
    throw new SyntaxError(formatPluginTranspileFailure(path, transpiled.message))
  }
  return { format: 'module', source: transpiled.code, shortCircuit: true }
}

/** For `module.register` (Node before `module.registerHooks`). */
export async function load(url: string, context: unknown, nextLoad: NextLoad): Promise<LoadResult> {
  const source = pluginSourceLoad(url)
  return source
    ? loadPluginSource(source, await readFile(fileURLToPath(url), 'utf8'))
    : nextLoad(url, context)
}

/** For `module.registerHooks`: the same loading, in the importing thread. */
export const loadSync: LoadHookSync = (url, context, nextLoad) => {
  const source = pluginSourceLoad(url)
  return source
    ? loadPluginSource(source, readFileSync(fileURLToPath(url), 'utf8'))
    : nextLoad(url, context)
}

// `orca plugin check` imports this bundle for its static editor check; Node's hooks ignore it.
export { checkPluginEditorEntry } from './plugin-editor-static-check'

/** The same transform, for a Vite plugin (`orca plugin test` with the plugin's own vitest). */
export function transformPluginSourceForTest(path: string, source: string): string {
  const transpiled = transpilePluginSource(path, source)
  if (!transpiled.ok) {
    throw new SyntaxError(formatPluginTranspileFailure(path, transpiled.message))
  }
  return transpiled.code
}
