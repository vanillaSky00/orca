import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { TaskFolderMemberCheckout } from '../../../../shared/project/task-folder/task-folder-types'
import { hashOrcaHookTrustContent } from '../../../workspace-hooks/created-worktree-setup-trust'
import { runApprovedCreatedWorktreeSetup } from './created-worktree-approved-setup'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

async function multiRepoWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-approved-setup-'))
  tempDirs.push(root)
  const anchor = path.join(root, 'repo-a')
  const companion = path.join(root, 'repo-b')
  await fs.mkdir(anchor)
  await fs.mkdir(companion)
  execFileSync('git', ['init', '-q', anchor])
  const anchorScript = 'echo anchor-setup'
  const companionScript = 'echo companion-setup'
  await fs.writeFile(path.join(anchor, 'orca.yaml'), `scripts:\n  setup: ${anchorScript}\n`)
  await fs.writeFile(path.join(companion, 'orca.yaml'), `scripts:\n  setup: ${companionScript}\n`)
  const members: TaskFolderMemberCheckout[] = [anchor, companion].map((checkoutPath) => ({
    memberId: path.basename(checkoutPath),
    displayName: path.basename(checkoutPath),
    kind: 'git',
    sourcePath: checkoutPath,
    checkoutPath,
    relativePath: path.basename(checkoutPath)
  }))
  const repo = { id: 'repo-a', path: anchor, displayName: 'repo-a' }
  const worktreeId = `repo-a::${anchor}`
  const runnerScripts: string[] = []
  const fakeRuntime = {
    showManagedWorktree: async () => ({
      id: worktreeId,
      repoId: repo.id,
      path: anchor,
      displayName: 'repo-a'
    }),
    requireStore: () => ({
      getRepo: (id: string) => (id === repo.id ? repo : undefined),
      getSettings: () => ({}),
      getProjectGroups: () => [],
      getWorktreeMetaForHost: (id: string) =>
        id === worktreeId ? { taskFolderMembers: members } : undefined
    }),
    provisionManagedWorktreeTerminals: async (args: { setup?: { runnerScriptPath: string } }) => {
      if (args.setup) {
        runnerScripts.push(await fs.readFile(args.setup.runnerScriptPath, 'utf8'))
      }
      return {}
    }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: runApprovedCreatedWorktreeSetup reads only these runtime and store members here.
  const runtime = fakeRuntime as unknown as Parameters<typeof runApprovedCreatedWorktreeSetup>[0]
  return { runtime, runnerScripts, anchorScript, companionScript, selector: `id:${worktreeId}` }
}

describe('runApprovedCreatedWorktreeSetup', () => {
  it('runs a multi-repo workspace setup only once the anchor and every companion content is approved', async () => {
    const { runtime, runnerScripts, anchorScript, companionScript, selector } =
      await multiRepoWorkspace()
    const anchorHash = hashOrcaHookTrustContent(anchorScript)
    const companionHash = hashOrcaHookTrustContent(companionScript)

    const anchorOnly = await runApprovedCreatedWorktreeSetup(runtime, selector, {
      approvedSetupHash: anchorHash
    })
    expect(anchorOnly).toEqual({
      status: 'mismatch',
      setupTrustMismatch: { contentHash: companionHash, scriptContent: companionScript }
    })

    const companionOnly = await runApprovedCreatedWorktreeSetup(runtime, selector, {
      approvedSetupHash: companionHash
    })
    expect(companionOnly.status).toBe('mismatch')
    expect(runnerScripts).toHaveLength(0)

    const both = await runApprovedCreatedWorktreeSetup(runtime, selector, {
      approvedSetupHash: companionHash,
      approvedSetupHashes: [anchorHash]
    })
    expect(both).toEqual({ status: 'started' })
    expect(runnerScripts).toHaveLength(1)
    expect(runnerScripts[0]).toContain(anchorScript)
    expect(runnerScripts[0]).toContain(companionScript)
  })
})
