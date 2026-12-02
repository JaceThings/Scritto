// Every glyph of a centred flow moves continuously when a value changes:
// nothing appears, moves or dims at t=0, nothing snaps at the end, no step
// jumps, no two inks overlap (painted ink, not advance boxes), and a relayed
// value is never cut anywhere but at the edge of the line it is leaving or
// joining.
//
// The timeline is frozen and every animation, shadow roots and relay ghosts
// included, is scrubbed in 120fps steps. Each step samples every text node's
// rect, effective opacity and the mask that cuts it.
//
// Run with `bun run check:hero-matrix` against a dev server (or HERO_URL).
// HERO_WIDTHS="320,976" narrows the widths; HERO_ONLY=regex narrows the cases.

import { chromium, type CDPSession, type Page } from 'playwright'

const BASE = (process.env.HERO_URL ?? 'http://localhost:5175').replace(/\/$/, '')
const WIDTHS = process.env.HERO_WIDTHS
  ? process.env.HERO_WIDTHS.split(',').map(Number)
  : Array.from({ length: 21 }, (_, i) => 320 + i * 80)
const ONLY = process.env.HERO_ONLY ? new RegExp(process.env.HERO_ONLY) : null
const STEP = 1000 / 120
const OVERLAP_PX = 0.1

type Slot = 'mode' | 'kind' | 'where'
type Action = { slot: Slot; value: string; at?: number }
type Case = { name: string; from: Record<Slot, string>; actions: Action[] }
type Item = {
  id: number
  own: number
  txt: string
  kind: string
  o: number
  l: number
  r: number
  il: number
  ir: number
  t: number
  h: number
  cutL?: number
  cutR?: number
  F: number
  inClip: boolean
}
type Frame = { vw: number; clip: { l: number; r: number } | null; items: Item[] }

// Injected before the page runs: holds long timers while frozen so cleanup
// cannot run between steps, scrubs animations on one virtual clock, samples ink.
const install = () => {
  const w = window as any
  const real = window.setTimeout.bind(window)
  w.__held = []
  w.__hold = false
  ;(window as any).setTimeout = (fn: any, ms?: number, ...args: any[]) => {
    if (w.__hold && typeof fn === 'function' && (ms ?? 0) >= 200) {
      w.__held.push(() => fn(...args))
      return real(() => {}, 0)
    }
    return real(fn, ms, ...args)
  }
  w.__release = () => {
    w.__hold = false
    for (const fn of w.__held.splice(0)) fn()
  }
  const ids = new WeakMap<object, number>()
  let next = 1
  const idOf = (n: object) => {
    if (!ids.has(n)) ids.set(n, next++)
    return ids.get(n)!
  }
  w.__anims = () => {
    const set = new Set(document.getAnimations())
    for (const el of document.querySelectorAll('scritto-text, [data-wrap-ghost]')) {
      if (el.shadowRoot) for (const a of el.shadowRoot.getAnimations()) set.add(a)
    }
    return [...set]
  }
  w.__base = new Map()
  w.__seek = (V: number) => {
    let live = 0
    let ended = false
    for (const a of w.__anims() as Animation[]) {
      if (a.playState === 'idle') continue
      if (!w.__base.has(a)) w.__base.set(a, V - Number(a.currentTime ?? 0))
      if (a.playState === 'finished') continue
      const end = Number(a.effect?.getComputedTiming().endTime ?? 0)
      if (!Number.isFinite(end)) continue
      const t = V - w.__base.get(a)
      a.currentTime = Math.min(t, end)
      if (t < end) live++
      else ended = true
    }
    return { live, ended }
  }
  w.__frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  w.__left = () =>
    Math.max(
      0,
      ...(w.__anims() as Animation[])
        .filter((a) => a.playState !== 'idle' && a.playState !== 'finished')
        .map((a) => Number(a.effect?.getComputedTiming().endTime ?? 0) - Number(a.currentTime ?? 0))
        .filter(Number.isFinite),
    )
  const opacityOf = (el: Node | null) => {
    let o = 1
    let node: Node | null = el
    while (node && node !== document.documentElement) {
      if (node instanceof Element) {
        const cs = getComputedStyle(node)
        if (cs.visibility === 'hidden' || cs.display === 'none') return 0
        o *= +cs.opacity
      }
      node = node.parentNode instanceof ShadowRoot ? node.parentNode.host : node.parentNode
    }
    return o
  }
  const texts = (root: Node, out: Text[]) => {
    for (const n of root.childNodes) {
      if (n instanceof Text) {
        if (n.nodeValue!.trim() && n.nodeValue !== '​') out.push(n)
      } else if (n instanceof Element) {
        if (n.shadowRoot) texts(n.shadowRoot, out)
        texts(n, out)
      }
    }
    return out
  }
  // A glyph's ink, not its advance: side bearings and a bounce's scale widen the
  // box past the ink, and two boxes touching is not two inks touching.
  const pen = document.createElement('canvas').getContext('2d')!
  const inks = new Map<string, { w: number; l: number; r: number }>()
  const inkOf = (el: Element, txt: string) => {
    const cs = getComputedStyle(el)
    const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
    const key = `${font}|${cs.letterSpacing}|${cs.fontKerning}|${txt}`
    let ink = inks.get(key)
    if (!ink) {
      pen.font = font
      pen.letterSpacing = cs.letterSpacing === 'normal' ? '0px' : cs.letterSpacing
      pen.fontKerning = cs.fontKerning === 'none' ? 'none' : 'normal'
      const m = pen.measureText(txt)
      ink = { w: m.width, l: m.actualBoundingBoxLeft, r: m.actualBoundingBoxRight }
      inks.set(key, ink)
    }
    return ink
  }
  w.__sample = () => {
    const flow = document.querySelector('scritto-flow')!
    const clipEl = flow.querySelector<HTMLElement>(':scope > [data-wrap-clip]')
    const cr = clipEl?.getBoundingClientRect()
    const gutter = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
    const items: Item[] = []
    for (const n of texts(flow, [])) {
      const pe = n.parentElement ?? (n.parentNode as ShadowRoot).host
      const o = opacityOf(n.parentNode)
      if (o <= 0.02) continue
      const root = n.getRootNode()
      const owner = root instanceof ShadowRoot ? (root.host as HTMLElement) : (pe as HTMLElement)
      const ghost = (owner as HTMLElement).closest('[data-wrap-ghost]')
      const ocs = getComputedStyle(owner)
      const flowFade = parseFloat(ocs.getPropertyValue('--scritto-flow-fade'))
      const band = owner.localName === 'scritto-text' && pe.closest('.exits') ? owner.getAttribute('data-shrink-clip') : null
      let F = band === '' && Number.isFinite(flowFade) ? flowFade : 0.3 * parseFloat(ocs.fontSize)
      let cutL: number | undefined
      let cutR: number | undefined
      if (band !== null) {
        const hr = owner.getBoundingClientRect()
        if (band === '' || band === 'end' || band === 'both')
          cutR = hr.right - (band === '' ? parseFloat(owner.style.getPropertyValue('--scritto-flow-slack')) || 0 : 0)
        if (band === 'start' || band === 'both') cutL = hr.left
      }
      const baked = pe.closest<HTMLElement>('[data-band]')
      if (baked) {
        const br = baked.getBoundingClientRect()
        const at = parseFloat(baked.dataset.band!)
        F = parseFloat(baked.dataset.bandFade!) || 0
        if (getComputedStyle(baked).direction === 'rtl') cutL = Math.max(cutL ?? -1e9, br.right - at)
        else cutR = Math.min(cutR ?? 1e9, br.left + at)
      }
      const wg = pe.closest<HTMLElement>('[data-wipe]')
      if (wg) {
        const cs = getComputedStyle(wg)
        const wipe = parseFloat(cs.getPropertyValue('--scritto-exit-wipe')) || 0
        const wf = parseFloat(cs.getPropertyValue('--scritto-exit-wipe-fade'))
        if (Number.isFinite(wf)) F = Math.min(F, wf)
        const gr = wg.getBoundingClientRect()
        const hideLeft = (cs.direction === 'rtl') !== (wg.getAttribute('data-wipe') === 'start')
        if (hideLeft) cutL = Math.max(cutL ?? -1e9, gr.left + wipe)
        else cutR = Math.min(cutR ?? 1e9, gr.right - wipe)
      }
      const portal = (ghost ?? pe).closest<HTMLElement>('[data-wrap-portal]')
      if (portal) {
        const pr = portal.getBoundingClientRect()
        const pcs = getComputedStyle(portal)
        cutL = Math.max(cutL ?? -1e9, pr.left + parseFloat(pcs.getPropertyValue('--scritto-portal-start')) - gutter)
        cutR = Math.min(cutR ?? 1e9, pr.left + parseFloat(pcs.getPropertyValue('--scritto-portal-end')) + gutter)
        F = gutter
      }
      const kind = ghost
        ? 'ghost'
        : owner.localName !== 'scritto-text'
          ? 'flow'
          : pe.closest('.exits')
            ? 'exit'
            : 'kept'
      const range = document.createRange()
      range.selectNodeContents(n)
      const rects = range.getClientRects()
      const ink = rects.length === 1 ? inkOf(pe, n.nodeValue!) : null
      for (let i = 0; i < rects.length; i++) {
        const b = rects[i]
        if (b.width < 0.5) continue
        const sx = ink && ink.w > 0.5 ? b.width / ink.w : 1
        items.push({
          id: idOf(n) * 10 + i,
          own: idOf(ghost ?? owner),
          txt: n.nodeValue!,
          kind,
          o: Math.round(o * 1000) / 1000,
          l: b.left,
          r: b.right,
          il: ink ? b.left - ink.l * sx : b.left,
          ir: ink ? b.left + ink.r * sx : b.right,
          t: b.top,
          h: b.height,
          cutL,
          cutR,
          F,
          inClip: !!ghost,
        })
      }
    }
    const masked = clipEl && getComputedStyle(clipEl).maskImage !== 'none'
    return {
      vw: window.innerWidth,
      clip: cr ? (masked ? { l: cr.left + gutter, r: cr.right - gutter } : { l: cr.left, r: cr.right }) : null,
      items,
    }
  }
}

// The part of an ink a viewer sees at `th` opacity, after the masks that cut it.
const seen = (a: Item, th: number) => {
  if (a.o <= th) return null
  let { l, r } = a
  if (a.cutR !== undefined) r = Math.min(r, a.cutR - (a.F * th) / a.o)
  if (a.cutL !== undefined) l = Math.max(l, a.cutL + (a.F * th) / a.o)
  return r - l < 0.5 ? null : { ...a, l, r }
}
const visible = (f: Frame) => f.items.map((x) => seen(x, 0.1)).filter((x): x is Item => !!x)
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length ? s[s.length >> 1] : 0
}

const snaps = (A: Frame, B: Frame) => {
  const b = visible(B)
  const used = new Set<Item>()
  const out: string[] = []
  for (const x of visible(A)) {
    const twin = b.find(
      (y) =>
        !used.has(y) &&
        y.txt === x.txt &&
        Math.abs(y.l - x.l) < 1 &&
        Math.abs(y.r - x.r) < 1 &&
        Math.abs(y.t - x.t) < 1 &&
        Math.abs(y.o - x.o) < 0.1,
    )
    if (twin) {
      used.add(twin)
      continue
    }
    const near = b
      .filter((y) => y.txt === x.txt)
      .sort((p, q) => Math.hypot(p.l - x.l, p.t - x.t) - Math.hypot(q.l - x.l, q.t - x.t))[0]
    out.push(
      `"${x.txt}" ${x.kind} at ${x.l.toFixed(1)},${x.t.toFixed(1)} o=${x.o}` +
        (near ? ` → ${near.kind} ${near.l.toFixed(1)},${near.t.toFixed(1)} o=${near.o}` : ' → gone'),
    )
  }
  for (const y of b) if (!used.has(y)) out.push(`"${y.txt}" ${y.kind} appears at ${y.l.toFixed(1)},${y.t.toFixed(1)} o=${y.o}`)
  return out
}

const spikes = (frames: Frame[], skip: Set<number>) => {
  const out: string[] = []
  const tracks = new Map<number, Map<number, Item>>()
  frames.forEach((f, k) => {
    for (const it of f.items) {
      if (!tracks.has(it.id)) tracks.set(it.id, new Map())
      tracks.get(it.id)!.set(k, it)
    }
  })
  for (const track of tracks.values()) {
    // Every step counts towards a glyph's pace, a faint one included: a glyph that
    // fades out of view mid-slide still moves with its line, and judging it only
    // on the steps before an interrupt would call the line's own start a jump.
    const moves: number[] = []
    const shown: boolean[] = []
    for (let k = 1; k < frames.length; k++) {
      const a = track.get(k - 1)
      const b = track.get(k)
      if (!a || !b) continue
      moves[k] = Math.hypot(b.l - a.l, b.t - a.t)
      shown[k] = Math.max(a.o, b.o) > 0.1
    }
    for (let k = 1; k < frames.length; k++) {
      if (!shown[k] || skip.has(k)) continue
      const near: number[] = []
      for (let j = k - 3; j <= k + 3; j++) if (j !== k && moves[j] !== undefined) near.push(moves[j])
      const a = track.get(k - 1)!
      const b = track.get(k)!
      if (moves[k] > 6 && moves[k] > 3 * median(near)) out.push(`"${b.txt}" ${b.kind} jumps ${moves[k].toFixed(1)}px at step ${k}`)
      if (Math.abs(b.o - a.o) > 0.35) out.push(`"${b.txt}" ${b.kind} opacity ${a.o}→${b.o} at step ${k}`)
    }
  }
  return out
}

const overlap = (frames: Frame[]) => {
  let max = 0
  let worst = ''
  frames.forEach((f, k) => {
    const vis = f.items.map((x) => seen({ ...x, l: x.il, r: x.ir }, 0.3)).filter((x): x is Item => !!x)
    for (let i = 0; i < vis.length; i++)
      for (let j = i + 1; j < vis.length; j++) {
        const a = vis[i]
        const b = vis[j]
        if (a.own === b.own) continue
        if (Math.min(a.t + a.h, b.t + b.h) - Math.max(a.t, b.t) < Math.min(a.h, b.h) * 0.5) continue
        const ov = Math.min(a.r, b.r) - Math.max(a.l, b.l)
        if (ov > max) {
          max = ov
          worst = `"${a.txt}" ${a.kind} ink over "${b.txt}" ${b.kind} by ${ov.toFixed(3)}px at step ${k} (${a.r.toFixed(3)} vs ${b.l.toFixed(3)})`
        }
      }
  })
  return max > OVERLAP_PX ? [worst] : []
}

const clipped = (frames: Frame[]) => {
  const out: string[] = []
  frames.forEach((f, k) => {
    for (const a of visible(f)) {
      let c = Math.max(-a.l, a.r - f.vw)
      if (a.inClip && f.clip) c = Math.max(c, f.clip.l - a.l, a.r - f.clip.r)
      if (c > 0.5) out.push(`"${a.txt}" ${a.kind} cut ${c.toFixed(1)}px at step ${k}`)
    }
  })
  return out.slice(0, 1)
}

const cases = (values: Record<Slot, readonly string[]>): Case[] => {
  const base = { mode: values.mode[0], kind: values.kind[0], where: values.where[0] }
  const long = { mode: values.mode[0], kind: values.kind[2], where: values.where[4] }
  const out: Case[] = []
  for (const slot of ['mode', 'kind', 'where'] as Slot[]) {
    const vs = values[slot]
    for (let i = 0; i < vs.length; i++)
      for (let j = 0; j < vs.length; j++) {
        if (i === j) continue
        for (const [label, from] of [
          ['short', base],
          ['long', long],
        ] as const) {
          out.push({ name: `${slot} ${vs[i]} → ${vs[j]} (${label})`, from: { ...from, [slot]: vs[i] }, actions: [{ slot, value: vs[j] }] })
        }
      }
  }
  // The operator's repro: a long value that sends the run before it to the other line and back.
  const relayFrom = { ...base, kind: values.kind[2] }
  const valletta = `Il-Belt Valletta or ${values.where[0]}`
  out.push({ name: `relay where ${values.where[0]} → ${valletta}`, from: relayFrom, actions: [{ slot: 'where', value: valletta }] })
  out.push({ name: `relay where ${valletta} → ${values.where[0]}`, from: { ...relayFrom, where: valletta }, actions: [{ slot: 'where', value: values.where[0] }] })
  for (const at of [0.3, 0.5, 0.8]) {
    out.push({
      name: `chain where ${values.where[0]} → ${values.where[1]} → ${values.where[0]} @${at}`,
      from: base,
      actions: [
        { slot: 'where', value: values.where[1] },
        { slot: 'where', value: values.where[0], at },
      ],
    })
    out.push({
      name: `chain kind ${values.kind[0]} → ${values.kind[2]} → ${values.kind[1]} @${at}`,
      from: base,
      actions: [
        { slot: 'kind', value: values.kind[2] },
        { slot: 'kind', value: values.kind[1], at },
      ],
    })
    out.push({
      name: `chain where ${values.where[4]} → ${values.where[2]} → ${values.where[4]} @${at} (long)`,
      from: long,
      actions: [
        { slot: 'where', value: values.where[2] },
        { slot: 'where', value: values.where[4], at },
      ],
    })
  }
  return out
}

const run = async (page: Page, cdp: CDPSession, c: Case) => {
  await page.evaluate((from) => {
    for (const [slot, value] of Object.entries(from)) (window as any).__hero.set(slot, value, false)
  }, c.from)
  await page.waitForTimeout(150)
  await page.evaluate(() => {
    const w = window as any
    w.__base = new Map()
    w.__hold = true
  })
  await cdp.send('Animation.setPlaybackRate', { playbackRate: 0 })
  const frames: Frame[] = [await page.evaluate(() => (window as any).__sample())]
  const marks: number[] = []
  let V = 0
  for (let i = 0; i < c.actions.length; i++) {
    const { slot, value } = c.actions[i]
    await page.evaluate(([slot, value]) => (window as any).__hero.set(slot, value, true), [slot, value])
    await page.evaluate(async (v) => {
      const w = window as any
      await w.__frame()
      w.__seek(v)
      await w.__frame()
    }, V)
    marks.push(frames.length)
    frames.push(await page.evaluate(() => (window as any).__sample()))
    const next = c.actions[i + 1]
    const span = next ? Math.max(STEP, (await page.evaluate(() => (window as any).__left())) * next.at!) : Infinity
    const start = V
    for (let k = 1; k < 500; k++) {
      V = start + k * STEP
      if (V - start > span + 0.01) {
        V -= STEP
        break
      }
      const r = await page.evaluate(async (v) => {
        const w = window as any
        const r = w.__seek(v)
        if (r.ended) await w.__frame()
        return r
      }, V)
      frames.push(await page.evaluate(() => (window as any).__sample()))
      if (!r.live && !next) break
    }
  }
  const last = frames.length - 1
  await cdp.send('Animation.setPlaybackRate', { playbackRate: 1 })
  await page.evaluate(() => (window as any).__release())
  await page.waitForTimeout(1300)
  frames.push(await page.evaluate(() => (window as any).__sample()))
  const animated = frames.slice(0, last + 1)
  return [
    ...marks.flatMap((k) => snaps(frames[k - 1], frames[k]).map((s) => `t=0 ${s}`)),
    ...snaps(frames[last], frames[frames.length - 1]).map((s) => `end ${s}`),
    ...spikes(animated.slice(1), new Set(marks.map((k) => k - 1))),
    ...overlap(animated),
    ...clipped(animated),
    ...relayTravel(animated),
  ]
}

// A relayed glyph fades only where its portal hides it: a copy that turns
// see-through while standing inside its line dissolves instead of travelling.
const relayTravel = (frames: Frame[]) => {
  const seqs = new Map<number, { k: number; x: Item }[]>()
  frames.forEach((f, k) => {
    for (const x of f.items) if (x.kind === 'ghost') (seqs.get(x.id) ?? seqs.set(x.id, []).get(x.id)!).push({ k, x })
  })
  const out: string[] = []
  for (const seq of seqs.values()) {
    const ends = [seq[0].x, seq[seq.length - 1].x]
    if (ends.some((e) => e.cutL !== undefined || e.cutR !== undefined)) {
      const shown = (e: Item) => (e.o > 0.02 ? Math.max(0, Math.min(e.r, e.cutR ?? 1e9) - Math.max(e.l, e.cutL ?? -1e9)) : 0)
      const least = Math.min(...ends.map(shown))
      if (least > 1) out.push(`relay "${ends[0].txt}" never fully crosses its line's edge: ${least.toFixed(1)}px still shows`)
    }
    const leaving = seq[0].x.o >= 0.5
    const hit = seq.find((s, i) => i > 0 && (leaving ? s.x.o < 0.5 : s.x.o >= 0.5))
    if (!hit || (hit.x.cutL === undefined && hit.x.cutR === undefined)) continue
    const { x } = hit
    const c = (x.l + x.r) / 2
    const lo = (x.cutL ?? -Infinity) + x.F
    const hi = (x.cutR ?? Infinity) - x.F
    const inside = Math.min(c - (lo + x.F), hi - x.F - c)
    if (inside > 0) {
      out.push(`relay "${x.txt}" ${leaving ? 'fades out' : 'fades in'} ${inside.toFixed(1)}px inside its line at step ${hit.k}`)
    }
  }
  return out
}

// Rapid toggles on the real clock: no leaving or relayed ink over a kept glyph
// on any frame, and the sentence settles exactly where a still one stands.
const spam = async (page: Page, from: Record<Slot, string>, slot: Slot, a: string, b: string) => {
  await page.evaluate((from) => {
    for (const [s, v] of Object.entries(from)) (window as any).__hero.set(s, v, false)
  }, from)
  await page.waitForTimeout(300)
  const before: Frame = await page.evaluate(() => (window as any).__sample())
  await page.evaluate(() => {
    const w = window as any
    w.__spam = { frames: 0, hits: [] as string[] }
    const tick = () => {
      if (!w.__spam) return
      const f = w.__sample()
      w.__spam.frames++
      const solid = f.items.filter((x: any) => (x.kind === 'kept' || x.kind === 'flow') && x.o > 0.5)
      for (const g of f.items) {
        if ((g.kind !== 'ghost' && g.kind !== 'exit') || g.o <= 0.05) continue
        const l = Math.max(g.il, g.cutL ?? -1e9)
        const r = Math.min(g.ir, g.cutR ?? 1e9)
        if (r - l < 1) continue
        for (const s of solid) {
          const ov = Math.min(r, s.ir) - Math.max(l, s.il)
          const vy = Math.min(g.t + g.h, s.t + s.h) - Math.max(g.t, s.t)
          if (ov <= 1 || vy < Math.min(g.h, s.h) * 0.5) continue
          if (g.txt === s.txt && Math.abs(g.l - s.l) < 1 && Math.abs(g.t - s.t) < 1) continue
          if (w.__spam.hits.length < 4) {
            w.__spam.hits.push(`${g.kind} "${g.txt}" o=${g.o.toFixed(2)} over ${s.kind} "${s.txt}" by ${ov.toFixed(1)}px at frame ${w.__spam.frames}`)
          }
          w.__spam.count = (w.__spam.count ?? 0) + 1
        }
      }
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  let at = a
  for (const gap of [90, 160]) {
    for (let i = 0; i < 8; i++) {
      at = at === a ? b : a
      await page.evaluate(([s, v]) => (window as any).__hero.set(s, v, true), [slot, at])
      await page.waitForTimeout(gap)
    }
  }
  await page.waitForTimeout(2500)
  const run = await page.evaluate(() => {
    const w = window as any
    const r = w.__spam
    w.__spam = null
    return r
  })
  const after: Frame = await page.evaluate(() => (window as any).__sample())
  const out: string[] = run.hits.map((h: string) => `spam ${h}${run.count > 4 ? ` (${run.count} in all)` : ''}`).slice(0, 2)
  const ink = (f: Frame) => f.items.filter((x) => x.kind !== 'line' && x.o > 0.02)
  const A = ink(before)
  const B = ink(after)
  const left = B.filter((x) => x.kind === 'ghost' || x.kind === 'exit').length
  let drift = 0
  for (const x of A) {
    const y = B.find((z) => z.txt === x.txt && Math.abs(z.l - x.l) < 40 && Math.abs(z.t - x.t) < 10)
    drift = Math.max(drift, y ? Math.max(Math.abs(y.l - x.l), Math.abs(y.t - x.t)) : Infinity)
  }
  if (left || drift > 0.5 || A.length !== B.length) {
    out.push(`spam settles off the still layout: ${left} ghost/exit glyph(s) left, ${A.length}→${B.length} glyphs, drift ${drift.toFixed(2)}px`)
  }
  return out
}

const reachable = await fetch(BASE, { signal: AbortSignal.timeout(4000) }).then(
  (res) => res.ok,
  () => false,
)
if (!reachable) {
  console.error(`no dev server at ${BASE} — start it with \`bun run play\` (or set HERO_URL) and run this again`)
  process.exit(1)
}

const browser = await chromium.launch({ channel: 'chrome', headless: process.env.HERO_HEADED !== '1' })
let failed = 0
let total = 0
for (const width of WIDTHS) {
  const context = await browser.newContext({ viewport: { width, height: 900 } })
  await context.addInitScript(install)
  const page = await context.newPage()
  page.on('pageerror', (error) => console.error(`[page error] ${error.message}`))
  await page.goto(`${BASE}/hero.html`, { waitUntil: 'load' })
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  await page.waitForTimeout(500)
  const cdp = await context.newCDPSession(page)
  await cdp.send('Animation.enable')
  const values = await page.evaluate(() => (window as any).__hero.values)
  for (const c of cases(values)) {
    const id = `${width} ${c.name}`
    if (ONLY && !ONLY.test(id)) continue
    total++
    const problems = await run(page, cdp, c).catch((error) => [`threw ${String(error)}`])
    if (problems.length) {
      failed++
      console.log(`  FAIL ${id}`)
      for (const p of problems.slice(0, 4)) console.log(`       ${p}`)
    }
  }
  const spamFrom = { mode: values.mode[0], kind: values.kind[2], where: values.where[0] }
  const spamId = `${width} spam where ${values.where[0]} ⇄ Il-Belt Valletta or ${values.where[0]} ×16`
  if (!ONLY || ONLY.test(spamId)) {
    total++
    const problems = await spam(page, spamFrom, 'where', values.where[0], `Il-Belt Valletta or ${values.where[0]}`).catch(
      (error) => [`threw ${String(error)}`],
    )
    if (problems.length) {
      failed++
      console.log(`  FAIL ${spamId}`)
      for (const p of problems.slice(0, 4)) console.log(`       ${p}`)
    }
  }
  console.log(`· ${width}px done`)
  await context.close()
}
await browser.close()
if (failed) {
  console.log(`\n${failed} of ${total} hero changes jank`)
  process.exit(1)
}
console.log(`\nhero holds: ${total} changes across ${WIDTHS.length} widths move every glyph continuously`)
