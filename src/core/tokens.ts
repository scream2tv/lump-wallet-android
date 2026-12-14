// What a Midnight token type is called and how it is shown: ticker, name, decimals, picture, and a USD price.
//
// Two sources, both keyed by the FULL 64-hex token type. A look-alike id must never borrow a ticker or a price:
//   1. KNOWN: the handful built into the wallet (NIGHT, the bridged assets, USDM). Their names, their pictures and
//      which price they follow can not be changed by anything the wallet reads later.
//   2. the token list of the LumpTools Midnight market feed (the same feed the wallet's prices come from): every
//      token with a pool on a venue LumpTools follows (Pulse, Farmswap), with the ticker and decimals LumpTools reads
//      from the chain, its picture, and its pool price. Learned while the wallet runs and kept on the device, so names
//      show at once at the next start; prices are never kept (an old price is a wrong price).
// A ticker is whatever a token's maker chose, so a listed token whose ticker reads like one of the built-in ones is
// left out, and so is one LumpTools marks as a duplicate. Anything else shows a shortened id and no price.
export type TokenMeta = {
  ticker: string; name: string; decimals: number; priceKey?: string
  /** where its picture is (a file of the wallet, or the LumpTools picture route) */
  logo?: string
  /** the venue its price comes from ("Pulse", "Farmswap"), for a token from the market list */
  venue?: string
  /** false for a token no list names: the ticker is the start of its id, and the decimals are a guess */
  listed?: boolean
}

const art = (file: string) => `${import.meta.env.BASE_URL}tokens/${file}`

export const KNOWN: Record<string, TokenMeta> = {
  // native NIGHT
  ['0'.repeat(64)]: { ticker: 'NIGHT', name: 'Night', decimals: 6, priceKey: 'NIGHT', logo: art('night.webp') },
  // NIGHT bridged from Cardano by Pulse: its registry id, then the colour wallets hold
  '53f68afa714ed2d2257672ad72a888fa31ee997509335140bbdf39465603d7fa': { ticker: 'pNIGHT', name: 'Night (bridged)', decimals: 6, priceKey: 'NIGHT', logo: art('night.webp') },
  c86898510a100893539dae902e84853ba9408f0a9bd12b6364f30de185355a51: { ticker: 'pNIGHT', name: 'Night (bridged)', decimals: 6, priceKey: 'NIGHT', logo: art('night.webp') },
  // bridged ADA / USDCx / SNEK (Pulse), and USDM
  '1bd4af4a6dd268f92cbcd7fb4ed73eedccbe49d3ad191649f9bcd92999e2648c': { ticker: 'pADA', name: 'ADA (bridged)', decimals: 6, priceKey: 'ADA', logo: art('ada.webp') },
  f3a9d93eb74a87c75f507e0560da8c2885f6a3130331fbb46e10622886829b96: { ticker: 'pUSDCx', name: 'USDCx (bridged)', decimals: 6, priceKey: 'USD', logo: art('usdcx.webp') },
  fec8758a3e7532004f70a8f5e78634ed37afc4a81fe65c35c9f2c6e29c2dc30a: { ticker: 'pSNEK', name: 'Snek (bridged)', decimals: 6, logo: art('snek.webp') },
  '8c2c22bc0c37fa999d0611cb5c570f587938ac5ffc8b0925143dad4c0764e94b': { ticker: 'USDM', name: 'USDM', decimals: 6, priceKey: 'USD', logo: art('usdm.webp') },
}
for (const m of Object.values(KNOWN)) m.listed = true

/** the LumpTools picture route: a small square picture for a listed token, by its full id */
const LOGO_ROUTE = 'https://lumptools.xyz/api/midnight/logo/'
const HEX64 = /^[0-9a-f]{64}$/
/** tickers and names a listed token may not take: the built-in ones, and the fee token */
const RESERVED = new Set([...Object.values(KNOWN).flatMap((m) => [m.ticker, m.name]), 'DUST', 'ADA', 'USD', 'USDC', 'USDCX', 'SNEK', 'CNIGHT', 'WNIGHT', 'TNIGHT'].map((s) => s.toUpperCase()))

type Listed = { ticker: string; name: string; decimals: number; logo: boolean; venue?: string }
const STORE = 'lump.tokens.v1'
const KEEP = 300
let listed = new Map<string, Listed>()
let prices = new Map<string, number>()
const sane = (v: unknown): v is Listed => !!v && typeof (v as Listed).ticker === 'string' && typeof (v as Listed).name === 'string' && Number.isInteger((v as Listed).decimals)
try {
  const saved = JSON.parse(localStorage.getItem(STORE) ?? 'null') as Record<string, Listed> | null
  if (saved && typeof saved === 'object') listed = new Map(Object.entries(saved).filter(([id, v]) => HEX64.test(id) && !KNOWN[id] && sane(v)))
} catch { /* nothing kept: learned again from the feed */ }

/** a stranger's text made safe to show: printable, no direction tricks, short */
// eslint-disable-next-line no-control-regex
const clean = (s: unknown, max: number) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, '').trim().slice(0, max) : '')

/**
 * Takes the `tokens` list of the market feed. Every entry is checked on its own; one that does not hold up is skipped.
 * Returns true when a name, a picture or the set of priced tokens changed (prices alone moving does not count).
 */
export function learnTokens(feed: unknown): boolean {
  if (!Array.isArray(feed)) return false
  const next = new Map<string, Listed>(), nextPrices = new Map<string, number>()
  for (const t of feed as Array<Record<string, unknown>>) {
    const id = typeof t?.id === 'string' ? t.id.toLowerCase() : ''
    if (!HEX64.test(id) || KNOWN[id] || t.duplicateTicker === true) continue
    // the ticker as given must already be clean: one that carries hidden characters, or is longer than a ticker is, is left out
    const given = typeof t.displayTicker === 'string' && t.displayTicker ? t.displayTicker : t.ticker
    const ticker = clean(given, 12)
    const decimals = t.decimals
    if (!ticker || ticker !== given || !/^[\p{L}\p{N}$._-]+$/u.test(ticker) || RESERVED.has(ticker.toUpperCase())) continue
    if (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) continue
    const name = clean(t.name, 40)
    next.set(id, { ticker, name: name && !RESERVED.has(name.toUpperCase()) ? name : ticker, decimals, logo: typeof t.logoUrl === 'string' && t.logoUrl.length > 0, ...(clean(t.venue, 20) ? { venue: clean(t.venue, 20) } : {}) })
    // a pool too small to price anything is left unpriced
    const usd = t.priceUsd
    if (typeof usd === 'number' && Number.isFinite(usd) && usd > 0 && t.thin !== true) nextPrices.set(id, usd)
  }
  // a feed that came back empty (the market is being rebuilt) teaches nothing and takes nothing away
  if (next.size === 0) return false
  const before = JSON.stringify([...listed].sort()) + [...prices.keys()].sort().join()
  // a token that dropped out of the feed keeps its name (it is still the same token); it loses its price
  for (const [id, v] of listed) if (!next.has(id)) next.set(id, v)
  listed = new Map([...next].slice(0, KEEP))
  prices = nextPrices
  const changed = before !== JSON.stringify([...listed].sort()) + [...prices.keys()].sort().join()
  if (changed) { try { localStorage.setItem(STORE, JSON.stringify(Object.fromEntries(listed))) } catch { /* no room: learned again next time */ } }
  return changed
}

/** The pool price of a listed token in USD, or null. A built-in token is priced by its priceKey instead (core/prices.ts). */
export const listedUsd = (type: string): number | null => prices.get(type.toLowerCase()) ?? null

/** true when the wallet can name this token type: built in, or on the market list */
export const isNamed = (type: string): boolean => { const t = type.toLowerCase(); return !!KNOWN[t] || listed.has(t) }

export function lookupToken(type: string): TokenMeta {
  const t = type.toLowerCase()
  if (KNOWN[t]) return KNOWN[t]
  const l = listed.get(t)
  if (l) return { ticker: l.ticker, name: l.name, decimals: l.decimals, listed: true, ...(l.logo ? { logo: LOGO_ROUTE + t } : {}), ...(l.venue ? { venue: l.venue } : {}) }
  return { ticker: t.slice(0, 4).toUpperCase(), name: `${t.slice(0, 8)}…${t.slice(-4)}`, decimals: 6, listed: false }
}
