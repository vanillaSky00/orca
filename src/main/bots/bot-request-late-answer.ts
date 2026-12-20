// A late answer: one that comes after Orca told the sender its request came back with no answer.
import type { BotRequestOutcome } from '../runtime/orchestration/db/bot-requests/bot-request-outcomes'
import { answeredOnCard, type BotRequestRecord } from './bot-request-view'

/** Whether ending the request with `outcome` mailed its sender a no-answer notice. A read handoff on
 *  a card or in a room may have ended passively, so it never counts. */
export function botRequestToldNoAnswer(
  record: BotRequestRecord,
  outcome: BotRequestOutcome | null
): boolean {
  if (outcome === 'dropped') {
    return true
  }
  return (
    outcome === 'unanswered' &&
    !(record.purpose === 'handoff' && (Boolean(record.group) || answeredOnCard(record)))
  )
}

/** The answer's view, saying the earlier no-answer notice no longer holds. */
export function withLateAnswerNote(
  view: Record<string, string>,
  record: BotRequestRecord
): Record<string, string> {
  const bot = record.toBotName
  return {
    ...view,
    replaces: `Orca's earlier notice that ${bot} couldn't take your ${record.purpose}. If you already did it yourself or said ${bot} couldn't take it, correct that instead of redoing it.`
  }
}
