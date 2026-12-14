// Activity: what came into the wallet and what left it, said the way a person would say it.
//
// Three sources, put together per transaction:
//   * the chain's public record of the wallet's address (core/activity.ts): tokens in and out, fee, how it ended
//   * the wallet's own sync (the SDK's transaction history): what moved on the PRIVATE side, as this device saw it
//   * the wallet's own notes of what it sent for a site (dapp/log.ts): which site, and what it was approved to take
// and two look-ups that turn ids into names:
//   * core/tokens.ts names tokens (ticker, decimals, picture, price); one unit of a token no list names is an item
//   * core/nfts.ts names NFTs, also ones that have left the wallet since; core/txLookup.ts says which contract a
//     transaction called (mint, buy, swap) and whether it only paid its fee.
// Every component here is module-level (a component made inside a screen is made anew on every redraw).
import { useEffect, useMemo, useRef, useState } from 'react'
import { watchActivity, type ActivityItem, type ActivityState } from '../core/activity'
import { cardanoActivity, fmtAda, fmtNight, type CardanoActivityItem } from '../core/energy'
import { loadEndpoints } from '../core/net'
import { isNamed, lookupToken } from '../core/tokens'
import { fmtUnits, DUST_DECIMALS, type WalletSession } from '../core/wallet'
import { fmtUsd, type PriceFor } from '../core/prices'
import { identifyNfts, onSeenNfts, seenNft, type SeenNft } from '../core/nfts'
import { appOf, kindOf, knownTxFacts, onTxFacts, txFacts, type TxFacts, type TxKind } from '../core/txLookup'
import { Header } from './Header'
import { copyText } from './copy'
import { NftThumb, TokenLogo } from './TokenLogo'
import { displayName } from '../dapp/connections'
import { listDappEntries, onDappEntries, type DappEntry } from '../dapp/log'

type Lane = 'public' | 'private'
/** one token's net movement in a transaction, as this wallet saw it: positive came in */
type Line = { type: string; v: bigint }
export type Row = {
  id: string
  /** '' for a note of the wallet's own that no transaction on record matches */
  hash: string
  lane: Lane
  time: number
  height: number | null
  status: 'SUCCESS' | 'PARTIAL_SUCCESS' | 'FAILURE' | 'UNKNOWN' | 'PENDING'
  fee: bigint | null
  lines: Line[]
  counterparties: string[]
  /** the wallet's own note: the site it sent this for, and what that site was approved to take */
  note: DappEntry | null
}

const abs = (v: bigint) => (v < 0n ? -v : v)
/** entries drawn at first, and per "Show older" */
const PAGE = 61
/** a note without a transaction hash (written before 2026-12-14) is put with the entry that landed this soon after it */
const SITE_WINDOW_MS = 7 * 60_000
/** a transaction the wallet sent and has not seen in a block is listed as pending for this long */
const PENDING_SHOWN_MS = 67 * 60_000
/** contract look-ups per pass over the entries on screen, and the pause between two */
const MAX_LOOKUPS = 23, LOOKUP_GAP_MS = 230

// ---- from the three sources to rows ----

function publicRows(items: ActivityItem[]): Row[] {
  return items.map((it) => ({
    id: `pub-${it.hash}`, hash: it.hash.toLowerCase(), lane: 'public' as const, time: it.time, height: it.height,
    status: it.status, fee: it.fee, counterparties: it.counterparties, note: null,
    lines: [...it.deltas.entries()].filter(([, v]) => v !== 0n).map(([type, v]) => ({ type: type.toLowerCase(), v })),
  }))
}

type HistoryEntry = Awaited<ReturnType<WalletSession['txHistory']>>[number]
const ms = (d: unknown): number | null => { const t = d instanceof Date ? d.getTime() : typeof d === 'string' || typeof d === 'number' ? new Date(d).getTime() : NaN; return Number.isFinite(t) ? t : null }

/** The private side of the wallet's own transactions, and the ones it sent that are in no block yet. */
function historyRows(entries: HistoryEntry[], now: number): { private: Row[]; pending: Row[] } {
  const priv: Row[] = [], pending: Row[] = []
  for (const e of entries) {
    const life = e.lifecycle as { status: string; submittedAt?: unknown; finalizedBlock?: { height?: number; timestamp?: unknown } }
    if (life?.status === 'rejected') continue
    const net = new Map<string, bigint>()
    for (const c of e.shielded?.receivedCoins ?? []) net.set(c.type.toLowerCase(), (net.get(c.type.toLowerCase()) ?? 0n) + BigInt(c.value))
    for (const c of e.shielded?.spentCoins ?? []) net.set(c.type.toLowerCase(), (net.get(c.type.toLowerCase()) ?? 0n) - BigInt(c.value))
    const lines = [...net].filter(([, v]) => v !== 0n).map(([type, v]) => ({ type, v }))
    const hash = String(e.hash ?? '').toLowerCase()
    if (life?.status === 'pending') {
      const at = ms(life.submittedAt)
      if (at != null && now - at < PENDING_SHOWN_MS) pending.push({ id: `pend-${hash}`, hash, lane: 'private', time: at, height: null, status: 'PENDING', fee: null, lines, counterparties: [], note: null })
      continue
    }
    if (lines.length === 0) continue
    const time = ms(e.timestamp) ?? ms(life?.finalizedBlock?.timestamp)
    if (time == null) continue
    priv.push({
      id: `priv-${hash}`, hash, lane: 'private', time, height: Number.isInteger(life?.finalizedBlock?.height) ? (life.finalizedBlock!.height as number) : null,
      status: e.status ?? 'UNKNOWN', fee: typeof e.fees === 'bigint' ? e.fees : null, lines, counterparties: [], note: null,
    })
  }
  priv.sort((a, b) => b.time - a.time)
  pending.sort((a, b) => b.time - a.time)
  return { private: priv, pending }
}

/** Puts the wallet's notes with the rows they belong to. Returns the rows, and the notes that matched none. */
function withNotes(rows: Row[], notes: DappEntry[], lane: Lane): { rows: Row[]; loose: DappEntry[] } {
  const used = new Set<DappEntry>()
  const out = rows.map((r) => {
    if (r.status === 'FAILURE') return r
    const byHash = r.hash ? notes.find((d) => d.hash === r.hash) : undefined
    const note = byHash ?? notes.find((d) => !d.hash && !used.has(d) && Math.abs(d.at - r.time) < SITE_WINDOW_MS
      && d.pays.some((p) => { const l = r.lines.find((x) => x.type === p.type); return p.lane === lane && !!l && l.v < 0n && -l.v <= BigInt(p.value) }))
    if (!note) return r
    used.add(note)
    return { ...r, note }
  })
  return { rows: out, loose: notes.filter((d) => !used.has(d)) }
}

// ---- from a row to words ----

type Part = Line & { nft: SeenNft | null; /** a single unit of a token nobody names: an item the wallet cannot identify */ item: boolean }
const partOf = (l: Line): Part => {
  const one = abs(l.v) === 1n && !isNamed(l.type)
  const nft = one ? seenNft(l.type) ?? null : null
  return { ...l, nft, item: one && !nft }
}
const KIND_WORD: Record<TxKind, string> = { mint: 'Mint', buy: 'Purchase', list: 'Listing', cancel: 'Listing taken down', swap: 'Swap', stake: 'Stake', unstake: 'Unstake', call: 'Contract call' }
const short = (a: string) => `${a.slice(0, 11)}…${a.slice(-5)}`
/** an amount of a token no list names: the count as the chain holds it (its decimals are not known) */
const amountText = (type: string, v: bigint, full = false) => {
  const m = lookupToken(type)
  return m.listed === false ? `${abs(v).toLocaleString('en-US')} units` : `${fmtUnits(abs(v), m.decimals, full ? m.decimals : 4)} ${m.ticker}`
}
const tokenWord = (type: string) => { const m = lookupToken(type); return m.listed === false ? 'a token' : m.ticker }

export type Told = {
  title: string
  sub: string
  /** what the row's picture shows */
  icon: { kind: 'nft'; name: string; image?: string } | { kind: 'token'; type: string } | { kind: 'mark'; ch: string; bad?: boolean }
  amounts: Array<{ text: string; good: boolean }>
  worth: number | null
  parts: Part[]
}

/** What a row says. Pure: the same row, facts and names give the same words. */
export function tell(row: Row, facts: TxFacts | undefined, priceFor: (type: string) => number | null, me = ''): Told {
  const parts = row.lines.map(partOf)
  const ins = parts.filter((p) => p.v > 0n), outs = parts.filter((p) => p.v < 0n)
  const things = (list: Part[]) => list.filter((p) => p.nft || p.item)
  const coins = parts.filter((p) => !p.nft && !p.item).sort((a, b) => (abs(b.v) > abs(a.v) ? 1 : -1))
  const kind = facts && facts.calls.length ? kindOf(facts.calls) : null
  const failedHere = row.status === 'PARTIAL_SUCCESS' || row.note?.result === 'partial'
  const naming = (list: Part[]) => (list.length > 1 ? `${list.length} NFTs` : list[0].nft ? list[0].nft.name : 'an item')
  const gotThings = things(ins), gaveThings = things(outs)
  const coinIn = coins.find((p) => p.v > 0n), coinOut = coins.find((p) => p.v < 0n)

  let title: string
  if (row.status === 'FAILURE' || row.note?.result === 'failed') title = 'Failed'
  else if (failedHere && parts.length === 0) title = 'Not completed'
  else if (gotThings.length) title = `${kind === 'mint' ? 'Minted' : kind === 'buy' ? 'Bought' : kind === 'unstake' ? 'Unstaked' : kind === 'cancel' ? 'Took back' : 'Received'} ${naming(gotThings)}`
  else if (gaveThings.length) title = `${kind === 'stake' ? 'Staked' : kind === 'list' ? 'Listed' : 'Sent'} ${naming(gaveThings)}`
  else if (coinIn && coinOut) title = `Swapped ${tokenWord(coinOut.type)} for ${tokenWord(coinIn.type)}`
  else if (coinIn) title = `Received ${tokenWord(coinIn.type)}`
  // paid to a contract for something that arrived elsewhere (an NFT on the private side): named for what it was
  else if (coinOut) title = kind && kind !== 'call' ? KIND_WORD[kind] : `Sent ${tokenWord(coinOut.type)}`
  else if (row.note?.pays.some((p) => p.nft)) title = `${row.note.kind === 'trade' ? 'Offered' : 'Sent'} ${row.note.pays.find((p) => p.nft)!.nft}`
  else title = kind ? KIND_WORD[kind] : row.note?.kind === 'trade' ? 'Offer' : 'Transaction'

  // where: the collection, then the site or app; else who it went to or came from
  const firstNft = [...gotThings, ...gaveThings].find((p) => p.nft)?.nft
  const app = row.note ? displayName(row.note.origin) : facts ? appOf(facts.calls) : null
  const where = [firstNft?.collection, app].filter((x, i, all) => !!x && all.indexOf(x) === i).join(' · ')
  // the other side: what the address's own record names, else whose coins the transaction spent (a receipt) or made (a send)
  const way = ins.length && !outs.length ? 'from' : outs.length && !ins.length ? 'to' : ''
  const others = row.counterparties.length > 0 ? row.counterparties : ((way === 'from' ? facts?.from : way === 'to' ? facts?.to : null) ?? []).filter((a) => a !== me)
  const who = others[0] ? `${way} ${short(others[0])}${others.length > 1 ? ` +${others.length - 1}` : ''}`.trim() : ''
  const state = row.status === 'PENDING' ? 'pending' : row.note?.result === 'unconfirmed' ? 'not confirmed' : failedHere ? (parts.length === 0 ? 'only the network fee was paid' : 'partly completed') : ''
  const clock = new Date(row.time).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
  const sub = [where || who, state, clock].filter(Boolean).join(' · ')

  const thing = [...gotThings, ...gaveThings][0]
  const bad = row.status === 'FAILURE' || row.note?.result === 'failed' || (failedHere && parts.length === 0)
  const icon: Told['icon'] = bad ? { kind: 'mark', ch: '!', bad: true }
    : thing?.nft ? { kind: 'nft', name: thing.nft.name, image: thing.nft.image }
    : thing ? { kind: 'mark', ch: '?' }
    : coins[0] ? { kind: 'token', type: (coinIn ?? coins[0]).type }
    : { kind: 'mark', ch: row.status === 'PENDING' ? '…' : row.note?.kind === 'trade' ? '⇄' : '·' }

  const amounts = coins.slice(0, 2).map((p) => ({ text: `${p.v > 0n ? '+' : '-'}${amountText(p.type, p.v)}`, good: p.v > 0n }))
  // a transaction that only paid its fee took nothing of what the site was approved to take: nothing is shown as gone
  if (amounts.length === 0 && row.note && !failedHere && row.note.result !== 'failed') {
    for (const p of row.note.pays.filter((x) => !x.nft).slice(0, 2)) amounts.push({ text: `-${amountText(p.type, BigInt(p.value))}`, good: false })
  }
  const main = coins[0]
  const price = main ? priceFor(main.type) : null
  const worth = main && price != null && lookupToken(main.type).listed !== false ? Number(main.v) / 10 ** lookupToken(main.type).decimals * price : null
  return { title, sub, icon, amounts, worth, parts }
}

// ---- the pieces on screen ----

function RowIcon({ icon }: { icon: Told['icon'] }) {
  if (icon.kind === 'nft') return <NftThumb name={icon.name} image={icon.image} />
  if (icon.kind === 'token') return <TokenLogo type={icon.type} />
  return <div className="logo" style={{ color: icon.bad ? 'var(--bad)' : undefined }}>{icon.ch}</div>
}

const ONE_LINE = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const

function ActivityRow({ row, facts, priceFor, me, open, onToggle, onToast }: { row: Row; facts: TxFacts | undefined; priceFor: PriceFor; me: string; open: boolean; onToggle: () => void; onToast: (m: string) => void }) {
  const t = tell(row, facts, priceFor, me)
  const partial = row.status === 'PARTIAL_SUCCESS' || row.note?.result === 'partial'
  return (
    <div data-activity={row.status}>
      <button className="token" style={{ width: '100%', textAlign: 'left' }} onClick={onToggle}>
        <RowIcon icon={t.icon} />
        <div className="grow" style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 600, ...ONE_LINE }}>{t.title}</div>
          <div className="tiny" style={ONE_LINE}>{t.sub}</div>
        </div>
        <div style={{ textAlign: 'right', flex: 'none' }}>
          {t.amounts.map((a) => <div key={a.text} style={{ fontWeight: 600, color: a.good ? 'var(--good)' : undefined }}>{a.text}</div>)}
          {t.amounts.length === 0 && t.parts.some((p) => p.nft) && <div className="tiny">NFT</div>}
          {t.amounts.length === 0 && t.parts.some((p) => p.item) && <div className="tiny">1 item</div>}
          {t.worth != null && <div className="tiny">{fmtUsd(t.worth)}</div>}
        </div>
      </button>
      {open && (
        <div style={{ padding: '0 0 13px 50px', display: 'grid', gap: 5 }} className="tiny">
          <div>{new Date(row.time).toLocaleString('en-US')}{row.height != null ? ` · block ${row.height.toLocaleString('en-US')}` : ''}{row.status === 'PENDING' ? ' · sent, not in a block yet' : row.status !== 'UNKNOWN' ? ` · ${row.status.toLowerCase().replace('_', ' ')}` : ''}</div>
          {partial && <div>{t.parts.length === 0 ? 'This transaction is in a block, but its main part failed there. Only the network fee was paid; nothing else left the wallet.' : 'Part of this transaction failed on chain. What is listed here is what did move.'}</div>}
          {row.note?.result === 'unconfirmed' && <div>Sent, and not seen in a block. If it never lands, what it held comes back by itself.</div>}
          {t.parts.map((p) => (
            <div key={p.type}>
              {p.v > 0n ? '+' : '-'}{p.nft ? `${p.nft.name}${p.nft.collection ? ` · ${p.nft.collection}` : ''}` : p.item ? '1 item · not identified' : amountText(p.type, p.v, true)}
              {!p.nft && !p.item && lookupToken(p.type).listed !== false && priceFor(p.type) != null ? ` · ${fmtUsd(Number(abs(p.v)) / 10 ** lookupToken(p.type).decimals * (priceFor(p.type) as number))}` : ''}
            </div>
          ))}
          {t.parts.filter((p) => !p.nft && lookupToken(p.type).listed === false).map((p) => <div key={`id-${p.type}`} className="mono" style={{ wordBreak: 'break-all' }}>token {p.type}</div>)}
          {row.note && <div>{row.note.kind === 'trade' ? 'offered to' : 'sent for'} {displayName(row.note.origin)}{row.note.pays.filter((p) => p.nft).map((p) => ` · ${p.nft}`).join('')}</div>}
          {facts && facts.calls.length > 0 && <div>{appOf(facts.calls) ? `${appOf(facts.calls)} · ` : ''}{[...new Set(facts.calls.map((c) => (c.deploy ? 'deploy' : c.entry)).filter(Boolean))].slice(0, 4).join(', ')}</div>}
          {row.fee != null
            ? <div>fee {row.fee > 0n && row.fee < 10n ** BigInt(DUST_DECIMALS - 4) ? '<0.0001' : fmtUnits(row.fee, DUST_DECIMALS, 4)} DUST</div>
            : row.note && BigInt(row.note.fee) > 0n ? <div>fee about {fmtUnits(BigInt(row.note.fee), DUST_DECIMALS, 3)} DUST</div> : null}
          {row.hash && <button className="mono tiny" style={{ textAlign: 'left', wordBreak: 'break-all', color: 'var(--fg-2)' }} onClick={async () => onToast((await copyText(row.hash)) ? 'Transaction hash copied' : 'Could not copy')}>{row.hash}</button>}
        </div>
      )}
    </div>
  )
}

function Days({ rows, facts, priceFor, me, open, setOpen, onToast }: { rows: Row[]; facts: (hash: string) => TxFacts | undefined; priceFor: PriceFor; me: string; open: string | null; setOpen: (id: string | null) => void; onToast: (m: string) => void }) {
  return (
    <>
      {groupByDay(rows).map(([day, list]) => (
        <div key={day} style={{ display: 'grid', gap: 7 }}>
          <div className="tiny" style={{ paddingLeft: 3 }}>{day}</div>
          <div className="card" style={{ paddingTop: 5, paddingBottom: 5 }}>
            {list.map((r) => <ActivityRow key={r.id} row={r} facts={r.hash ? facts(r.hash) : undefined} priceFor={priceFor} me={me} open={open === r.id} onToggle={() => setOpen(open === r.id ? null : r.id)} onToast={onToast} />)}
          </div>
        </div>
      ))}
    </>
  )
}

function CardanoList({ items, more, err, adaUsd, nightUsd, open, setOpen, onToast }: { items: CardanoActivityItem[] | null; more: boolean; err: string; adaUsd: number | null; nightUsd: number | null; open: string | null; setOpen: (id: string | null) => void; onToast: (m: string) => void }) {
  return (
    <>
      {err && !items && <div className="err">{err}</div>}
      {!items && !err && <div className="card muted">Loading…</div>}
      {items && items.length === 0 && <div className="card muted" data-cardano-activity="0">Nothing on your Cardano address yet.</div>}
      {items && groupByDay(items).map(([day, list]) => (
        <div key={day} style={{ display: 'grid', gap: 7 }}>
          <div className="tiny" style={{ paddingLeft: 3 }}>{day}</div>
          <div className="card" style={{ paddingTop: 5, paddingBottom: 5 }} data-cardano-activity={list.length}>
            {list.map((it) => {
              const got = it.night > 0n || (it.night === 0n && it.lovelace > 0n)
              const what = it.night !== 0n ? 'NIGHT' : it.lovelace !== 0n ? 'ADA' : 'tokens'
              const title = it.registration ? 'Registered for fee energy' : `${got ? 'Received' : 'Sent'} ${what}`
              const worth = (nightUsd == null && it.night !== 0n) || (adaUsd == null && it.lovelace !== 0n) ? null : Number(it.night) / 1e6 * (nightUsd ?? 0) + Number(it.lovelace) / 1e6 * (adaUsd ?? 0)
              const isOpen = open === it.tx
              return (
                <div key={it.tx}>
                  <button className="token" style={{ width: '100%', textAlign: 'left' }} onClick={() => setOpen(isOpen ? null : it.tx)}>
                    <div className="logo">{it.registration ? '✓' : got ? '↓' : '↑'}</div>
                    <div className="grow">
                      <div style={{ fontWeight: 600 }}>{title}</div>
                      <div className="tiny">{new Date(it.time).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}</div>
                    </div>
                    <div style={{ textAlign: 'right' }}>
                      {it.night !== 0n && <div style={{ fontWeight: 600, color: it.night > 0n ? 'var(--good)' : undefined }}>{it.night > 0n ? '+' : '-'}{fmtNight(it.night < 0n ? -it.night : it.night)} NIGHT</div>}
                      {it.lovelace !== 0n && <div style={{ fontWeight: 600, color: it.lovelace > 0n ? 'var(--good)' : undefined }}>{it.lovelace > 0n ? '+' : '-'}{fmtAda(it.lovelace < 0n ? -it.lovelace : it.lovelace)} ADA</div>}
                      <div className="tiny">{fmtUsd(worth)}</div>
                    </div>
                  </button>
                  {isOpen && (
                    <div style={{ padding: '0 0 13px 50px', display: 'grid', gap: 5 }} className="tiny">
                      <div>{new Date(it.time).toLocaleString('en-US')} · on Cardano{it.others > 0 ? ` · ${it.others} other token${it.others === 1 ? '' : 's'}` : ''}</div>
                      {!got && <div>What left includes the network fee.</div>}
                      <button className="mono tiny" style={{ textAlign: 'left', wordBreak: 'break-all', color: 'var(--fg-2)' }} onClick={async () => onToast((await copyText(it.tx)) ? 'Transaction id copied' : 'Could not copy')}>{it.tx}</button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      ))}
      {items && more && <div className="tiny" style={{ textAlign: 'center' }}>Older transactions are not listed.</div>}
    </>
  )
}

/**
 * `cardano`: the wallet's Cardano address ('' when it has none). `start`: the tab it opens on (the one Home was showing).
 * `session`: the wallet, for what its own sync saw on the private side (left out in a test that only draws the public record).
 */
export function Activity({ address, cardano, session, start = 'public', priceFor, onBack, onToast }: { address: string; cardano: string; session?: Pick<WalletSession, 'txHistory'>; start?: 'public' | 'private' | 'cardano'; priceFor: PriceFor; onBack: () => void; onToast: (m: string) => void }) {
  const [lane, setLane] = useState<'public' | 'private' | 'cardano'>(start)
  // the Cardano address's transactions: read when its tab shows, and again every 37 s while it does
  const [cItems, setCItems] = useState<CardanoActivityItem[] | null>(null)
  const [cMore, setCMore] = useState(false)
  const [cErr, setCErr] = useState('')
  useEffect(() => {
    if (lane !== 'cardano' || !cardano) return
    let alive = true
    const load = async () => {
      try { const a = await cardanoActivity(cardano); if (alive) { setCItems(a.items); setCMore(a.more); setCErr('') } }
      catch (e) { if (alive) setCErr(e instanceof Error ? e.message : 'Could not load right now') }
    }
    void load()
    const t = setInterval(() => { if (document.visibilityState === 'visible') void load() }, 37_000)
    return () => { alive = false; clearInterval(t) }
  }, [lane, cardano])
  const adaUsd = priceFor.key('ADA'), nightUsd = priceFor.key('NIGHT')

  const [items, setItems] = useState<ActivityItem[]>([])
  const [state, setState] = useState<ActivityState>({ live: false, more: true, loadingOlder: false })
  const [shown, setShown] = useState(PAGE)
  const older = useRef<() => void>(() => {})
  const [err, setErr] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  const [dapp, setDapp] = useState<DappEntry[]>(listDappEntries)
  useEffect(() => onDappEntries(() => setDapp(listDappEntries())), [])
  useEffect(() => {
    if (!address) return
    const w = watchActivity(address, loadEndpoints().indexerWsUrl, (list, st) => { setItems(list); setState(st) }, setErr)
    older.current = w.older
    return w.stop
  }, [address])

  // what the wallet's own sync recorded: read now, and again every 13 s (it is kept in memory; nothing is asked of anyone)
  const [history, setHistory] = useState<HistoryEntry[]>([])
  useEffect(() => {
    if (!session) return
    let alive = true
    const read = async () => { const h = await session.txHistory().catch(() => []); if (alive) setHistory((old) => (old.length === h.length && old.every((e, i) => e === h[i]) ? old : h)) }
    void read()
    const t = setInterval(() => { if (document.visibilityState === 'visible') void read() }, 13_000)
    return () => { alive = false; clearInterval(t) }
  }, [session])

  // names learned meanwhile (a transaction's contract, an NFT's name): draw again
  const [learned, setLearned] = useState(0)
  useEffect(() => { const a = onTxFacts(() => setLearned((n) => n + 1)), b = onSeenNfts(() => setLearned((n) => n + 1)); return () => { a(); b() } }, [])

  const rows = useMemo(() => {
    const own = historyRows(history, Date.now())
    const pub = withNotes(publicRows(items), dapp, 'public')
    const priv = withNotes(own.private, pub.loose, 'private')
    // a transaction sent and in no block yet, on top of both lists (it is taken off as soon as the chain shows it)
    const landed = new Set([...pub.rows, ...priv.rows].map((r) => r.hash))
    const pending = withNotes(own.pending.filter((r) => !landed.has(r.hash)), priv.loose, 'private')
    // what is left of the wallet's notes: something private that left for a site, or an offer a site completed in a
    // transaction of its own. The chain's public record shows nothing of those.
    const loose: Row[] = pending.loose.filter((d) => d.kind === 'trade' || d.pays.some((p) => p.lane === 'private') || d.pays.length === 0)
      .map((d) => ({ id: `site-${d.at}`, hash: d.hash ?? '', lane: 'private' as const, time: d.at, height: null, status: 'UNKNOWN' as const, fee: null, lines: [], counterparties: [], note: d }))
    return {
      public: [...pending.rows.map((r) => ({ ...r, id: `${r.id}-pub`, lane: 'public' as const })), ...pub.rows],
      private: [...pending.rows, ...[...priv.rows, ...loose].sort((a, b) => b.time - a.time)],
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, history, dapp])

  const onScreen = lane === 'public' ? rows.public.slice(0, shown) : lane === 'private' ? rows.private.slice(0, shown) : []
  const showOlder = () => { if (lane === 'public' && shown >= rows.public.length) older.current(); setShown(shown + PAGE) }

  // The entries on screen in which this wallet paid or did something are asked about, one after the other: which
  // contract the transaction called (a mint, a purchase, a swap). Then the single units among them are named as NFTs.
  // Each transaction is asked about once per device; a plain receipt from another address is never asked about.
  const wanted = onScreen.filter((r) => r.hash && r.status !== 'PENDING' && !knownTxFacts(r.hash) && (r.counterparties.length === 0 || r.lines.length === 0 || r.lines.some((l) => l.v < 0n) || r.lines.some((l) => abs(l.v) === 1n && !isNamed(l.type)))).map((r) => r.hash)
  const wantedKey = wanted.slice(0, MAX_LOOKUPS).join(',')
  const unnamed = [...new Set(onScreen.flatMap((r) => r.lines.filter((l) => abs(l.v) === 1n && !isNamed(l.type) && !seenNft(l.type)).map((l) => l.type)))]
  const unnamedKey = unnamed.join(',')
  const rowsRef = useRef(onScreen)
  rowsRef.current = onScreen
  useEffect(() => {
    if (!wantedKey && !unnamedKey) return
    let alive = true
    void (async () => {
      const net = loadEndpoints()
      let n = 0
      for (const hash of wantedKey ? wantedKey.split(',') : []) {
        if (!alive) return
        if (n++ > 0) await new Promise((r) => setTimeout(r, LOOKUP_GAP_MS))
        await txFacts(net.indexerUrl, hash)
      }
      if (!alive || !unnamedKey) return
      // the contracts a token's own mint called (those may name it): from the transactions that brought it in
      const mintedBy = (type: string): string[] => {
        const out: string[] = []
        for (const r of rowsRef.current) {
          if (!r.hash || !r.lines.some((l) => l.type === type && l.v > 0n)) continue
          for (const c of knownTxFacts(r.hash)?.calls ?? []) if ((c.deploy || /mint/i.test(c.entry)) && !out.includes(c.contract)) out.push(c.contract)
        }
        return out
      }
      await identifyNfts(net, unnamedKey.split(','), mintedBy).catch(() => {})
    })()
    return () => { alive = false }
  }, [wantedKey, unnamedKey])

  const factsOf = (hash: string) => knownTxFacts(hash)
  void learned
  const list = lane === 'public' ? rows.public : rows.private
  return (
    <div className="screen">
      <Header title="Activity" back={onBack} />
      <div className="seg">
        <button className={lane === 'public' ? 'on' : ''} onClick={() => { setLane('public'); setShown(PAGE) }}>Public</button>
        <button className={lane === 'private' ? 'on' : ''} onClick={() => { setLane('private'); setShown(PAGE) }}>Private</button>
        <button className={lane === 'cardano' ? 'on' : ''} onClick={() => setLane('cardano')}>Cardano</button>
      </div>

      {lane === 'cardano' && <CardanoList items={cItems} more={cMore} err={cErr} adaUsd={adaUsd} nightUsd={nightUsd} open={open} setOpen={setOpen} onToast={onToast} />}

      {lane === 'private' && <>
        {rows.private.length === 0 && <div className="card muted">Nothing on the private side yet.</div>}
        <Days rows={onScreen} facts={factsOf} priceFor={priceFor} me={address} open={open} setOpen={setOpen} onToast={onToast} />
        {shown < rows.private.length && <button className="btn ghost" onClick={showOlder}>Show older</button>}
        <div className="tiny">Listed from what this device has seen while syncing. Your private balance on the home screen is always complete.</div>
      </>}

      {lane === 'public' && <>
        {err && <div className="err">{err}</div>}
        {!err && list.length === 0 && <div className="card muted">{state.live ? 'No public transactions yet.' : 'Loading…'}</div>}
        {list.length > 0 && !state.live && <div className="tiny" style={{ textAlign: 'center' }}>Checking for newer…</div>}
        <Days rows={onScreen} facts={factsOf} priceFor={priceFor} me={address} open={open} setOpen={setOpen} onToast={onToast} />
        {state.loadingOlder && <div className="tiny" style={{ textAlign: 'center' }}>Loading older…</div>}
        {list.length > 0 && (shown < list.length || (state.more && !state.loadingOlder)) && <button className="btn ghost" onClick={showOlder}>Show older</button>}
      </>}
    </div>
  )
}

function groupByDay<T extends { time: number }>(items: T[]): [string, T[]][] {
  const today = new Date(); today.setHours(0, 0, 0, 0)
  const label = (t: number) => {
    const d = new Date(t); d.setHours(0, 0, 0, 0)
    const days = Math.round((today.getTime() - d.getTime()) / 86_400_000)
    return days === 0 ? 'Today' : days === 1 ? 'Yesterday' : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' })
  }
  const out: [string, T[]][] = []
  for (const it of items) {
    const l = label(it.time)
    const last = out[out.length - 1]
    if (last && last[0] === l) last[1].push(it); else out.push([l, [it]])
  }
  return out
}
