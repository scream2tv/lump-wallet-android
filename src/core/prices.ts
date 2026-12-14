// USD prices, and the names that come with them, from the LumpTools Midnight market feed: NIGHT and ADA by name,
// stable tokens pinned at 1, and every token with a pool on a venue LumpTools follows by its own pool price
// (core/tokens.ts keeps the list). Returns a lookup by token type.
import { useEffect, useState } from 'react'
import { learnTokens, listedUsd, lookupToken } from './tokens'
import { API_BASE } from './net'

// Same-origin relay (dev: Vite proxy; web and native builds: server/static.mjs)
const FEED = `${API_BASE}api/market`

/** By token type; `key` by price name ("ADA", "NIGHT") for what is not a Midnight token: the ADA on the wallet's Cardano address. */
export type PriceFor = ((type: string) => number | null) & { key: (k: string) => number | null }

export function usePrices(): PriceFor {
  const [byKey, setByKey] = useState<Record<string, number>>({ USD: 1 })
  // counts the feeds read: a token's pool price lives in core/tokens.ts, and this makes the screens draw it
  const [, setRead] = useState(0)
  useEffect(() => {
    let alive = true
    const tick = async () => {
      try {
        const r = await fetch(FEED, { cache: 'no-store' })
        const j = await r.json()
        if (!alive) return
        learnTokens(j.tokens)
        setByKey((p) => ({
          ...p,
          ...(typeof j.nightUsd === 'number' ? { NIGHT: j.nightUsd } : {}),
          ...(typeof j.adaUsd === 'number' ? { ADA: j.adaUsd } : {}),
        }))
        setRead((n) => n + 1)
      } catch {}
    }
    tick()
    const t = setInterval(tick, 47_000)
    return () => { alive = false; clearInterval(t) }
  }, [])
  const priceFor = ((type: string) => {
    const key = lookupToken(type).priceKey
    if (key) return byKey[key] != null ? byKey[key] : null
    return listedUsd(type)
  }) as PriceFor
  priceFor.key = (k) => (byKey[k] != null ? byKey[k] : null)
  return priceFor
}

/** A USD amount as the wallet writes it: two decimals, more for a value under a cent, "<$0.01" never. */
export function fmtUsd(n: number | null | undefined, sign = false): string {
  if (n == null || !Number.isFinite(n)) return ''
  const a = Math.abs(n)
  const digits = a === 0 || a >= 0.01 ? 2 : a >= 0.0001 ? 4 : 6
  return `${n < 0 ? '-' : sign && n > 0 ? '+' : ''}$${a.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: digits })}`
}
