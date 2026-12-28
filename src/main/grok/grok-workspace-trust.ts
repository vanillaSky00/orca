import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { isDefinitiveAbsence } from '#shared/errors/definitive-filesystem-absence'
import { isPlainRecord } from '#shared/validation/plain-record'
import { durableWriteTempPath, writeFileDurableIfCurrent } from '../filesystem/durable-file-write'

/** The store's text, null when absent, undefined when unreadable. */
async function readTrustStore(storePath: string): Promise<string | null | undefined> {
  try {
    return await readFile(storePath, 'utf8')
  } catch (error) {
    return isDefinitiveAbsence(error) ? null : undefined
  }
}

function readTrustedFolders(text: string): Record<string, unknown> | null {
  try {
    const folders = parseToml(text).folders ?? {}
    return isPlainRecord(folders) ? folders : null
  } catch {
    return null
  }
}

/**
 * Record a grant the way `grok --trust` does (Grok 1.0: `[folders."<path>"]` in trusted_folders.toml).
 * An entry already there is kept, so a folder the user declined stays declined.
 */
export async function markGrokFolderTrusted(trustKey: string, grokHome: string): Promise<void> {
  const storePath = join(grokHome, 'trusted_folders.toml')
  const original = await readTrustStore(storePath)
  // Grok trusts nothing from a store it cannot read; leave that file for the user to fix.
  const folders = original === undefined ? null : readTrustedFolders(original ?? '')
  if (!folders || Object.hasOwn(folders, trustKey)) {
    return
  }
  const entry = `[folders.${JSON.stringify(trustKey)}]\ntrusted = true\ndecided_at = ${Math.floor(Date.now() / 1000)}\n`
  const next = original ? `${original}${original.endsWith('\n') ? '' : '\n'}\n${entry}` : entry
  // An inline `folders = { … }` table cannot take a new section, and some paths are not valid TOML keys.
  const written = readTrustedFolders(next)?.[trustKey]
  if (!isPlainRecord(written) || written.trusted !== true) {
    return
  }
  await mkdir(grokHome, { recursive: true, mode: 0o700 })
  // Grok saves decisions to the same file; never overwrite one made since the read.
  await writeFileDurableIfCurrent(
    durableWriteTempPath(storePath),
    storePath,
    next,
    async () => (await readTrustStore(storePath)) === original,
    0o600
  )
}
