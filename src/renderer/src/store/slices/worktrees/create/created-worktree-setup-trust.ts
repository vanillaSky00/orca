import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import type { AppState } from '@/store/types'
import { confirmCreatedWorktreeSetupContent } from '@/runtime/repo-hooks/ensure-hooks-confirmed'
import { showHookSkippedWarningToast } from '@/runtime/repo-hooks/hook-script-confirmation'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import { runtimeEnvironmentSupportsCapability } from '@/runtime/rpc/compatibility/runtime-capability-proof'
import { toRuntimeWorktreeSelector } from '@/runtime/rpc/targets/runtime-worktree-selector'
import {
  approvedOrcaHookContentHashes,
  MAX_APPROVED_ORCA_HOOK_HASHES
} from '../../../../../../shared/workspace-setup/hooks/orca-hook-trust-entries'
import type { ExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import type { RuntimeClientTarget } from '../../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import {
  WORKTREE_RUN_APPROVED_SETUP_RUNTIME_CAPABILITY,
  PROJECT_GROUP_FOLDER_SETUP_RUNTIME_CAPABILITY
} from '../../../../../../shared/remote-runtime/protocol/worktree-runtime-capabilities'
import type {
  CreateWorktreeResult,
  RunApprovedWorktreeSetupArgs,
  RunApprovedWorktreeSetupResult
} from '../../../../../../shared/worktree/create-types'

/**
 * The host created the workspace but skipped setup because its branch's commands differ from the
 * approved ones. Show those commands; approving runs them in the workspace, declining leaves a
 * toast that reopens the review.
 */
export function reviewSetupTrustMismatch(
  getState: () => AppState,
  repoId: string,
  hostId: ExecutionHostId | undefined,
  result: Pick<CreateWorktreeResult, 'setupTrustMismatch' | 'worktree'>,
  target: RuntimeClientTarget,
  context: 'workspace' | 'vm' = 'workspace'
): void {
  const mismatch = result.setupTrustMismatch
  if (!mismatch) {
    return
  }
  reviewCreatedWorktreeSetup(
    { getState, repoId, hostId, worktreeId: result.worktree.id, target, context },
    mismatch.scriptContent
  )
}

type CreatedWorktreeSetupReview = {
  getState: () => AppState
  repoId: string
  hostId: ExecutionHostId | undefined
  worktreeId: string
  target: RuntimeClientTarget
  context: 'workspace' | 'vm'
}

function reviewCreatedWorktreeSetup(
  review: CreatedWorktreeSetupReview,
  scriptContent: string,
  approvedInReview: readonly string[] = []
): void {
  void (async () => {
    const approval = await confirmCreatedWorktreeSetupContent(
      review.getState,
      review.repoId,
      scriptContent,
      review.hostId,
      'created-branch',
      review.context
    )
    if (approval.decision !== 'run' || approval.approvedContentHash === undefined) {
      showSetupSkippedToast(review, scriptContent, 'declined', approvedInReview)
      return
    }
    const approvedHash = approval.approvedContentHash
    const approved = [...new Set([...approvedInReview, approvedHash])]
    const outcome = await runApprovedWorktreeSetup(review.target, {
      worktreeId: review.worktreeId,
      approvedSetupHash: approvedHash,
      approvedSetupHashes: otherApprovedSetupHashes(review, approved, approvedHash)
    })
    if (outcome.status === 'mismatch') {
      const next = outcome.setupTrustMismatch
      // A multi-repo workspace returns each repo's unapproved setup in turn; review it too.
      if (!approved.includes(next.contentHash) && approved.length < MAX_APPROVED_ORCA_HOOK_HASHES) {
        reviewCreatedWorktreeSetup(review, next.scriptContent, approved)
      } else {
        showSetupSkippedToast(review, next.scriptContent, 'changed-again', approved)
      }
    } else if (outcome.status === 'unsupported') {
      toast.warning(
        translate(
          'worktree.setupTrust.hostUnsupported',
          'Approved. Update Orca on the workspace host to run setup for an existing workspace.'
        )
      )
    }
  })().catch((error: unknown) => {
    console.error('Failed to run the approved workspace setup:', error)
    toast.error(translate('worktree.setupTrust.runFailed', 'Could not start setup.'))
  })
}

/** The repo's stored approvals plus this review's, as a create sends them, so approved parts are not asked again. */
function otherApprovedSetupHashes(
  review: CreatedWorktreeSetupReview,
  approvedInReview: readonly string[],
  approvedHash: string
): string[] {
  const trusted = approvedOrcaHookContentHashes(
    review.getState().trustedOrcaHooks,
    review.repoId,
    'setup'
  )
  return [...new Set([...trusted, ...approvedInReview])].filter((hash) => hash !== approvedHash)
}

function showSetupSkippedToast(
  review: CreatedWorktreeSetupReview,
  scriptContent: string,
  reason: 'declined' | 'changed-again',
  approvedInReview: readonly string[]
): void {
  showHookSkippedWarningToast({
    message:
      reason === 'changed-again'
        ? translate(
            'worktree.setupTrust.changedAgain',
            "Setup didn't run: this workspace's orca.yaml changed again since you reviewed it."
          )
        : translate(
            'worktree.setupTrust.createdBranchSkipped',
            "Setup didn't run: this workspace's branch has different orca.yaml setup commands than the ones you approved."
          ),
    action: {
      label: translate('worktree.setupTrust.reviewAction', 'Review setup'),
      onClick: () => reviewCreatedWorktreeSetup(review, scriptContent, approvedInReview)
    }
  })
}

async function runApprovedWorktreeSetup(
  target: RuntimeClientTarget,
  args: RunApprovedWorktreeSetupArgs
): Promise<RunApprovedWorktreeSetupResult> {
  if (target.kind === 'environment') {
    const supported = await runtimeEnvironmentSupportsCapability(
      target.environmentId,
      args.worktreeId.startsWith('folder:')
        ? PROJECT_GROUP_FOLDER_SETUP_RUNTIME_CAPABILITY
        : WORKTREE_RUN_APPROVED_SETUP_RUNTIME_CAPABILITY
    ).catch(() => false)
    return supported
      ? callRuntimeRpc<RunApprovedWorktreeSetupResult>(target, 'worktree.runApprovedSetup', {
          worktree: toRuntimeWorktreeSelector(args.worktreeId),
          approvedSetupHash: args.approvedSetupHash,
          ...(args.approvedSetupHashes?.length
            ? { approvedSetupHashes: args.approvedSetupHashes }
            : {})
        })
      : { status: 'unsupported' }
  }
  const run = window.api.worktrees.runApprovedSetup
  return run ? run(args) : { status: 'unsupported' }
}
