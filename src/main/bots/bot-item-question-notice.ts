// An agent asking its owner on an item: a banner and a phone push under its Needs permission switch,
// whose tap opens the item's page. The push leaves the phone once the item stops needing the owner.
import type { Bot } from '../../shared/bot-types'
import { botItemQuestionLine } from '../../shared/bots/bot-item-ask'
import type { BotChangeScope } from '../../shared/bots/bot-change-scope'
import { botItemPaneKey } from '../../shared/bots/bot-notification-pane-keys'
import { formatBotItemNumber, type BotItem, type BotItemStatus } from '../../shared/bots/bot-items'
import { folderWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import type { BotOwnerNoticeDeps } from './bot-could-not-finish'
import type { BotItemEventRecord } from './bot-items-schema'
import { botOwnerNoticeText } from './bot-owner-notice-copy'

const ASK_NOTICE_PREFIX = 'bot-item-ask:'
const askNoticePrefix = (uid: string): string => `${ASK_NOTICE_PREFIX}${uid}:`

/** The runtime's live phone pushes, by id. */
export type BotItemAskNotices = {
  liveNotificationIds(prefix: string): readonly string[]
  dismiss(id: string): void
}

/** `write`: the events of the agent's write; one that moved the item to Needs you asks. Its move is
 *  its last event, and an earlier ask in the same millisecond can share the group. A new ask replaces
 *  the item's earlier ones. */
export function notifyBotItemQuestion(
  deps: BotOwnerNoticeDeps & { askNotices?: BotItemAskNotices },
  bot: Bot | undefined,
  item: BotItem,
  write: readonly BotItemEventRecord[],
  actsForAccounts: readonly string[] | null = null
): void {
  const asked = write.findLast((event) => event.kind === 'status' && event.data.to === 'needs_you')
  if (!asked) {
    return
  }
  const id = `${askNoticePrefix(item.uid)}${asked.id}`
  for (const earlier of deps.askNotices?.liveNotificationIds(askNoticePrefix(item.uid)) ?? []) {
    if (earlier !== id) {
      deps.askNotices?.dismiss(earlier)
    }
  }
  if (!bot || bot.paused || !bot.notifications.needsPermission || actsForAccounts != null) {
    return
  }
  const question = item.question
  const line = question
    ? botItemQuestionLine(question.decisions?.[0]?.question ?? question.gist ?? question.text)
    : ''
  deps.notify({
    id,
    title: botOwnerNoticeText('askedYou', { bot: bot.name }),
    body: [`${formatBotItemNumber(item.number)} ${item.title}`, line].filter(Boolean).join(' · '),
    worktreeId: folderWorkspaceKey(bot.folderWorkspaceId),
    paneKey: botItemPaneKey(item.uid),
    botId: bot.id
  })
}

/** After an items change: an item no longer Needs you (answered, withdrawn, closed or gone) retires
 *  its ask pushes. Only items with a live ask push are read. */
export async function retireSettledBotItemAsks(
  notices: BotItemAskNotices,
  statusOf: (uid: string) => Promise<BotItemStatus | null>,
  scope: BotChangeScope
): Promise<void> {
  const uids = Object.values(scope.itemUids ?? {}).flat()
  const live = uids.length > 0 ? notices.liveNotificationIds(ASK_NOTICE_PREFIX) : []
  if (live.length === 0) {
    return
  }
  for (const uid of uids) {
    const ids = live.filter((id) => id.startsWith(askNoticePrefix(uid)))
    if (ids.length === 0 || (await statusOf(uid)) === 'needs_you') {
      continue
    }
    for (const id of ids) {
      notices.dismiss(id)
    }
  }
}
