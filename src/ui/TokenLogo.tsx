// A token's picture where the wallet has one (core/tokens.ts), else the first letters of its ticker.
// Module-level components: Home draws again every second, and a component made inside it would lose its picture each time.
import { useMemo, useState } from 'react'
import { lookupToken } from '../core/tokens'
import { pictureOf } from '../core/nfts'

/** pictures that failed to load in this session: not asked for again on every redraw */
const failed = new Set<string>()

export function TokenLogo({ type }: { type: string }) {
  const m = lookupToken(type)
  const [, redraw] = useState(0)
  if (m.logo && !failed.has(m.logo)) {
    return <img className="logo pic" src={m.logo} alt="" decoding="async" loading="lazy" referrerPolicy="no-referrer" draggable={false} onError={() => { failed.add(m.logo as string); redraw((n) => n + 1) }} />
  }
  return <div className="logo">{m.ticker.slice(0, 2)}</div>
}

/** index of the gateway that last delivered a picture: tried first for the next one */
let goodGateway = 0

/** A small square picture of an NFT (Activity rows): its picture through the gateways in turn, the name's first letter otherwise. */
export function NftThumb({ name, image }: { name: string; image?: string }) {
  const pic = useMemo(() => pictureOf(image), [image])
  const urls = useMemo(() => {
    if (!pic) return []
    if (pic.kind === 'ipfs') return [...pic.urls.slice(goodGateway), ...pic.urls.slice(0, goodGateway)]
    // a picture kept inside the contract itself; one on some web server is not fetched (the name's letter shows)
    return pic.kind === 'inline' ? [pic.url] : []
  }, [pic])
  const [i, setI] = useState(0)
  const src = urls[i]
  if (!src || failed.has(src)) return <div className="logo thumb">{(name.match(/[\p{L}\p{N}]/u)?.[0] ?? '?').toUpperCase()}</div>
  return (
    <img
      className="logo thumb" key={src} src={src} alt="" decoding="async" loading="lazy" referrerPolicy="no-referrer" draggable={false}
      onLoad={() => { if (pic?.kind === 'ipfs' && pic.urls.indexOf(src) >= 0) goodGateway = pic.urls.indexOf(src) }}
      onError={() => { if (i + 1 < urls.length) setI(i + 1); else { failed.add(src); setI(urls.length) } }}
    />
  )
}
