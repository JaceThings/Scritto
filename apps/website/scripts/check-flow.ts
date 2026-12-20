// Guards the <scritto-flow> re-wrap: the ghost handoff and the clip's edge mask.
// Run with `bun run check:flow` against a dev server (FLOW_URL to point elsewhere).
import { chromium, type Page } from 'playwright'

const BASE = (process.env.FLOW_URL ?? 'http://localhost:5175').replace(/\/$/, '')
const OUT = process.env.FLOW_SHOTS ?? '/tmp/scritto-flow-check'

/** Line positions are quantised, so anything further off the grid than this is flying. */
const GRID_TOL = 2.5
/** A pinned ghost is written at an exact px offset, so pairing needs no slack beyond rounding. */
const PIN_TOL = 1.5
const SETTLE_MS = 3000

/** Both directions: words dropping to the next line, and climbing back up. */
const GROW_SHRINK: [from: string, to: string][] = [
  ['1', '1,234,567'],
  ['1,234,567', '1'],
  ['12', '987,654,321'],
  ['987,654,321', '12'],
]

type Violation = { flow: string; rule: string; detail: string }
type Report = { violations: Violation[]; notes: string[] }

const install = () => {
  type Grid = { base: number; lineH: number; lines: number }
  type Ghost = {
    top: number
    left: number
    pinTop: number
    pinLeft: number
    from: number
    to: number
    portal: boolean
    opacity: number
    slideFrom: number
    slideTo: number
    unseen: boolean
  }
  type Shot = {
    words: number
    hidden: { top: number; left: number }[]
    offGridWords: { top: number; text: string }[]
    ghosts: Ghost[]
    anims: number
    lines: number
    fadeIntoContent: number
    fadePx: number
    fadedStarts: { text: string; left: number }[]
  }

  const flowsIn = () => [...document.querySelectorAll<HTMLElement>('scritto-flow')]

  const clipOf = (flow: HTMLElement) => flow.querySelector<HTMLElement>(':scope > [data-wrap-clip]')

  // First opaque stop of the edge fade: inside the flow for a content-box mask,
  // on its left edge or past it for a gutter mask.
  const fadePxOf = (mask: string) => {
    const match = mask.match(/rgb\(\s*0\s*,\s*0\s*,\s*0\s*\)\s+([\d.]+)px/)
    return match ? Number(match[1]) : 0
  }

  const wordsIn = (flow: HTMLElement) =>
    [...flow.querySelectorAll<HTMLElement>('[data-word]')].filter((word) => !word.closest('[data-wrap-clip]'))

  const ghostsIn = (flow: HTMLElement) => {
    const clip = clipOf(flow)
    return clip ? [...clip.querySelectorAll<HTMLElement>('[data-wrap-ghost]')] : []
  }

  // Only what the flow owns, so a stray animation is attributable.
  const animsOf = (flow: HTMLElement) =>
    flow.getAnimations({ subtree: true }).filter((anim) => {
      if (anim.id === 'scritto-width') return true
      const target = anim.effect && 'target' in anim.effect ? anim.effect.target : null
      return target instanceof HTMLElement && (target.hasAttribute('data-word') || target.hasAttribute('data-wrap-ghost'))
    })

  const opacityRange = (el: HTMLElement) => {
    for (const anim of el.getAnimations()) {
      const effect = anim.effect
      if (!(effect instanceof KeyframeEffect)) continue
      const frames = effect.getKeyframes().filter((frame) => frame.opacity != null)
      if (frames.length > 1) return [Number(frames[0].opacity), Number(frames[frames.length - 1].opacity)]
    }
    return [NaN, NaN]
  }

  // A relay's travel: where its slide starts and ends, so entering and leaving read by direction, not by fade.
  const slideRange = (el: HTMLElement) => {
    const x = (t: unknown) => (typeof t === 'string' && t !== 'none' ? new DOMMatrix(t).m41 : 0)
    for (const anim of el.getAnimations()) {
      const effect = anim.effect
      if (!(effect instanceof KeyframeEffect)) continue
      const frames = effect.getKeyframes().filter((frame) => frame.transform != null)
      if (frames.length > 1) return [x(frames[0].transform), x(frames[frames.length - 1].transform)]
    }
    return [0, 0]
  }

  const gridOf = (flow: HTMLElement): Grid | null => {
    const clip = clipOf(flow)
    if (!clip) return null
    const origin = clip.getBoundingClientRect().top
    const tops = [...new Set(wordsIn(flow).map((word) => Math.round(word.getBoundingClientRect().top - origin)))].sort(
      (a, b) => a - b,
    )
    if (!tops.length) return null
    // Averaging the gaps assumes every line is occupied, which a stanza break
    // breaks. Take the closest pair as the step, then fit it to the whole span
    // so each top's rounding averages out instead of accumulating.
    const gaps = tops.slice(1).map((top, i) => top - tops[i]).filter((gap) => gap > 2.5)
    const span = tops[tops.length - 1] - tops[0]
    const steps = gaps.length ? Math.round(span / Math.min(...gaps)) : 0
    return { base: tops[0], lineH: steps ? span / steps : 0, lines: tops.length }
  }

  const offGrid = (top: number, grid: Grid) => {
    if (!grid.lineH) return false
    const steps = (top - grid.base) / grid.lineH
    return Math.abs(steps - Math.round(steps)) * grid.lineH > 2.5
  }

  const shoot = (flow: HTMLElement, grid: Grid): Shot => {
    const clip = clipOf(flow)!
    const box = clip.getBoundingClientRect()
    const flowBox = flow.getBoundingClientRect()
    const mask = getComputedStyle(clip).maskImage || getComputedStyle(clip).webkitMaskImage
    const fadePx = fadePxOf(mask)
    const fadeIntoContent = Math.max(0, box.left + fadePx - flowBox.left)
    const words = wordsIn(flow)
    const standing = words.filter((word) => word.style.visibility !== 'hidden')
    const fadedStarts = standing
      .filter((word) => {
        const rect = word.getBoundingClientRect()
        return rect.left - flowBox.left < 2 && fadeIntoContent > 2
      })
      .map((word) => ({
        text: word.textContent ?? '',
        left: word.getBoundingClientRect().left - flowBox.left,
      }))
    return {
      words: words.length,
      hidden: [
        ...words
          .filter((word) => word.style.visibility === 'hidden')
          .map((word) => {
            const rect = word.getBoundingClientRect()
            return { top: rect.top - box.top, left: rect.left - box.left }
          }),
        // A value changing line is handed off like a word, its ghosts pinned
        // at the line box its first word sits in.
        ...hostsIn(flow)
          .filter((host) => host.style.visibility === 'hidden')
          .map((host) => {
            const line = host.shadowRoot?.querySelector('.section .word')?.getBoundingClientRect()
            const rect = host.getClientRects()[0] ?? host.getBoundingClientRect()
            return { top: (line ?? rect).top - box.top, left: rect.left - box.left }
          }),
      ],
      offGridWords: words
        .filter((word) => offGrid(word.getBoundingClientRect().top - box.top, grid))
        .slice(0, 6)
        .map((word) => ({
          top: Math.round(word.getBoundingClientRect().top - box.top),
          text: word.textContent ?? '',
        })),
      ghosts: ghostsIn(flow).map((ghost) => {
        const rect = ghost.getBoundingClientRect()
        const [from, to] = opacityRange(ghost)
        const [slideFrom, slideTo] = slideRange(ghost)
        return {
          top: rect.top - box.top,
          left: rect.left - box.left,
          pinTop: parseFloat(ghost.style.top) || 0,
          pinLeft: parseFloat(ghost.style.left) || 0,
          from,
          to,
          portal: !!ghost.closest('[data-wrap-portal]'),
          opacity: parseFloat(getComputedStyle(ghost).opacity),
          slideFrom,
          slideTo,
          // A relay paints only inside the clip and its portal; a box folded short of it hides the word outright.
          unseen: [clip, ghost.closest<HTMLElement>('[data-wrap-portal]')].some((owner) => {
            if (!owner) return false
            const edge = owner.getBoundingClientRect()
            return rect.bottom - 1 <= edge.top || rect.top + 1 >= edge.bottom
          }),
        }
      }),
      anims: animsOf(flow).length,
      lines: grid.lines,
      fadeIntoContent,
      fadePx,
      fadedStarts,
    }
  }

  const hostOf = (flow: HTMLElement) => flow.querySelector<Host>('scritto-text')

  const drive = (flow: HTMLElement, value: string) => {
    const host = hostOf(flow)
    if (!host) return false
    host.setOptions({ respectMotionPreference: false })
    host.update(value, true)
    return true
  }

  const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))

  const lineTops = (flow: HTMLElement) => {
    const origin = flow.getBoundingClientRect().top
    return wordsIn(flow).map((word) => Math.round(word.getBoundingClientRect().top - origin))
  }

  // `scritto-text` renders instantly off screen, so this has to test what it
  // tests — the box against every clipping ancestor, not just the viewport.
  const clipOfEl = (el: HTMLElement) => {
    let top = 0
    let left = 0
    let bottom = window.innerHeight
    let right = window.innerWidth
    for (let node = el.parentElement; node; node = node.parentElement) {
      const style = getComputedStyle(node)
      if (style.overflow === 'visible' && style.overflowX === 'visible' && style.overflowY === 'visible') continue
      const rect = node.getBoundingClientRect()
      top = Math.max(top, rect.top)
      left = Math.max(left, rect.left)
      bottom = Math.min(bottom, rect.bottom)
      right = Math.min(right, rect.right)
    }
    return { top, left, bottom, right }
  }

  const onscreen = (el: HTMLElement) => {
    const clip = clipOfEl(el)
    if (clip.bottom <= clip.top || clip.right <= clip.left) return false
    const rect = el.getBoundingClientRect()
    return rect.bottom > clip.top && rect.top < clip.bottom && rect.right > clip.left && rect.left < clip.right
  }

  // Whatever actually scrolls the flow, which may be a stage rather than the page.
  const scrollerOf = (el: HTMLElement) => {
    for (let node = el.parentElement; node; node = node.parentElement) {
      if (/auto|scroll|hidden/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 1) {
        return node
      }
    }
    return null
  }

  const macrotask = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

  const hostsIn = (flow: HTMLElement) => [...flow.querySelectorAll<HTMLElement>('scritto-text')]

  // Neither `getAnimations({ subtree: true })` nor a light-DOM query reaches
  // into a shadow root, so a still-growing host would count as idle.
  const rollAnims = (flow: HTMLElement) =>
    hostsIn(flow).reduce((total, host) => total + (host.shadowRoot?.getAnimations().length ?? 0), 0)

  // Host width belongs here: it keeps growing after the roll ends, when the
  // value collapses from spans to a text node, while the line count has not
  // moved — so watching the words alone reads as settled mid-growth.
  const geometryOf = (flow: HTMLElement) =>
    `${lineTops(flow).join(',')}|${hostsIn(flow)
      .map((host) => Math.round(host.getBoundingClientRect().width))
      .join(',')}`

  // Rest is the geometry holding still, not an empty animation list: the flow
  // is briefly idle between a value landing and its animations existing.
  // Teardown runs off a timer, so each turn yields a macrotask.
  const rest = async (flow: HTMLElement, limit = 300) => {
    let geometry = ''
    let quiet = 0
    for (let i = 0; i < limit; i++) {
      await frame()
      await macrotask()
      const busy =
        flow.getAnimations({ subtree: true }).length ||
        rollAnims(flow) ||
        ghostsIn(flow).length ||
        wordsIn(flow).some((word) => word.style.visibility === 'hidden' || word.style.transform)
      const next = geometryOf(flow)
      quiet = !busy && next === geometry ? quiet + 1 : 0
      geometry = next
      if (quiet >= 5) return true
    }
    return false
  }

  Object.assign(window, {
    __FLOW__: {
      count: () => flowsIn().length,
      // Read at rest: while relays are in flight their portals carry the feather and the band stands down.
      masks: async () => {
        for (const flow of flowsIn()) {
          const until = performance.now() + 3000
          while (clipOf(flow)?.style.maskImage === 'none' && performance.now() < until) await frame()
        }
        return flowsIn().map((flow, i) => {
          const clip = clipOf(flow)
          const mask = clip ? getComputedStyle(clip).maskImage || getComputedStyle(clip).webkitMaskImage : ''
          const fadePx = fadePxOf(mask)
          const flowBox = flow.getBoundingClientRect()
          const clipBox = clip?.getBoundingClientRect()
          return {
            id: flow.id || `flow[${i}]`,
            clip: !!clip,
            mask,
            overflow: clip ? getComputedStyle(clip).overflow : '',
            fadePx,
            fadeIntoContent: clipBox ? Math.max(0, clipBox.left + fadePx - flowBox.left) : 0,
            overhangLeft: clipBox ? flowBox.left - clipBox.left : 0,
            overhangRight: clipBox ? clipBox.right - flowBox.right : 0,
          }
        })
      },
      settled: (selector: string) => {
        const flow = document.querySelector<HTMLElement>(selector)
        if (!flow) return null
        const grid = gridOf(flow)
        if (!grid) return null
        const words = wordsIn(flow)
        const clip = clipOf(flow)
        const clipBox = clip?.getBoundingClientRect()
        return {
          ghosts: ghostsIn(flow).length,
          clipChildren: clip?.childElementCount ?? 0,
          // At rest the clip spans the flow, ready for the next relay.
          clipFolded: !!clipBox && clipBox.height < flow.getBoundingClientRect().height - 1,
          hidden: [...words, ...hostsIn(flow)].filter(
            (el) => el.style.visibility === 'hidden' || getComputedStyle(el).visibility === 'hidden',
          ).length,
          transformed: words.filter((word) => word.style.transform).length,
          anims: animsOf(flow).length,
          grid,
          offGridWords: shoot(flow, grid).offGridWords,
        }
      },
      // Samples every frame, so assertions see the transition and not its ends.
      record: async (selector: string, from: string, to: string, frames: number, recentre: boolean) => {
        const flow = document.querySelector<HTMLElement>(selector)
        if (!flow) return { error: `no flow at ${selector}` }
        const host = hostOf(flow)
        if (!host) return { error: `no scritto-text inside ${selector}` }
        // Every change, not only once out of view: growing the paragraph makes
        // the browser re-anchor the scroll, and that drift accumulates until
        // the host renders off screen. Scroll-specific cases opt out.
        if (recentre) {
          flow.scrollIntoView({ block: 'center' })
          await frame()
        }
        // Unanimated, so the measured change is the one the case is about.
        host.setOptions({ respectMotionPreference: false })
        host.update(from, false)
        const seedRested = await rest(flow)
        const grid = gridOf(flow)
        if (!grid) return { error: `no clip or no words in ${selector}` }
        const rectAt = flow.getBoundingClientRect()
        const tops = lineTops(flow)
        const before = {
          text: host.textContent ?? '',
          lines: grid.lines,
          scrollY: Math.round(window.scrollY),
          top: Math.round(rectAt.top),
          bottom: Math.round(rectAt.bottom),
          viewportH: window.innerHeight,
          hostOnscreen: onscreen(host),
        }
        if (!drive(flow, to)) return { error: `no scritto-text inside ${selector}` }
        // Past the end rather than the first quiet frame, which can land before
        // the animations exist.
        const shots: Shot[] = []
        let sawActivity = false
        for (let i = 0; i < frames; i++) {
          await frame()
          const shot = shoot(flow, grid)
          shots.push(shot)
          if (shot.ghosts.length || shot.hidden.length || shot.anims) sawActivity = true
          if (sawActivity && !animsOf(flow).length && !ghostsIn(flow).length) break
        }
        // Measured at rest, not inferred from ghosts, so a stale scenario and a
        // broken handoff report differently.
        const rested = await rest(flow)
        const settledTops = lineTops(flow)
        const movedLines = tops.filter((top, i) => settledTops[i] !== undefined && Math.abs(settledTops[i] - top) > 2).length
        const after = { text: host.textContent ?? '', lines: gridOf(flow)?.lines ?? 0 }
        return {
          grid,
          shots,
          before,
          after,
          movedLines,
          peakAnims: Math.max(0, ...shots.map((shot) => shot.anims)),
          seedTops: [...new Set(tops)].sort((a, b) => a - b),
          settledTops: [...new Set(settledTops)].sort((a, b) => a - b),
          hostW: Math.round(host.getBoundingClientRect().width),
          seedRested,
          rested,
        }
      },
      // Scrolling on purpose: only on-screen words are measured, so each
      // generation's slice differs, which is what strands a word hidden outside
      // the next one if teardown is keyed to the slice.
      hammer: async (selector: string, values: string[], gap: number, scroll = 0) => {
        const flow = document.querySelector<HTMLElement>(selector)
        if (!flow) return { error: `no flow at ${selector}` }
        const rect = flow.getBoundingClientRect()
        if (rect.bottom <= 0 || rect.top >= window.innerHeight) {
          flow.scrollIntoView({ block: 'center' })
          await frame()
        }
        const scroller = scrollerOf(flow)
        for (const value of values) {
          drive(flow, value)
          if (scroll) {
            if (scroller) scroller.scrollTop += scroll
            else window.scrollBy(0, scroll)
          }
          const until = performance.now() + gap
          while (performance.now() < until) await frame()
        }
        return { ok: true }
      },
    },
  })
}

declare global {
  interface Window {
    __FLOW__: FlowApi
    __narrow: { count: number; set(at: number, animate: boolean): void }
  }
}

/** What a `<scritto-text>` exposes to the harness, in the page's own context. */
type Host = HTMLElement & {
  value: string
  update(value: string, animate?: boolean): void
  setOptions(options: { respectMotionPreference: boolean }): void
}

type FlowApi = {
  count(): number
  masks(): Promise<{
    id: string
    clip: boolean
    mask: string
    overflow: string
    fadePx: number
    fadeIntoContent: number
    overhangLeft: number
    overhangRight: number
  }[]>
  settled(selector: string): {
    ghosts: number
    clipChildren: number
    clipFolded: boolean
    hidden: number
    transformed: number
    anims: number
    grid: { base: number; lineH: number; lines: number }
    offGridWords: { top: number; text: string }[]
  } | null
  record(
    selector: string,
    from: string,
    to: string,
    frames: number,
    recentre: boolean,
  ): Promise<{
    error?: string
    grid?: { base: number; lineH: number; lines: number }
    shots?: {
      words: number
      hidden: { top: number; left: number }[]
      offGridWords: { top: number; text: string }[]
      ghosts: { top: number; left: number; pinTop: number; pinLeft: number; from: number; to: number }[]
      anims: number
      lines: number
      fadeIntoContent: number
      fadePx: number
      fadedStarts: { text: string; left: number }[]
    }[]
    before?: {
      text: string
      lines: number
      scrollY: number
      top: number
      bottom: number
      viewportH: number
      hostOnscreen: boolean
    }
    after?: { text: string; lines: number }
    movedLines?: number
    peakAnims?: number
    seedTops?: number[]
    settledTops?: number[]
    hostW?: number
    seedRested?: boolean
    rested?: boolean
  }>
  hammer(selector: string, values: string[], gap: number, scroll?: number): Promise<{ error?: string; ok?: boolean }>
}

const api = (page: Page) => {
  // Vite reloads on every core edit, destroying the context an evaluate runs
  // in. Wait for it to land and retry; the init script re-runs with it.
  const run = async <A, T>(body: (arg: A) => Promise<T> | T, arg: A): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await page.evaluate(body, arg)
      } catch (error) {
        if (attempt >= 2 || !/Execution context was destroyed|frame was detached/.test(String(error))) throw error
        await page.waitForLoadState('load')
        await page.waitForTimeout(900)
      }
    }
  }

  return {
    count: () => run(() => window.__FLOW__.count(), undefined),
    masks: () => run(() => window.__FLOW__.masks(), undefined),
    settled: (selector: string) => run((sel: string) => window.__FLOW__.settled(sel), selector),
    record: (selector: string, from: string, to: string, frames = 90, recentre = true) =>
      run((args) => window.__FLOW__.record(args.selector, args.from, args.to, args.frames, args.recentre), {
        selector,
        from,
        to,
        frames,
        recentre,
      }),
    hammer: (selector: string, values: string[], gap = 70, scroll = 0) =>
      run((args) => window.__FLOW__.hammer(args.selector, args.values, args.gap, args.scroll), {
        selector,
        values,
        gap,
        scroll,
      }),
  }
}

const round = (n: number) => Math.round(n * 10) / 10

const checkMasks = (
  masks: {
    id: string
    clip: boolean
    mask: string
    overflow: string
    fadePx: number
    fadeIntoContent: number
    overhangLeft: number
    overhangRight: number
  }[],
  out: Report,
) => {
  for (const entry of masks) {
    if (!entry.clip) {
      out.violations.push({ flow: entry.id, rule: 'clip-overlay', detail: 'no [data-wrap-clip] child on the flow' })
      continue
    }
    const horizontal = /linear-gradient\(\s*(90deg|to right)/.test(entry.mask)
    const fades = /transparent|rgba\(0, 0, 0, 0\)/.test(entry.mask)
    if (!horizontal || !fades) {
      out.violations.push({
        flow: entry.id,
        rule: 'clip-mask',
        detail: `clip mask-image must be a horizontal gradient fading at both edges, got ${entry.mask || '<none>'}`,
      })
    }
    if (!/hidden|clip/.test(entry.overflow)) {
      out.violations.push({
        flow: entry.id,
        rule: 'clip-overflow',
        detail: `clip must hide overflow so ghosts stop at the paragraph edge, got overflow:${entry.overflow}`,
      })
    }
    // The fade must sit in the gutters. A clip that matches the flow box
    // (old inset:0) puts the ramp on the first glyph of every wrapped line.
    if (entry.overhangLeft < 8 || entry.overhangRight < 8 || entry.fadeIntoContent > 2) {
      out.violations.push({
        flow: entry.id,
        rule: 'clip-gutter',
        detail: `mask fade starts ${round(entry.fadeIntoContent)}px inside the flow content box (clip overhang ${round(entry.overhangLeft)}/${round(entry.overhangRight)}px, fade ${round(entry.fadePx)}px) — the ramp must live in the gutters, not on the text`,
      })
    }
  }
}

const checkTransition = async (
  page: Page,
  label: string,
  selector: string,
  from: string,
  to: string,
  out: Report,
  expectWrap = false,
  recentre = true,
  frames = 90,
) => {
  const result = await api(page).record(selector, from, to, frames, recentre)
  if (result.error || !result.shots || !result.grid) {
    out.violations.push({ flow: label, rule: 'drive', detail: result.error ?? 'no samples' })
    return
  }
  // A verdict measured on a page that never stopped moving is not worth reading,
  // so say that instead of letting it turn into a claim about the handoff.
  if (result.seedRested === false || result.rested === false) {
    out.violations.push({
      flow: label,
      rule: 'not-at-rest',
      detail: `the paragraph never stopped moving (before the change: ${result.seedRested}, after: ${result.rested}) — every other assertion for this case would be measured mid-flight`,
    })
    return
  }
  const { grid, shots } = result
  let sawGhosts = false
  let peakHidden = 0
  let sampleIndex = 0

  for (const shot of shots) {
    sampleIndex++
    if (shot.ghosts.length) sawGhosts = true
    peakHidden = Math.max(peakHidden, shot.hidden.length)

    // A re-wrap moves about one word per line. Everything at once means the two
    // measurements disagreed about the origin, so name that first.
    const ceiling = Math.max(4, shot.lines * 3)
    if (shot.hidden.length > ceiling) {
      out.violations.push({
        flow: label,
        rule: 'mass-ghost',
        detail: `frame ${sampleIndex}: ${shot.hidden.length} of ${shot.words} words ghosted across ${shot.lines} lines (ceiling ${ceiling}) — a re-wrap should move about one word per line`,
      })
      break
    }

    if (shot.offGridWords.length) {
      const worst = shot.offGridWords[0]
      out.violations.push({
        flow: label,
        rule: 'line-grid-words',
        detail: `frame ${sampleIndex}: ${shot.offGridWords.length} word(s) off the line grid (base ${round(grid.base)}, lineH ${round(grid.lineH)}); e.g. "${worst.text}" at top ${worst.top} — words must never travel vertically`,
      })
      break
    }

    const stray = shot.ghosts.filter((ghost) => {
      const steps = (ghost.top - grid.base) / (grid.lineH || 1)
      return grid.lineH ? Math.abs(steps - Math.round(steps)) * grid.lineH > GRID_TOL : false
    })
    if (stray.length) {
      out.violations.push({
        flow: label,
        rule: 'line-grid-ghosts',
        detail: `frame ${sampleIndex}: ${stray.length} ghost(s) off the line grid (base ${round(grid.base)}, lineH ${round(grid.lineH)}); e.g. top ${round(stray[0].top)} — ghosts must stay on the line they left or joined`,
      })
      break
    }

    // In a portal the mask hides a relay as it crosses its line's edge, so it keeps its ink and travels instead of fading.
    const relays = shot.ghosts.filter((ghost) => ghost.portal)
    const faint = relays.find((ghost) => ghost.opacity < 0.9)
    const still = relays.find((ghost) => Math.abs(ghost.slideFrom - ghost.slideTo) < 0.5)
    const unseen = shot.ghosts.filter((ghost) => ghost.unseen)
    if (unseen.length) {
      out.violations.push({
        flow: label,
        rule: 'ghost-unseen',
        detail: `frame ${sampleIndex}: ${unseen.length} ghost(s) lie outside the clip or portal that paints them (e.g. top ${round(unseen[0].top)}); the word they carry is blank on screen`,
      })
      break
    }
    if (faint || still) {
      out.violations.push({
        flow: label,
        rule: 'portal-relay',
        detail: faint
          ? `frame ${sampleIndex}: a ghost in a portal shows at opacity ${round(faint.opacity)}; the portal hides it, it must not fade`
          : `frame ${sampleIndex}: a ghost in a portal never slides (${round(still!.slideFrom)}px → ${round(still!.slideTo)}px); it must cross its line's edge`,
      })
      break
    }
    const rising = shot.ghosts.filter((ghost) =>
      ghost.portal ? Math.abs(ghost.slideTo) < 0.5 && Math.abs(ghost.slideFrom) >= 0.5 : ghost.to > ghost.from,
    )
    const falling = shot.ghosts.filter((ghost) =>
      ghost.portal ? Math.abs(ghost.slideFrom) < 0.5 && Math.abs(ghost.slideTo) >= 0.5 : ghost.to < ghost.from,
    )

    // A relay already leaving through its portal finishes its exit across a retarget, and one caught mid-crossing
    // slides on as a single copy, so with portals only the entering side pairs one to one with hidden words.
    const paired = relays.length
      ? rising.length === shot.hidden.length && rising.length + falling.length === shot.ghosts.length
      : shot.ghosts.length === shot.hidden.length * 2
    if (!paired) {
      out.violations.push({
        flow: label,
        rule: 'ghost-pairs',
        detail: `frame ${sampleIndex}: ${shot.hidden.length} hidden word(s) but ${shot.ghosts.length} ghost(s), ${rising.length} entering and ${falling.length} leaving; each word that changes line needs exactly one entering ghost and every other ghost must be leaving`,
      })
      break
    }

    if (!relays.length && (rising.length !== shot.hidden.length || falling.length !== shot.hidden.length)) {
      out.violations.push({
        flow: label,
        rule: 'ghost-fade',
        detail: `frame ${sampleIndex}: ${rising.length} ghost(s) fading in and ${falling.length} fading out for ${shot.hidden.length} hidden word(s); the pair must animate opacity in opposite directions`,
      })
      break
    }

    const unpaired = shot.hidden.filter(
      (word) =>
        rising.filter(
          (ghost) => Math.abs(ghost.pinTop - word.top) < PIN_TOL && Math.abs(ghost.pinLeft - word.left) < PIN_TOL,
        ).length !== 1,
    )
    if (unpaired.length) {
      out.violations.push({
        flow: label,
        rule: 'ghost-anchor',
        detail: `frame ${sampleIndex}: ${unpaired.length} hidden word(s) have no single entering ghost pinned at their new box; first at top ${round(unpaired[0].top)} left ${round(unpaired[0].left)}, ghost pins ${rising.map((g) => `${round(g.pinLeft)},${round(g.pinTop)}`).join(' ')}`,
      })
      break
    }

    if (shot.fadeIntoContent > 2) {
      out.violations.push({
        flow: label,
        rule: 'clip-gutter',
        detail: `frame ${sampleIndex}: mask fade starts ${round(shot.fadeIntoContent)}px inside the flow content box — a content-box-wide mask fades the first glyph of every wrapped line`,
      })
      break
    }

    if (shot.fadedStarts.length) {
      const worst = shot.fadedStarts[0]
      out.violations.push({
        flow: label,
        rule: 'line-start-fade',
        detail: `frame ${sampleIndex}: standing line-start glyph "${worst.text}" is under the clip fade at x ${round(worst.left)} — line starts must stay fully opaque`,
      })
      break
    }

    const fadedPins = shot.ghosts.filter((ghost) => ghost.pinLeft < shot.fadePx - 2)
    if (fadedPins.length) {
      out.violations.push({
        flow: label,
        rule: 'line-start-fade',
        detail: `frame ${sampleIndex}: ${fadedPins.length} ghost(s) pinned inside the fade (pinLeft ${round(fadedPins[0].pinLeft)} < fade ${round(shot.fadePx)}) — wrap ghosts must rest in the opaque middle, not on the ramp`,
      })
      break
    }
  }

    const ghostShots = shots.filter((shot) => shot.ghosts.length)
    // A wrap lasting a frame or two is the clip being dropped on first finish.
    if (expectWrap && (sawGhosts || (result.movedLines ?? 0) > 0) && ghostShots.length < 6) {
      out.violations.push({
        flow: label,
        rule: 'instant-settle',
        detail: `wrap fade lasted ${ghostShots.length} frame(s) across ${shots.length} sample(s) going ${from} → ${to} — ghosts must stay for the transition, not get dropped the moment anything finishes`,
      })
      return
    }

    if (sawGhosts || peakHidden) return

  // Two reasons, opposite fixes: the re-wrap never moved a word (stale values),
  // or it did and the handoff was missing (a regression, or rendered off screen).
  const { before, after, movedLines = 0, peakAnims = 0 } = result
  const where = before
    ? `flow top ${before.top} bottom ${before.bottom} in a ${before.viewportH}px viewport at scrollY ${before.scrollY}, host onscreen ${before.hostOnscreen}`
    : 'no context captured'
  const rendered = `text ${JSON.stringify(before?.text ?? '')}→${JSON.stringify(after?.text ?? '')}, lines ${before?.lines ?? 0}→${after?.lines ?? 0}`

  if (movedLines > 0) {
    out.violations.push({
      flow: label,
      rule: 'missed-handoff',
      detail: `${movedLines} word(s) did change line going ${from} → ${to}, but no ghost and no hidden word was ever sampled across ${shots.length} frames (${rendered}, peak ${peakAnims} animation(s), ${where}) — the re-wrap happened with no handoff`,
    })
    return
  }

  const detail = `no word changed line going ${from} → ${to}, so the ghost handoff never ran — this case exists to exercise it (${rendered}, line tops ${JSON.stringify(result.seedTops)}→${JSON.stringify(result.settledTops)}, host ${result.hostW}px wide, ${where})`
  if (expectWrap) out.violations.push({ flow: label, rule: 'no-wrap', detail })
  else out.notes.push(`${label}: ${detail}`)
}

const checkSettled = async (page: Page, label: string, selector: string, out: Report) => {
  const deadline = Date.now() + SETTLE_MS
  let last = await api(page).settled(selector)
  while (Date.now() < deadline) {
    if (
      last &&
      !last.ghosts &&
      !last.clipChildren &&
      !last.clipFolded &&
      !last.hidden &&
      !last.transformed &&
      !last.anims &&
      !last.offGridWords.length
    ) {
      return
    }
    await page.waitForTimeout(120)
    last = await api(page).settled(selector)
  }
  if (!last) {
    out.violations.push({ flow: label, rule: 'settle', detail: `flow ${selector} vanished` })
    return
  }
  out.violations.push({
    flow: label,
    rule: 'settle',
    detail: `still not clean ${SETTLE_MS}ms after the last change: ${last.ghosts} leftover ghost(s), ${last.clipChildren} clip child(ren),${last.clipFolded ? ' a clip folded short of the flow,' : ''} ${last.hidden} word(s) stuck at visibility:hidden, ${last.transformed} stray inline transform(s), ${last.anims} running animation(s), ${last.offGridWords.length} word(s) off the line grid`,
  })
}

const reachable = await fetch(BASE, { signal: AbortSignal.timeout(4000) }).then(
  (res) => res.ok,
  () => false,
)
if (!reachable) {
  console.error(`no dev server at ${BASE} — start it with \`bun run play\` (or set FLOW_URL) and run this again`)
  process.exit(1)
}

const browser = await chromium.launch({ channel: 'chrome', headless: process.env.FLOW_HEADED !== '1' })
const context = await browser.newContext({ viewport: { width: 900, height: 780 }, deviceScaleFactor: 2 })
await context.addInitScript(install)
const page = await context.newPage()
page.on('pageerror', (error) => console.error(`[page error] ${error.message}`))

const report: Report = { violations: [], notes: [] }
const failed: string[] = []

// A core edit reloads the page mid-goto; that is the dev server, not a failure.
const visit = async (path: string) => {
  for (let attempt = 0; ; attempt++) {
    try {
      await page.goto(`${BASE}${path}`, { waitUntil: 'load' })
      break
    } catch (error) {
      if (attempt >= 3 || !/interrupted by another navigation/.test(String(error))) throw error
      await page.waitForTimeout(500)
    }
  }
  // Wrap points depend on the webfont, so which values re-wrap would be timing.
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  await page.waitForTimeout(900)
}

const scenario = async (name: string, run: () => Promise<void>) => {
  const before = report.violations.length
  process.stdout.write(`· ${name}\n`)
  try {
    await run()
  } catch (error) {
    report.violations.push({ flow: name, rule: 'threw', detail: String(error) })
  }
  const added = report.violations.slice(before)
  if (added.length) failed.push(name)
  for (const item of added) console.log(`  FAIL [${item.rule}] ${item.flow}: ${item.detail}`)
  if (!added.length) console.log('  ok')
}

// 1. Every flow on the marketing pages carries the overlay and its edge mask.
for (const path of ['/', '/playground', '/look.html']) {
  await scenario(`${path} clip + mask`, async () => {
    await visit(path)
    const count = await api(page).count()
    if (!count) {
      report.violations.push({ flow: path, rule: 'no-flows', detail: 'page has no <scritto-flow>' })
      return
    }
    checkMasks(await api(page).masks(), report)
  })
}

// 2. The wrapped playground card, both directions, then hammered. Only
//    `#flow-wrap`: `#flow-sentence` is one line and cannot send a word round a
//    corner, so it appears in the hammer scenario instead.
await scenario('playground wrapped card grows and shrinks', async () => {
  await visit('/playground')
  for (const [from, to] of GROW_SHRINK) {
    await checkTransition(page, `#flow-wrap ${from}→${to}`, '#flow-wrap', from, to, report, true)
    await checkSettled(page, `#flow-wrap ${from}→${to}`, '#flow-wrap', report)
  }
})

// A wrap one way and then back, landing each time, then the same pair hammered: every word shows at rest.
await scenario('a word that wraps and unwraps shows at rest', async () => {
  await visit('/playground')
  for (const [from, to] of GROW_SHRINK.filter((_, i) => i % 2 === 0)) {
    await checkTransition(page, `#flow-wrap ${from}→${to}`, '#flow-wrap', from, to, report, true)
    await checkSettled(page, `#flow-wrap ${from}→${to}`, '#flow-wrap', report)
    await checkTransition(page, `#flow-wrap ${to}→${from}`, '#flow-wrap', to, from, report, true)
    await checkSettled(page, `#flow-wrap ${to}→${from} back`, '#flow-wrap', report)
    const result = await api(page).hammer('#flow-wrap', Array.from({ length: 12 }, (_, i) => (i % 2 ? from : to)), 60)
    if (result.error) report.violations.push({ flow: '#flow-wrap', rule: 'hammer', detail: result.error })
    await checkSettled(page, `#flow-wrap ${from}⇄${to} ×12`, '#flow-wrap', report)
  }
})

await scenario('playground wrapped card keeps its height', async () => {
  await visit('/playground')
  const measure = async (value: string) => {
    await page.evaluate((next) => {
      const host = document.querySelector<Host>('#flow-b')
      if (!host) return
      host.setOptions({ respectMotionPreference: false })
      host.update(next, false)
    }, value)
    await page.waitForTimeout(200)
    return page.evaluate(() => {
      const flow = document.querySelector<HTMLElement>('#flow-wrap')
      const figure = flow?.closest<HTMLElement>('.figure') ?? null
      const footer = document.querySelector('footer')
      return {
        figureH: figure ? Math.round(figure.getBoundingClientRect().height * 10) / 10 : 0,
        footerY: footer ? Math.round(footer.getBoundingClientRect().top * 10) / 10 : 0,
      }
    })
  }
  const tall = await measure('1,234,567')
  const short = await measure('12')
  const tallAgain = await measure('1,234,567')
  if (!tall.figureH || !short.figureH) {
    report.violations.push({ flow: '#flow-wrap', rule: 'card-height', detail: 'could not measure the wrap card' })
    return
  }
  if (Math.abs(tall.figureH - short.figureH) > 1 || Math.abs(tall.figureH - tallAgain.figureH) > 1) {
    report.violations.push({
      flow: '#flow-wrap',
      rule: 'card-height',
      detail: `card height changed across wrap states: 1,234,567=${tall.figureH} 12=${short.figureH} 1,234,567=${tallAgain.figureH}`,
    })
  }
  if (Math.abs(tall.footerY - short.footerY) > 1) {
    report.violations.push({
      flow: '#flow-wrap',
      rule: 'card-height',
      detail: `footer jumped ${short.footerY - tall.footerY}px when the wrap went 4 lines → 3 (Y ${tall.footerY} → ${short.footerY})`,
    })
  }
})

// A text value wraps by word, so a narrow card is where the paragraph under it
// is most easily disturbed: the block must hold still for the whole roll and
// land at whatever height the new value needs, never bulge on the way there.
await scenario('wrapping value never bulges the paragraph', async () => {
  await page.setViewportSize({ width: 390, height: 1000 })
  await visit('/playground')
  const VALUES = [
    'I love you',
    'you are the daylight',
    'the light you seek is within you',
    'you are not separate from every other thing',
    'the light you seek is within you',
    'I love you',
  ]
  const runs = await page.evaluate(async (values) => {
    const host = document.querySelector('#flow-b') as (HTMLElement & { update(v: string, a?: boolean): void }) | null
    const flow = document.querySelector<HTMLElement>('#flow-wrap')
    if (!host || !flow) return null
    const raf = () => new Promise((r) => requestAnimationFrame(r))
    const height = () => Math.round(flow.getBoundingClientRect().height * 10) / 10
    // Offscreen, the core updates without animating and there is nothing to see.
    flow.scrollIntoView({ block: 'center' })
    host.update(values[0], false)
    await new Promise((r) => setTimeout(r, 250))
    const out: { to: string; from: number; to_: number; low: number; high: number; overlaps: number }[] = []
    for (let i = 1; i < values.length; i++) {
      const from = height()
      host.update(values[i])
      let low = Infinity
      let high = 0
      let overlaps = 0
      for (let frame = 0; frame < 50; frame++) {
        await raf()
        low = Math.min(low, height())
        high = Math.max(high, height())
        // Ghost pairs cross-fade in place; two opaque boxes on top of each other
        // are two copies of the paragraph, which is what a disturbed re-flow
        // looks like.
        const boxes = [...flow.querySelectorAll<HTMLElement>('[data-word], [data-wrap-ghost]')]
          .filter((el) => el.style.visibility !== 'hidden' && parseFloat(getComputedStyle(el).opacity) > 0.35)
          // A word rolling in place fades by its glyphs, over the one it replaces; the narrow scenarios read that ink.
          .filter((el) => !el.shadowRoot?.getAnimations().length)
          .map((el) => el.getBoundingClientRect())
        let hits = 0
        for (let a = 0; a < boxes.length; a++) {
          for (let c = a + 1; c < boxes.length; c++) {
            const ox = Math.min(boxes[a].right, boxes[c].right) - Math.max(boxes[a].left, boxes[c].left)
            const oy = Math.min(boxes[a].bottom, boxes[c].bottom) - Math.max(boxes[a].top, boxes[c].top)
            if (ox > Math.min(boxes[a].width, boxes[c].width) * 0.5 && oy > Math.min(boxes[a].height, boxes[c].height) * 0.5) hits++
          }
        }
        overlaps = Math.max(overlaps, hits)
      }
      await new Promise((r) => setTimeout(r, 600))
      out.push({ to: values[i], from, to_: height(), low, high, overlaps })
    }
    return out
  }, VALUES)
  await page.setViewportSize({ width: 900, height: 780 })
  if (!runs) {
    report.violations.push({ flow: '#flow-wrap', rule: 'wrap-bulge', detail: 'could not drive the wrap card' })
    return
  }
  for (const run of runs) {
    const floor = Math.min(run.from, run.to_) - 1
    const ceiling = Math.max(run.from, run.to_) + 1
    if (run.low < floor || run.high > ceiling) {
      report.violations.push({
        flow: '#flow-wrap',
        rule: 'wrap-bulge',
        detail: `→ ${JSON.stringify(run.to)} left ${run.from}px…${run.to_}px mid-roll (${run.low}px…${run.high}px)`,
      })
    }
    // Zero is what it costs now that a ghost travels with its line: a handoff
    // leaves a gap for itself rather than landing on a standing word. Four is
    // slack for a sample caught mid-frame; the re-flow this guards against drew 15.
    if (run.overlaps > 4) {
      report.violations.push({
        flow: '#flow-wrap',
        rule: 'wrap-overlap',
        detail: `→ ${JSON.stringify(run.to)} drew ${run.overlaps} words on top of each other`,
      })
    }
  }
})

// A value that wrapped leaves ink on two lines, and the old ink has to dissolve
// from both of them: pulled onto one line, or masked away by a ramp measured on
// the box it shrank to, the value reads as swapping rather than rolling.
await scenario("a wrapped value's old ink leaves from where it stood", async () => {
  await page.setViewportSize({ width: 390, height: 1000 })
  await visit('/playground')
  const run = await page.evaluate(async () => {
    type Host = HTMLElement & { update(value: string): void; setOptions(options: object): void }
    const host = document.querySelector<Host>('#flow-b')
    const flow = document.querySelector<HTMLElement>('#flow-wrap')
    if (!host || !flow) return null
    flow.scrollIntoView({ block: 'center' })
    host.setOptions({ respectMotionPreference: false })
    const frame = () => new Promise((done) => requestAnimationFrame(done))
    host.update('you are not separate from every other thing')
    await new Promise((done) => setTimeout(done, 2000))
    // Where the old ink stands, one entry per line it wrapped onto.
    const lines = new Map<number, number>()
    for (const glyph of host.shadowRoot?.querySelectorAll<HTMLElement>('.section span') ?? []) {
      if (glyph.children.length) continue
      const rect = glyph.getBoundingClientRect()
      if (!rect.width) continue
      const key = Math.round(rect.top)
      lines.set(key, Math.min(lines.get(key) ?? Infinity, rect.left))
    }
    host.update('I love you')
    await frame()
    await frame()
    const groups = [...(host.shadowRoot?.querySelectorAll<HTMLElement>('.exits > [inert]') ?? [])].map((group) => {
      const glyph = group.firstElementChild as HTMLElement | null
      const last = group.lastElementChild as HTMLElement | null
      // The ink's own box: the group's grows by the room its band sweeps across.
      const rect = (glyph ?? group).getBoundingClientRect()
      const ink = last ? last.getBoundingClientRect().right - rect.left : rect.width
      const wipe = group
        .getAnimations()
        .map((animation) => {
          const frames = (animation.effect as KeyframeEffect | null)?.getKeyframes() ?? []
          const end = frames[frames.length - 1] as Record<string, string> | undefined
          return parseFloat(end?.['--scritto-exit-wipe'] ?? '') || 0
        })
        .reduce((most, px) => Math.max(most, px), 0)
      return {
        top: Math.round(rect.top),
        left: Math.round(rect.left),
        ink: Math.round(ink),
        wiped: group.hasAttribute('data-wipe'),
        wipe: Math.round(wipe),
        opacity: glyph ? Number(getComputedStyle(glyph).opacity) : 0,
      }
    })
    const layer = host.shadowRoot?.querySelector<HTMLElement>('.exits')
    const mask = layer ? getComputedStyle(layer).maskImage : 'none'
    return { stood: [...lines].map(([top, left]) => ({ top, left: Math.round(left) })), groups, mask }
  })
  await page.setViewportSize({ width: 900, height: 780 })
  if (!run) {
    report.violations.push({ flow: '#flow-b', rule: 'wrapped-exit', detail: 'could not drive the wrap card' })
    return
  }
  const { stood, groups, mask } = run
  if (stood.length < 2) {
    report.violations.push({
      flow: '#flow-b',
      rule: 'wrapped-exit',
      detail: `the long value stood on ${stood.length} line(s) at this width, so the case it guards never ran`,
    })
    return
  }
  // The ramp is measured on the box the value shrank to, so any other line of old
  // ink falls outside it and is masked away rather than dissolved.
  if (stood.length > 1 && mask !== 'none') {
    report.violations.push({
      flow: '#flow-b',
      rule: 'wrapped-exit',
      detail: `ink leaving ${stood.length} lines is under an edge mask (${mask.slice(0, 60)}) — a wrapped value's old ink gets no ramp`,
    })
  }
  for (const line of stood) {
    const at = groups.find((group) => Math.abs(group.top - line.top) <= 2 && Math.abs(group.left - line.left) <= 2)
    if (!at) {
      report.violations.push({
        flow: '#flow-b',
        rule: 'wrapped-exit',
        detail: `no leaving ink at ${line.left},${line.top} where the old value's line stood; groups at ${groups.map((g) => `${g.left},${g.top}`).join(' ') || 'none'}`,
      })
      continue
    }
    if (at.opacity < 0.5) {
      report.violations.push({
        flow: '#flow-b',
        rule: 'wrapped-exit',
        detail: `leaving ink at ${line.left},${line.top} starts at opacity ${at.opacity.toFixed(2)} — it must dissolve, not be masked away`,
      })
    }
    if (!at.wiped) {
      report.violations.push({
        flow: '#flow-b',
        rule: 'wrapped-exit',
        detail: `ink at ${line.left},${line.top} wears no band — a wrapped value's ink lies over text that has re-flowed`,
      })
      continue
    }
    // A line the value has left behind has nowhere to keep any of its ink, so the
    // band has to sweep the whole of it, not stop at the box's edge.
    const trailing = line.top > stood[0].top + 2
    if (trailing && at.wipe < at.ink) {
      report.violations.push({
        flow: '#flow-b',
        rule: 'wrapped-exit',
        detail: `the band over ${line.left},${line.top} sweeps ${at.wipe}px of ${at.ink}px of ink, so it stops partway`,
      })
    }
  }
})

// The band is worn for the ghosts, so lifting it while any of them are still on
// screen pops the ink it was dissolving back to full strength.
await scenario('the band lifts with the last ghost, not before', async () => {
  await page.setViewportSize({ width: 900, height: 780 })
  await visit('/playground')
  const run = await page.evaluate(async () => {
    type Host = HTMLElement & { update(value: string): void; setOptions(options: object): void }
    const host = document.querySelector<Host>('#flow-b')
    const flow = document.querySelector<HTMLElement>('#flow-wrap')
    if (!host || !flow) return null
    flow.scrollIntoView({ block: 'center' })
    host.setOptions({ respectMotionPreference: false })
    host.update('you are not separate from every other thing')
    await new Promise((done) => setTimeout(done, 1600))
    const frames: { t: number; band: boolean; ghosts: number }[] = []
    const start = performance.now()
    host.update('I love you')
    await new Promise<void>((done) => {
      const tick = () => {
        const layer = host.shadowRoot?.querySelector('.exits')
        frames.push({
          t: Math.round(performance.now() - start),
          band: host.hasAttribute('data-shrink-clip'),
          ghosts: layer?.children.length ?? 0,
        })
        if (performance.now() - start < 1100) requestAnimationFrame(tick)
        else done()
      }
      requestAnimationFrame(tick)
    })
    return frames
  })
  if (!run) {
    report.violations.push({ flow: '#flow-b', rule: 'band-life', detail: 'could not drive the wrap card' })
    return
  }
  const armed = run.findIndex((frame) => frame.band)
  if (armed === -1) {
    report.violations.push({
      flow: '#flow-b',
      rule: 'band-life',
      detail: 'the shrink wore no band at all at this width, so the case it guards never ran',
    })
    return
  }
  const bare = run.find((frame, i) => i > armed && !frame.band && frame.ghosts > 0)
  if (bare) {
    report.violations.push({
      flow: '#flow-b',
      rule: 'band-life',
      detail: `the band lifted at ${bare.t}ms with ${bare.ghosts} ghost group(s) still on screen`,
    })
  }
})

await scenario('playground hammered', async () => {
  await visit('/playground')
  const values = ['1', '1,234,567', '12', '999,999', '1,204', '88', '7,654,321', '3', '456,789', '21', '1,000,000', '9']
  for (const selector of ['#flow-wrap', '#flow-sentence']) {
    const result = await api(page).hammer(selector, values, 70)
    if (result.error) {
      report.violations.push({ flow: selector, rule: 'hammer', detail: result.error })
      continue
    }
    await checkSettled(page, `${selector} hammered ×${values.length}`, selector, report)
  }
})

// 3. A long paragraph inside a clipped, scrollable stage: the case where only a
//    slice of the words is measured.
await scenario('look.html clipped paragraph', async () => {
  await visit('/look.html')
  const selector = '#paragraph scritto-flow'
  if (!(await page.locator(selector).count())) {
    report.notes.push('look.html has no #paragraph flow — skipped the clipped-slice case')
    return
  }
  for (const [from, to] of GROW_SHRINK) {
    await checkTransition(page, `look #paragraph ${from}→${to}`, selector, from, to, report, true)
    await checkSettled(page, `look #paragraph ${from}→${to}`, selector, report)
  }
  await page.evaluate(() => {
    const stage = document.querySelector<HTMLElement>('#paragraph > div')
    if (stage) stage.scrollTop = Math.round(stage.scrollHeight / 2)
  })
  await page.waitForTimeout(150)
  // This case is about the stage's scroll offset, so it must not be re-centred.
  await checkTransition(page, 'look #paragraph scrolled 1→1,234,567', selector, '1', '1,234,567', report, true, false)
  await checkSettled(page, 'look #paragraph scrolled', selector, report)
})

// 4. Changes landing on top of each other while the paragraph scrolls, so each
//    generation measures a different slice and a word hidden by one can fall
//    outside the next.
await scenario('hammered while scrolling', async () => {
  await visit('/look.html')
  const values = ['1', '1,234,567', '12', '999,999', '1,204', '88', '7,654,321', '3', '456,789', '21', '1,000,000', '9']
  for (const selector of ['#paragraph scritto-flow', '#lines scritto-flow:last-of-type']) {
    if (!(await page.locator(selector).count())) {
      report.notes.push(`look.html has no ${selector} — skipped its scrolling hammer`)
      continue
    }
    for (const step of [24, -24]) {
      const result = await api(page).hammer(selector, values, 60, step)
      if (result.error) {
        report.violations.push({ flow: selector, rule: 'hammer', detail: result.error })
        continue
      }
      await checkSettled(page, `${selector} hammered ×${values.length} scrolling ${step}px`, selector, report)
    }
  }
})

// 5. Paragraph parked at the bottom of the viewport: growing it lengthens the
//    document and can clamp the scroll under the measurement.
await scenario('paragraph at the bottom of the page', async () => {
  await visit('/look.html')
  const selector = '#lines scritto-flow:last-of-type'
  if (!(await page.locator(selector).count())) {
    report.notes.push('look.html has no #lines flows — skipped the bottom-of-page case')
    return
  }
  const park = () =>
    page.evaluate((sel) => {
      const flow = document.querySelector<HTMLElement>(sel)
      if (!flow) return
      const top = flow.getBoundingClientRect().top + window.scrollY
      window.scrollTo(0, Math.max(0, top - window.innerHeight + flow.offsetHeight + 8))
    }, selector)
  for (const [from, to] of GROW_SHRINK.slice(0, 2)) {
    // Re-park every time: the previous change altered the document height, so the
    // paragraph is no longer where this case needs it.
    await park()
    await page.waitForTimeout(200)
    await checkTransition(page, `bottom flow ${from}→${to}`, selector, from, to, report, true, false)
    await checkSettled(page, `bottom flow ${from}→${to}`, selector, report)
  }
  await page.screenshot({ path: `${OUT}-bottom.png` })
})

// 6. The homepage live sentence: several hosts sharing one flow, updated on timers.
await scenario('homepage live sentence', async () => {
  await visit('/')
  const selector = 'scritto-flow'
  await checkTransition(page, 'home sentence 1→1,234,567', selector, '1', '1,234,567', report)
  await checkSettled(page, 'home sentence', selector, report)
})

// 7. A value hammered across widths must not leave the box dressed for a
// transition, and must not push its paragraph onto another line while it runs.
// The width transition survives across updates now, so its teardown is only ever
// reached by the animation finishing.
await scenario('hammered across widths leaves no layout behind', async () => {
  await visit('/playground')
  await page.evaluate(() => {
    const prose = document.createElement('p')
    prose.id = 'width-probe'
    prose.style.cssText = 'width:214px;font:400 16px system-ui;line-height:1.4;margin:0'
    prose.innerHTML = 'Total <scritto-text id="width-probe-host">9</scritto-text> items sold'
    document.body.prepend(prose)
  })
  await page.waitForTimeout(300)

  const readState = () =>
    page.evaluate(() => {
      const host = document.querySelector('#width-probe-host')
      const prose = document.querySelector('#width-probe')
      if (!(host instanceof HTMLElement) || !(prose instanceof HTMLElement)) return null
      const css = getComputedStyle(host)
      const range = document.createRange()
      range.selectNodeContents(prose)
      return {
        display: css.display,
        marginEnd: css.marginInlineEnd,
        clip: host.getAttribute('data-shrink-clip'),
        inlineWidth: host.style.width,
        lines: range.getClientRects().length,
      }
    })

  const before = await readState()
  const peakLines = await page.evaluate(async () => {
    const host = document.querySelector('#width-probe-host')
    const prose = document.querySelector('#width-probe')
    if (!(host instanceof HTMLElement) || !(prose instanceof HTMLElement)) return 0
    // SAFETY: the element is <scritto-text>, upgraded by the time the page has
    // loaded, so it carries the component's own setOptions and update.
    const roll = host as HTMLElement & {
      setOptions: (o: { respectMotionPreference: boolean; transition: { duration: number } }) => void
      update: (v: string, animate: boolean) => void
    }
    roll.setOptions({ respectMotionPreference: false, transition: { duration: 590 } })
    const values = ['9', '99', '999', '9,999', '99,999', '999,999', '9,999', '999', '99']
    let peak = 0
    for (let i = 0; i < 45; i++) {
      roll.update(values[i % values.length], true)
      await new Promise((resolve) => setTimeout(resolve, 25))
      const range = document.createRange()
      range.selectNodeContents(prose)
      peak = Math.max(peak, range.getClientRects().length)
    }
    return peak
  })
  await page.waitForTimeout(2500)
  const after = await readState()

  if (!before || !after) {
    report.violations.push({ flow: 'width probe', rule: 'drive', detail: 'probe did not mount' })
    return
  }
  if (peakLines > before.lines) {
    report.violations.push({
      flow: 'width probe',
      rule: 'wrap',
      detail: `hammering took the paragraph from ${before.lines} line boxes to ${peakLines}`,
    })
  }
  for (const [rule, was, now] of [
    ['display', before.display, after.display],
    ['margin-inline-end', before.marginEnd, after.marginEnd],
    ['shrink-clip', String(before.clip), String(after.clip)],
    ['inline width', before.inlineWidth, after.inlineWidth],
    ['line boxes', String(before.lines), String(after.lines)],
  ] as const) {
    if (was !== now) {
      report.violations.push({ flow: 'width probe', rule: 'teardown', detail: `${rule} left at ${now}, was ${was}` })
    }
  }
})

// 8. A value that changes width again before the last change has finished. The
// box is pinned by a transition in flight, and reading it as the new width
// finished the old transition and snapped to the new one: 31px in a frame
// clicking through the playground's Words preset, 203px for a glyph as wide as
// the basmala. The live value's kept ink may never move more than a few pixels
// between two frames.
await scenario('retarget mid-flight never snaps', async () => {
  await visit('/playground')
  const worst = await page.evaluate(
    () =>
      new Promise<{ jump: number; during: string }>((done) => {
        const host = document.querySelector('#roll-demo')
        if (!(host instanceof HTMLElement) || !host.shadowRoot) return done({ jump: -1, during: 'no host' })
        // SAFETY: #roll-demo is a <scritto-text>, upgraded by load, so it carries
        // the component's own setOptions and update.
        const roll = host as HTMLElement & {
          setOptions: (o: { respectMotionPreference: boolean; transition: { duration: number } }) => void
          update: (v: string, animate: boolean) => void
          value: string
        }
        roll.setOptions({ respectMotionPreference: false, transition: { duration: 550 } })
        const root = host.shadowRoot
        const samples: { L: number; v: string }[] = []
        let raf = 0
        const frame = () => {
          const live = [...root.querySelectorAll<HTMLElement>('.char')]
            .filter((el) => !el.closest('[inert]') && Number.parseFloat(getComputedStyle(el).opacity) > 0.5)
            .map((el) => el.getBoundingClientRect())
            .filter((box) => box.width > 0)
          if (live.length) samples.push({ L: Math.min(...live.map((box) => box.left)), v: roll.value })
          raf = requestAnimationFrame(frame)
        }
        frame()
        const steps: [string, number][] = [['i', 0], ['W', 220], ['﷽', 100], ['i', 120], ['Code', 300], ['Code editor', 120], ['Co', 120], ['12', 300], ['88,900', 80], ['5', 80]]
        let at = 0
        for (const [value, wait] of steps) {
          at += wait
          setTimeout(() => roll.update(value, at > 0), at)
        }
        setTimeout(() => {
          cancelAnimationFrame(raf)
          let jump = 0
          let during = ''
          for (let i = 1; i < samples.length; i++) {
            if (samples[i].v !== samples[i - 1].v) continue
            const d = Math.abs(samples[i].L - samples[i - 1].L)
            if (d > jump) {
              jump = d
              during = samples[i].v
            }
          }
          done({ jump, during })
        }, at + 1200)
      }),
  )
  if (worst.jump < 0) report.violations.push({ flow: 'retarget', rule: 'drive', detail: worst.during })
  // A real snap was 31px clicking, 56px on the shipped core, 203px on the
  // basmala; a legitimate move is 2.4px, and a dropped frame doubles it.
  else if (worst.jump > 12) {
    report.violations.push({
      flow: 'retarget',
      rule: 'snap',
      detail: `the live value's left edge moved ${worst.jump.toFixed(1)}px in one frame during "${worst.during}"`,
    })
  }
})

// 9. A phone-width sentence whose values wrap inside themselves. Stepped through the timeline rather than sampled, so
// every change is read at the same instants: nothing may be drawn over its neighbour, and no value may be laid out
// wider than the column it wraps in.
const readNarrow = async ([from, to, only]: readonly [from: number, to: number, only?: number]) => {
  type Ink = {
    text: string
    word: Element
    owner: Element | null
    roll: Element | null
    leaving: boolean
    box: DOMRect
    left: number
    right: number
  }
  const flow = document.querySelector<HTMLElement>('#narrow')
  if (!flow) return null
  const hosts = [...flow.querySelectorAll<HTMLElement>('scritto-text')]
  const roots = () => [document, ...[...flow.querySelectorAll('*')].flatMap((el) => el.shadowRoot ?? [])]
  const anims = () => [...new Set(roots().flatMap((root) => root.getAnimations()))]
  const px = (value: string) => parseFloat(value) || 0

  // What a glyph shows once every opacity and every clip or mask above it has had its say.
  const inkOf = (el: HTMLElement, word: Element): Ink | null => {
    const box = el.getBoundingClientRect()
    if (!el.textContent?.trim() && !box.height) return null
    let { left, right } = box
    let alpha = 1
    let roll: Element | null = null
    let leaving = false
    let held = false
    for (let node: Element | null = el; node && node !== flow; ) {
      const css = getComputedStyle(node)
      if (css.visibility === 'hidden') return null
      alpha *= Number(css.opacity)
      const at = node.getBoundingClientRect()
      if (node.hasAttribute('data-wrap-portal')) {
        // The feather is a rem wide and shows a third of the ink two thirds of the way out.
        held = true
        left = Math.max(left, at.left + px(css.getPropertyValue('--scritto-portal-start')) - 10)
        right = Math.min(right, at.left + px(css.getPropertyValue('--scritto-portal-end')) + 10)
      }
      if (node.hasAttribute('data-wrap-clip')) {
        left = Math.max(left, at.left)
        right = Math.min(right, at.right)
      }
      if (node.hasAttribute('data-wipe')) {
        const wipe = px(css.getPropertyValue('--scritto-exit-wipe'))
        if (node.getAttribute('data-wipe') === 'start') left = Math.max(left, at.left + wipe)
        else right = Math.min(right, at.right - wipe)
      }
      if (node.classList.contains('exits')) leaving = true
      const parent: Node | null = node.parentNode
      if (!(parent instanceof ShadowRoot)) {
        node = node.parentElement
        continue
      }
      roll = parent.host
      if (leaving && roll.getAttribute('data-shrink-clip') === '') {
        const slack = px(getComputedStyle(roll).getPropertyValue('--scritto-flow-slack'))
        right = Math.min(right, roll.getBoundingClientRect().right - slack)
      }
      node = roll
    }
    if (alpha <= 0.35 || right - left <= 2) return null
    leaving ||= el.getAnimations().some((anim) => {
      const frames = anim.effect instanceof KeyframeEffect ? anim.effect.getKeyframes() : []
      return frames.length > 0 && Number(frames[frames.length - 1].opacity ?? 1) === 0
    })
    return { text: el.textContent ?? '', word, owner: roll, roll: held ? null : roll, leaving, box, left, right }
  }
  const painted = () => {
    const out: (Ink | null)[] = []
    for (const word of flow.querySelectorAll<HTMLElement>('[data-word], [data-wrap-ghost]')) {
      if (!word.shadowRoot) out.push(inkOf(word, word))
    }
    for (const el of flow.querySelectorAll('*')) {
      for (const char of el.shadowRoot?.querySelectorAll<HTMLElement>('.char') ?? []) {
        if (char.textContent?.trim()) out.push(inkOf(char, char.parentElement ?? char))
      }
    }
    return out.filter((ink) => ink !== null)
  }
  const worstOverlap = () => {
    const inks = painted()
    let worst = { px: 0, pair: '' }
    for (let i = 0; i < inks.length; i++) {
      for (let k = i + 1; k < inks.length; k++) {
        const [a, b] = [inks[i], inks[k]]
        if (a.word === b.word) continue
        if (only !== undefined && a.owner !== hosts[only] && b.owner !== hosts[only]) continue
        // A glyph rolling out under the one rolling in for it is the roll itself.
        if (a.roll && b.roll && a.leaving !== b.leaving) continue
        const tall = Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top)
        if (tall <= Math.min(a.box.height, b.box.height) * 0.5) continue
        const over = Math.min(a.right, b.right) - Math.max(a.left, b.left)
        if (over > worst.px) {
          const name = ({ word, text }: Ink) => JSON.stringify(word.textContent?.trim() || text || '▪')
          worst = { px: over, pair: `${name(a)} over ${name(b)}` }
        }
      }
    }
    return worst
  }
  const widest = () =>
    Math.max(
      ...hosts.map((host) => {
        // As laid out: a kept word still sliding home reads wherever its slide has it.
        const words = [...(host.shadowRoot?.querySelectorAll('.section > .word') ?? [])].map((el) => {
          const { transform } = getComputedStyle(el)
          const { left, right } = el.getBoundingClientRect()
          const slid = transform === 'none' ? 0 : new DOMMatrixReadOnly(transform).m41
          return { left: left - slid, right: right - slid }
        })
        return Math.max(...words.map((r) => r.right)) - Math.min(...words.map((r) => r.left))
      }),
    )

  window.__narrow.set(from, false)
  await new Promise((done) => setTimeout(done, 100))
  window.__narrow.set(to, true)
  for (let i = 0; i < 4; i++) await Promise.resolve()
  const running = anims()
  const end = Math.max(0, ...running.map((anim) => Number(anim.effect?.getComputedTiming().endTime ?? 0)))
  const room = flow.getBoundingClientRect().width
  let worst = { px: 0, pair: '', at: 0 }
  let wide = 0
  // In one task, so no teardown can land between two steps.
  for (const anim of running) anim.pause()
  for (let at = 0; at < end; at += 10) {
    for (const anim of running) anim.currentTime = at
    const now = worstOverlap()
    if (now.px > worst.px) worst = { ...now, at }
    wide = Math.max(wide, widest())
  }
  for (const anim of running) anim.play()
  await new Promise((done) => setTimeout(done, 900))
  const rest = worstOverlap()
  const wrapped = hosts.some((host) => {
    const tops = [...(host.shadowRoot?.querySelectorAll('.section > .word') ?? [])].map((el) => el.getBoundingClientRect().top)
    return Math.max(...tops) - Math.min(...tops) > 8
  })
  const left = hosts.filter((host) => host.getAttribute('style')).map((host) => host.getAttribute('style'))
  return { worst, wide, room, rest, left, wrapped, moved: running.length }
}

for (const box of ['inline', 'inline-block']) {
  await scenario(`an ${box} value that wraps on a phone never meets its neighbours`, async () => {
    await page.setViewportSize({ width: 390, height: 600 })
    await visit(`/narrow.html?box=${box}`)
    const count = await page.evaluate(() => window.__narrow.count)
    let wraps = 0
    for (let from = 0; from < count; from++) {
      const to = (from + 1) % count
      const label = `#narrow ${box} ${from + 1}→${to + 1}`
      const run = await page.evaluate(readNarrow, [from, to] as const)
      if (!run?.moved) {
        report.violations.push({ flow: label, rule: 'drive', detail: 'the sentence did not animate' })
        continue
      }
      if (run.wrapped) wraps++
      if (run.worst.px > 2) {
        report.violations.push({
          flow: label,
          rule: 'ink-overlap',
          detail: `${run.worst.pair} by ${round(run.worst.px)}px at ${run.worst.at}ms`,
        })
      }
      if (run.wide > run.room + 1) {
        report.violations.push({
          flow: label,
          rule: 'value-width',
          detail: `a value was laid out ${round(run.wide)}px wide in a ${round(run.room)}px flow`,
        })
      }
      if (run.rest.px > 2 || run.left.length) {
        report.violations.push({
          flow: label,
          rule: 'rest',
          detail: `at rest ${run.rest.pair || 'nothing'} overlaps by ${round(run.rest.px)}px, styles left: ${run.left.join(' | ') || 'none'}`,
        })
      }
      await checkSettled(page, label, '#narrow', report)
    }
    if (!wraps) report.violations.push({ flow: box, rule: 'no-wrap', detail: 'no value wrapped, so the case it guards never ran' })
    await page.setViewportSize({ width: 900, height: 780 })
  })
}

// On one line before and after, a value that does not change still moves with the line it is on.
await scenario('an inline value that stays put in its sentence slides with its line', async () => {
  await page.setViewportSize({ width: 1280, height: 600 })
  await visit('/narrow.html?box=inline&align=center')
  // The changes that leave the first value alone.
  for (const [from, to] of [[0, 1], [3, 4], [4, 5], [5, 0]] as const) {
    const label = `#narrow centred ${from + 1}→${to + 1}`
    const run = await page.evaluate(readNarrow, [from, to, 0] as const)
    if (!run?.moved) {
      report.violations.push({ flow: label, rule: 'drive', detail: 'the sentence did not animate' })
      continue
    }
    if (run.wrapped) report.violations.push({ flow: label, rule: 'wrapped', detail: 'a value wrapped, so the case it guards never ran' })
    if (run.worst.px > 2 || run.rest.px > 2) {
      report.violations.push({
        flow: label,
        rule: 'ink-overlap',
        detail: `${run.worst.pair} by ${round(run.worst.px)}px at ${run.worst.at}ms, ${round(run.rest.px)}px at rest`,
      })
    }
    if (run.left.length) {
      report.violations.push({ flow: label, rule: 'rest', detail: `styles left: ${run.left.join(' | ')}` })
    }
    await checkSettled(page, label, '#narrow', report)
  }
  await page.setViewportSize({ width: 900, height: 780 })
})

await page.screenshot({ path: `${OUT}-home.png` })
await browser.close()

for (const note of report.notes) console.log(`note: ${note}`)

if (report.violations.length) {
  console.error(`\n${report.violations.length} flow invariant violation(s) across: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('\nflow invariants hold')
