// How a send ends.
//
// The SDK answers a send when the node reports the transaction final. That report comes over a connection of its
// own, and a phone that was put aside for a moment can lose it for good: the transaction is in a block, and the send
// is still "waiting". So the wallet looks for the transaction itself, every few seconds: in its own sync, and (after
// a while, or at once when the SDK's send failed without proving anything) on the indexer, by the transaction's hash.
// Once the transaction is in a block the send is over. With nothing after the limit the send ends as "not confirmed
// yet": the transaction may still land, so nothing it booked is released (sync, or the transaction's own time limit,
// settles it).
//
// A send that FAILS is only a refusal when the failure proves no block holds the transaction (the node turned it
// away, or it never left the device). Every other failure (the connection dropped after the hand-off, the node
// stopped reporting) says nothing about the transaction: seen 2026-12-02, a purchase reported "failed" 17 s after it
// was in a block. Such a failure does not end the send; the looking goes on.
import { Cause, Option, Runtime } from 'effect'
import { SubmissionFailure, classifySubmissionFailure } from '@midnightntwrk/wallet-sdk/capabilities/submission'

/** A send that was handed to the network and has not been seen in a block within the limit. */
export class NotConfirmedYet extends Error {
  constructor() { super('sent, but the network has not confirmed it yet') }
}

/** A send the network turned away, or that never left the device: no block holds it. `message` carries the node's own words. */
export class SendRefused extends Error {
  constructor(reason: string) { super(reason); this.name = 'SendRefused' }
}

/** A send normally ends in about 20 s (the node reports it final). */
export const SEND_LIMIT_MS = 90_000
const LOOK_EVERY_MS = 3_000
/** after a failure that proved nothing, the looking goes on at least this long */
const AFTER_FAILURE_MS = 31_000

/** The submission's own error: the SDK reports a failed release beside it as an AggregateError, the submission's error first. */
const submissionError = (e: unknown): unknown => (e instanceof AggregateError && e.errors.length > 0 ? e.errors[0] : e)

/**
 * True when a failed send proves that no block holds the transaction: the node usurped, invalidated or refused it, or
 * no connection was made. The SDK's own reading (it releases what the transaction booked on the same answer).
 */
export function provesNotSent(e: unknown): boolean {
  try { return SubmissionFailure.$is('NotIncluded')(classifySubmissionFailure(submissionError(e))) } catch { return false }
}

/**
 * Everything a failed send says, down its chain of causes: the SDK's "Transaction submission error" alone tells
 * nothing, the node's words under it do ("1010: Invalid Transaction: Custom error: 170"). Messages only, each once.
 */
export function sendFailureText(e: unknown, max = 233): string {
  const parts: string[] = []
  const add = (m: unknown) => { const s = String(m ?? '').replace(/\s+/g, ' ').trim(); if (s && !parts.some((p) => p.includes(s))) parts.push(s) }
  let x: any = submissionError(e)
  for (let depth = 0; x != null && depth < 7; depth++) {
    if (Runtime.isFiberFailure(x)) {
      // the error a failed Effect was run with: what failed is inside
      const inner = Option.getOrUndefined(Cause.failureOption((x as any)[Runtime.FiberFailureCauseId]))
      if (inner !== undefined) { x = inner; continue }
    }
    if (typeof x === 'string') { add(x); break }
    add(x?.reason ?? x?.message ?? (x?._tag ? String(x._tag) : ''))
    if (typeof x?.code === 'number' && !parts.some((p) => p.includes(String(x.code)))) add(`code ${x.code}`)
    x = x?.cause
  }
  const text = parts.join(': ') || 'the transaction was not accepted'
  return text.length > max ? text.slice(0, max - 1) + '…' : text
}

/**
 * `send`: the SDK's own answer (the transaction's id). `landed(deep)`: the transaction's id when it is in a block,
 * else null; `deep` asks for the look that costs a question to the indexer as well. A look that fails saw nothing.
 * Resolves with the id from whichever comes first. Rejects with the send's own error when that error proves the
 * transaction is in no block (`provesNotSent`), else with NotConfirmedYet once the limit is over.
 */
export async function sendSettled(send: Promise<string>, landed: (deep: boolean) => Promise<string | null>, limitMs = SEND_LIMIT_MS, everyMs = LOOK_EVERY_MS, refused: (e: unknown) => boolean = provesNotSent): Promise<string> {
  let over = false
  // the SDK's send failed without proving anything: from then on every look is a deep one, and there is time for a few
  let failedAt = 0
  const t0 = Date.now()
  const answer = send.catch(async (e) => {
    if (refused(e)) throw e
    failedAt = Date.now()
    console.warn('[send] the network gave no clear answer; looking for the transaction:', sendFailureText(e))
    return new Promise<string>(() => {})
  })
  const bySync = (async (): Promise<string> => {
    const until = () => Math.max(t0 + limitMs, failedAt ? failedAt + Math.min(AFTER_FAILURE_MS, limitMs) : 0)
    let looks = 0, sawFailure = false
    while (!over && Date.now() < until()) {
      // right after such a failure there is no waiting: the transaction is likely in a block already
      const fresh = failedAt > 0 && !sawFailure
      if (fresh) sawFailure = true
      else {
        const stop = Date.now() + Math.min(everyMs, Math.max(0, until() - Date.now()))
        while (!over && Date.now() < stop && !(failedAt > 0 && !sawFailure)) await new Promise((r) => setTimeout(r, Math.min(250, Math.max(1, stop - Date.now()))))
        if (failedAt > 0 && !sawFailure) sawFailure = true
      }
      if (over) break
      looks++
      // the indexer is asked when the SDK has failed, and otherwise only once a send has taken unusually long
      const deep = failedAt > 0 ? true : Date.now() - t0 >= 24_000 && looks % 4 === 0
      const id = await landed(deep).catch(() => null)
      if (id) return id
    }
    // the send answered meanwhile: this side says nothing more
    if (over) return new Promise<string>(() => {})
    throw new NotConfirmedYet()
  })()
  try {
    return await Promise.race([answer, bySync])
  } finally {
    over = true
    // whichever is still open may end later; that is nobody's error any more
    send.catch(() => {})
    answer.catch(() => {})
    bySync.catch(() => {})
  }
}
