import { projectGroupIdFromRepoId } from '../../../../shared/folder-workspaces/folder-workspace-worktree'
import { projectGroupHookOwner } from '../../../../shared/workspace-setup/hooks/workspace-hook-owner'
import { isFolderRepo } from '../../../../shared/repository/repo-kind'
import {
  isRepoOnCatalogHost,
  LOCAL_EXECUTION_HOST_ID
} from '../../../../shared/execution-host/execution-host'
import { scopeHooksToRepoKind } from '../../../../shared/folder-workspaces/folder-workspace-hooks'
import { getSetupRunnerCommandPlatformForPath } from '../../../../shared/agent-launch/startup/setup-runner-command'
import type {
  RunApprovedWorktreeSetupArgs,
  RunApprovedWorktreeSetupResult
} from '../../../../shared/worktree/create-types'
import { readWorktreeMetaForHost } from '../../../persistence/host-qualified-worktree-meta'
import {
  buildChainedTaskFolderSetupScript,
  resolveTrustedCompanionSetupSteps
} from '../task-folder/companion-setup-script'
import {
  getDefaultTabsLaunch,
  getEffectiveHooksFromConfig
} from '../../../workspace-hooks/effective-hook-config'
import { loadHooksAsync } from '../../../workspace-hooks/hooks'
import {
  checkCreatedWorktreeSetupTrust,
  defaultTabsWithCommands
} from '../../../workspace-hooks/created-worktree-setup-trust'
import {
  createSetupRunnerScript,
  resolveSetupRunnerShell
} from '../../../workspace-hooks/worktree-runner-script'
import { getLocalProjectWorktreeGitOptions } from '../../../workspaces/execution-host/project-runtime-git-options'
import type { Worktree } from '../../../../shared/worktree/types'
import type { RuntimeStore } from '../../construction/runtime-store-contract'
import type { WorktreeTerminalProvisioningArgs } from '../startup/runtime-worktree-terminal-provisioning'

type ApprovedSetupRuntime = {
  showManagedWorktree: (
    selector: string,
    requiredHostId?: undefined,
    options?: { matchFolders?: boolean }
  ) => Promise<Pick<Worktree, 'id' | 'repoId' | 'path' | 'displayName'>>
  requireStore: () => Pick<
    RuntimeStore,
    'getRepo' | 'getSettings' | 'getProjectGroups' | 'getWorktreeMetaForHost'
  >
  provisionManagedWorktreeTerminals: (
    args: WorktreeTerminalProvisioningArgs
  ) => Promise<{ failed?: true }>
}

/**
 * Start setup and default-tab commands a create skipped, once the user approved this worktree's
 * own content and each companion repo's. Re-hashes first, so only the approved bytes run.
 */
export async function runApprovedCreatedWorktreeSetup(
  runtime: ApprovedSetupRuntime,
  worktreeSelector: string,
  approved: Pick<RunApprovedWorktreeSetupArgs, 'approvedSetupHash' | 'approvedSetupHashes'>,
  options: { wslUserAct?: true } = {}
): Promise<RunApprovedWorktreeSetupResult> {
  const worktree = await runtime.showManagedWorktree(worktreeSelector, undefined, {
    matchFolders: true
  })
  const store = runtime.requireStore()
  const groupId = projectGroupIdFromRepoId(worktree.repoId)
  const group = groupId
    ? store.getProjectGroups?.().find((entry) => entry.id === groupId)
    : undefined
  const storedRepo = groupId ? undefined : store.getRepo(worktree.repoId)
  const repo = group ? projectGroupHookOwner(group) : storedRepo
  const hooksRoot = group ? group.parentPath : worktree.path
  if (!repo || !hooksRoot || (isFolderRepo(repo) && !isRepoOnCatalogHost(repo))) {
    return { status: 'not_configured' }
  }
  const yamlHooks = scopeHooksToRepoKind(repo, await loadHooksAsync(hooksRoot))
  const mismatch = checkCreatedWorktreeSetupTrust(repo, yamlHooks, 'run', approved)
  if (mismatch) {
    return { status: 'mismatch', setupTrustMismatch: mismatch }
  }
  // A create fails closed on a companion's unapproved setup, so its review must be able to run it.
  const members = storedRepo
    ? readWorktreeMetaForHost(store, worktree.id, LOCAL_EXECUTION_HOST_ID)?.taskFolderMembers
    : undefined
  const companions =
    storedRepo && members?.length
      ? await resolveTrustedCompanionSetupSteps({
          anchorRepo: storedRepo,
          anchorCheckoutPath: worktree.path,
          members,
          setupDecision: 'run',
          approved,
          getRegisteredMemberRepo: (memberRepoId) => store.getRepo(memberRepoId)
        })
      : { steps: [] }
  if (companions.untrustedMismatch) {
    return { status: 'mismatch', setupTrustMismatch: companions.untrustedMismatch }
  }
  const setupScript = buildChainedTaskFolderSetupScript({
    anchorScript: getEffectiveHooksFromConfig(repo, yamlHooks)?.scripts.setup,
    companionSteps: companions.steps
  })
  const setup = setupScript
    ? await createSetupRunnerScript(
        repo,
        hooksRoot,
        setupScript,
        storedRepo ? getLocalProjectWorktreeGitOptions(store, storedRepo) : undefined,
        resolveSetupRunnerShell(store.getSettings()),
        yamlHooks?.setupAgentStartupPolicy,
        { worktreeId: worktree.id, displayName: worktree.displayName, workspacePath: worktree.path }
      )
    : undefined
  // The create already opened the command-less default tabs.
  const defaultTabs = defaultTabsWithCommands(getDefaultTabsLaunch(yamlHooks, repo, 'run'))
  if (!setup && !defaultTabs) {
    return { status: 'not_configured' }
  }
  const provisioned = await runtime.provisionManagedWorktreeTerminals({
    worktreeSelector: `id:${worktree.id}`,
    worktreeId: worktree.id,
    worktreePath: worktree.path,
    ...(setup ? { setup: { ...setup, ...(group ? { cwd: hooksRoot } : {}) } } : {}),
    ...(defaultTabs ? { defaultTabs, defaultTabsBesideExisting: true as const } : {}),
    hasStartupTerminal: true,
    setupCommandPlatform: getSetupRunnerCommandPlatformForPath(
      setup?.runnerScriptPath ?? '',
      process.platform === 'win32' ? 'windows' : 'posix'
    ),
    ...options
  })
  if (provisioned.failed) {
    // An error reaches every client's existing failure handling; a new status would be ignored by older ones.
    throw new Error('Could not start the approved setup commands in this workspace.')
  }
  return { status: 'started' }
}
