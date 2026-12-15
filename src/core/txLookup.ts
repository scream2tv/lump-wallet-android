// What the chain holds for ONE transaction, asked of the indexer by the transaction's HASH.
//
// ⛔ Only ever by hash. The indexer can also be asked by a transaction's identifier, and that question does not come
// back (measured 2026-12-14: no answer in 25 s, where the same transaction by hash takes half a second). The hash is
// worked out from the transaction itself (ledger `transactionHash()`), and is the one the indexer reports.
//
// One light question: where the transaction is, how it ended there, which contracts it called (addresses and entry
// point names, no state), and whose public coins it spent and made (addresses only). Used for two things:
//   * a send whose answer from the node was lost: is the transaction in a block? (core/wallet.ts)
//   * Activity: how a transaction ended (a partial success paid the fee and did nothing else), and what it was.
// Answers for transactions in a block are kept on the device (they never change), newest 500.
const HEX64 = /^[0-9a-f]{64}$/

export type TxStatus = 'SUCCESS' | 'PARTIAL_SUCCESS' | 'FAILURE' | 'UNKNOWN'
export type TxCall = { contract: string; entry: string; deploy: boolean }
export type TxFacts = {
  hash: string
  height: number | null
  /** ms epoch */
  time: number | null
  status: TxStatus
  /** per part of the transaction, when the chain says (a partial success names the part that failed) */
  segments: Array<{ id: number; success: boolean }>
  calls: TxCall[]
  /** the addresses whose public coins the transaction spent, and the ones it made coins for (a few of each) */
  from: string[]
  to: string[]
}

const QUERY = 'query($h: HexEncoded!){ transactions(offset:{hash:$h}){ hash block{ height timestamp } contractActions{ __typename address ... on ContractCall { entryPoint } } unshieldedCreatedOutputs{ owner } unshieldedSpentOutputs{ owner } ... on RegularTransaction { transactionResult{ status segments{ id success } } } } }'

const STORE = 'lump.tx.facts.v1'
const KEEP = 500
let kept: Map<string, TxFacts> | null = null
const cache = (): Map<string, TxFacts> => {
  if (!kept) {
    kept = new Map()
    try {
      const v = JSON.parse(localStorage.getItem(STORE) ?? '[]')
      if (Array.isArray(v)) for (const f of v) if (f && HEX64.test(String(f.hash)) && Array.isArray(f.calls)) kept.set(f.hash, { ...f, from: Array.isArray(f.from) ? f.from : [], to: Array.isArray(f.to) ? f.to : [] })
    } catch { /* nothing kept */ }
  }
  return kept
}
const listeners = new Set<() => void>()
/** told when a transaction's facts were learned */
export const onTxFacts = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }

/** What is already known on this device for a transaction, without asking anyone. */
export const knownTxFacts = (hash: string): TxFacts | undefined => cache().get(hash.toLowerCase())

function keep(f: TxFacts) {
  const m = cache()
  m.delete(f.hash); m.set(f.hash, f)
  while (m.size > KEEP) m.delete(m.keys().next().value as string)
  try { localStorage.setItem(STORE, JSON.stringify([...m.values()])) } catch { /* no room: asked again next time */ }
  listeners.forEach((fn) => { try { fn() } catch {} })
}

const STATUSES: TxStatus[] = ['SUCCESS', 'PARTIAL_SUCCESS', 'FAILURE']
/** the distinct owners of a list of coins, the first few */
const OWNERS_KEPT = 7
function owners(list: unknown): string[] {
  const out: string[] = []
  for (const u of Array.isArray(list) ? list : []) {
    const o = typeof u?.owner === 'string' && /^[0-9a-z_]{20,140}$/.test(u.owner) ? (u.owner as string) : ''
    if (o && !out.includes(o)) out.push(o)
    if (out.length > OWNERS_KEPT) break
  }
  return out
}

/**
 * The transaction's facts. `null`: the indexer answered and holds no such transaction (not in a block it has read).
 * `undefined`: no answer. A transaction found in a block is remembered, and asked for only once.
 */
export async function txFacts(indexerUrl: string, hash: string, timeoutMs = 9_000): Promise<TxFacts | null | undefined> {
  const h = hash.toLowerCase()
  if (!HEX64.test(h)) return null
  const had = cache().get(h)
  if (had) return had
  let rows: Array<Record<string, any>> | undefined
  try {
    const r = await fetch(indexerUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ query: QUERY, variables: { h } }),
    })
    if (!r.ok) return undefined
    const j = await r.json()
    if (j?.errors?.length || !j?.data) return undefined
    rows = Array.isArray(j.data.transactions) ? j.data.transactions : []
  } catch { return undefined }
  if (!rows || rows.length === 0) return null
  // one hash can be recorded more than once (a failed try, then the one that counted): the one that did the most
  const rank = (t: Record<string, any>) => STATUSES.indexOf(t?.transactionResult?.status)
  const t = [...rows].sort((a, b) => (rank(a) < 0 ? 9 : rank(a)) - (rank(b) < 0 ? 9 : rank(b)))[0]
  const calls = new Map<string, TxCall>()
  for (const a of Array.isArray(t.contractActions) ? t.contractActions : []) {
    const contract = String(a?.address ?? '').toLowerCase()
    if (!HEX64.test(contract)) continue
    const entry = typeof a.entryPoint === 'string' ? a.entryPoint.slice(0, 48) : ''
    const deploy = a.__typename === 'ContractDeploy'
    const key = `${contract}:${entry}:${deploy}`
    if (!calls.has(key) && calls.size < 12) calls.set(key, { contract, entry, deploy })
  }
  const status = STATUSES.includes(t?.transactionResult?.status) ? (t.transactionResult.status as TxStatus) : 'UNKNOWN'
  const height = Number.isInteger(t?.block?.height) ? (t.block.height as number) : null
  const facts: TxFacts = {
    hash: h, height,
    time: Number.isFinite(Number(t?.block?.timestamp)) ? Number(t.block.timestamp) : null,
    status,
    segments: (Array.isArray(t?.transactionResult?.segments) ? t.transactionResult.segments : []).filter((s: any) => Number.isInteger(s?.id)).slice(0, 16).map((s: any) => ({ id: s.id as number, success: s.success === true })),
    calls: [...calls.values()],
    from: owners(t?.unshieldedSpentOutputs), to: owners(t?.unshieldedCreatedOutputs),
  }
  if (height != null) keep(facts)
  return facts
}

/**
 * Looks for a transaction until the indexer shows it in a block, or `tries` looks have found nothing.
 * For reading how a transaction that was just sent ended; the indexer trails the node by a block or two.
 */
export async function awaitTxFacts(indexerUrl: string, hash: string, tries = 5, gapMs = 4_300): Promise<TxFacts | null> {
  for (let i = 0; i < tries; i++) {
    const f = await txFacts(indexerUrl, hash)
    if (f) return f
    if (i + 1 < tries) await new Promise((r) => setTimeout(r, gapMs))
  }
  return null
}

// ---- what a transaction was, from the contracts it called ----
/** Contracts the wallet names, by their full address (the same addresses LumpTools labels): the app behind a call. */
const APPS: Record<string, string> = {
  '68970fe177419f2dd91da1041778d897825511a370efb6cbb9187b95ceba732a': 'Midnight Station',
  // its staking contract for Station 4 (core/nfts.ts STAKING)
  ed31eb0d76ccca299824a24eda0cf0de330f37a7ae9a4ec8d2e42c2319f9a64a: 'Midnight Station',
  '8817b9905883e802334f14cb61ae6e0ecfe90834a7f7db5504c86fa6047382d2': 'Farmswap',
  f5e54919f180b6b6c6c80ec72ee5dfeb5eb98e717af4701a9d28da29b6d7aebd: 'Pulse',
  '65023744190a4fc7c8ac9a3dfbc8cfc28f63d2aaa431ceda1d88fdb9a096a6a1': 'USDM bridge',
}
/** The app a transaction used, when one of the contracts it called is a known one. */
export const appOf = (calls: TxCall[]): string | null => { for (const c of calls) if (APPS[c.contract]) return APPS[c.contract]; return null }

export type TxKind = 'mint' | 'buy' | 'list' | 'cancel' | 'swap' | 'stake' | 'unstake' | 'reward' | 'call'
/** The plain kind of a transaction, from the entry points it called (names are the contracts' own; matched loosely). */
export function kindOf(calls: TxCall[]): TxKind | null {
  if (calls.length === 0) return null
  const names = calls.map((c) => c.entry.toLowerCase())
  const has = (re: RegExp) => names.some((n) => re.test(n))
  if (has(/unstake|withdraw_stake/)) return 'unstake'
  if (has(/(^|_)stake/)) return 'stake'
  if (has(/(^|_)reward/)) return 'reward'
  if (has(/swap|exchange/)) return 'swap'
  if (has(/(^|_)buy|purchase/)) return 'buy'
  if (has(/cancel|delist|unlist/)) return 'cancel'
  if (has(/(^|_)list|(^|_)sell/)) return 'list'
  if (has(/mint|claim/)) return 'mint'
  return 'call'
}
