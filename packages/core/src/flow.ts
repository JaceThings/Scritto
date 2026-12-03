import { BROWSER, ServerSafeHTMLElement, onClock, visibleClip } from './helpers'
import {
  FLOW_FADE_VAR,
  FLOW_SLACK_VAR,
  GHOST_TYPE,
  SHRINK_EASING,
  WIDTH_ANIM,
  blockSlackPx,
  edgeFadePx,
  edgeSlackPx,
} from './const'
import type { Transition } from './types'

/** `before` precedes any read, `commit` lands the new values before anything is measured, `after` follows each host's plan. */
export type ScrittoChangeDetail = { phase: 'before' | 'commit' | 'after'; animate: boolean }

type FlowHost = HTMLElement & {
  transition: Transition
  _tailMs?: () => number
  _exitEndPx?: () => number
  _exitsWrapped?: () => boolean
  _clearBand?: () => void
  _holdWrap?: (held: boolean) => void
  _snapshot?: () => Node[]
  _ghostOf?: (ink: Node[]) => HTMLElement
  _lineStart?: () => HTMLElement | null
  _paceEnters?: (duration: number, fromW: number, toW: number, atEnd?: boolean) => void
  _exitGroups?: () => HTMLElement[]
  _fadeFrom?: (opacity: number, duration: number) => void
  _retime?: (easing: string, duration: number) => void
  _inkReach?: () => number
  _exitsFresh?: () => boolean
  _finalReach?: () => number
  _readBand?: () => void
  _holdBand?: () => void
}
type Box = { left: number; top: number; width: number; height: number }
type Seen = { ink: Node[]; at: Box }
type Travel = Map<number, number[]>
type Item = { el: HTMLElement; a: Box; b: Box; moved: boolean }
type Lines = { lineH: number; wrapped: boolean[]; arriving: Travel; departing: Travel; items: Item[] }
type Pad = { left: number; right: number }

/** The band's ramp is a length the mask reads, so it only opens smoothly once registered. */
const FADE_READY =
  BROWSER &&
  (() => {
    try {
      CSS.registerProperty({ name: FLOW_FADE_VAR, syntax: '<length>', inherits: true, initialValue: '0px' })
      return true
    } catch (error) {
      return (error as DOMException).name === 'InvalidModificationError'
    }
  })()

const PORTAL_START = '--scritto-portal-start'
const PORTAL_END = '--scritto-portal-end'

/** A portal's edges are lengths its mask reads, so it only travels with the line once they are registered. */
const PORTAL_READY =
  BROWSER &&
  [PORTAL_START, PORTAL_END].every((name) => {
    try {
      CSS.registerProperty({ name, syntax: '<length>', inherits: false, initialValue: '0px' })
      return true
    } catch (error) {
      return (error as DOMException).name === 'InvalidModificationError'
    }
  })

/** Overlap, not equal tops: a word box is the line box, a host's only its glyphs. */
const sameLine = (x: Box, y: Box) =>
  Math.min(x.top + x.height, y.top + y.height) - Math.max(x.top, y.top) > Math.min(x.height, y.height) * 0.5

const isFlowHost = (el: EventTarget | null): el is FlowHost => el instanceof HTMLElement && 'transition' in el
type Play = (el: HTMLElement, frames: Keyframe[], done?: () => void) => Animation

/** Any slide above this moves: skipping a sub-pixel one turns it into a jump. */
const STILL_PX = 0.01

/** Roughly a word space, so a ghost never fades on top of its old neighbour. */
const GAP = 6

const SETTLE_SLACK = 50

const GUTTER = '1rem'
const CLIP_MASK = `linear-gradient(90deg,transparent,#000 ${GUTTER},#000 calc(100% - ${GUTTER}),transparent)`
const CLIP_STYLE = `position:absolute;top:0;bottom:0;left:-${GUTTER};right:-${GUTTER};overflow:hidden;pointer-events:none;mask-image:${CLIP_MASK}`

const PORTAL_STYLE = `position:absolute;inset:0;pointer-events:none;mask-image:linear-gradient(90deg,transparent calc(var(${PORTAL_START}) - ${GUTTER}),#000 var(${PORTAL_START}),#000 var(${PORTAL_END}),transparent calc(var(${PORTAL_END}) + ${GUTTER}))`

// The first fragment: a wrapped value's union spans the column and reads as a sideways jump.
const boxOf = (el: HTMLElement, origin: DOMRect, insetX: number, insetY: number): Box => {
  const rect = el.getClientRects()[0] ?? el.getBoundingClientRect()
  return {
    left: rect.left - origin.left - insetX,
    top: rect.top - origin.top - insetY,
    width: rect.width,
    height: rect.height,
  }
}

const copyOf = (word: HTMLElement) => {
  const copy = word.cloneNode(true) as HTMLElement
  copy.removeAttribute('style')
  const css = getComputedStyle(word)
  for (const prop of GHOST_TYPE) copy.style.setProperty(prop, css.getPropertyValue(prop))
  return copy
}

const lowerBound = (words: HTMLElement[], target: number) => {
  let lo = 0
  let hi = words.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (words[mid].offsetTop < target) lo = mid + 1
    else hi = mid
  }
  return lo
}

const wordify = (root: HTMLElement) => {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const nodes: Text[] = []
  while (walker.nextNode()) {
    if (walker.currentNode instanceof Text) nodes.push(walker.currentNode)
  }
  for (const node of nodes) {
    if (node.parentElement?.closest('scritto-text')) continue
    const parts = node.textContent?.split(/(\s+)/) ?? []
    // A lone token has no whitespace to split on, and left bare it jumps while the words around it slide.
    if (!parts.some((part) => part && !/^\s+$/.test(part))) continue
    const frag = document.createDocumentFragment()
    for (const part of parts) {
      if (!part) continue
      if (/^\s+$/.test(part)) {
        frag.append(part)
        continue
      }
      const span = document.createElement('span')
      span.dataset.word = ''
      span.style.display = 'inline-block'
      span.textContent = part
      frag.append(span)
    }
    node.replaceWith(frag)
  }
}

const pendingFlows = new Set<ScrittoFlow>()

// Every flow reads before any writes, so an interrupted roll picks up where it stands.
export const prepareFlows = () => {
  for (const flow of pendingFlows) flow._prepareReads()
  for (const flow of pendingFlows) flow._prepareWrites()
}

export const playFlows = () => {
  const list = [...pendingFlows]
  pendingFlows.clear()
  const measured = list.map((flow) => flow._measureLast())
  for (let i = 0; i < list.length; i++) {
    if (measured[i]) list[i]._playMeasured()
  }
}

class ScrittoFlow extends ServerSafeHTMLElement {
  private _clip = document.createElement('span')
  private _gen = 0
  private _anims: Animation[] = []
  private _first: Box[] = []
  private _fromBox = new Map<FlowHost, Box>()
  private _fromInk = new Map<FlowHost, Seen>()
  private _fromFade = new Map<FlowHost, number>()
  private _hosts = new Set<FlowHost>()
  private _wordEls: HTMLElement[] = []
  private _insetX = 0
  private _insetY = 0
  private _rtl = false
  private _pending = new Set<FlowHost>()
  private _relayed = new Set<FlowHost>()
  private _duration = 0
  // Copies already on their way out through a portal finish leaving whatever comes next.
  private _leaving = new Set<Element>()
  private _fromShown = new Map<HTMLElement, number>()
  private _fromCut = new Map<HTMLElement, { lo: number; hi: number }>()
  private _inFlight = new Map<HTMLElement, { out: HTMLElement; into: HTMLElement }>()
  private _last: Box[] = []
  private _toBox = new Map<FlowHost, Box>()
  private _toAt = new Map<FlowHost, Box>()
  private _fromPad: Pad = { left: 0, right: 0 }
  private _toPad: Pad = { left: 0, right: 0 }
  private _lo = 0
  private _hi = 0
  private _touched: HTMLElement[] = []
  private _settleTimer: ReturnType<typeof setTimeout> | undefined
  private _portals = false
  private _atEnd = false
  // Exit rides stay where they reached when a change cuts in, so they are committed rather than dropped.
  private _rides: Animation[] = []
  private _fromH = 0
  private _toH = 0
  // The natural height an ease is heading for: the box is shorter than its lines until it lands.
  private _heightTo = 0

  constructor() {
    super()
    this._clip.dataset.wrapClip = ''
    this._clip.setAttribute('aria-hidden', 'true')
    this._clip.style.cssText = CLIP_STYLE
  }

  connectedCallback() {
    const css = getComputedStyle(this)
    // Ghosts are placed against this box, and an inline one has none across lines.
    if (css.display === 'inline') this.style.display = 'block'
    if (css.position === 'static') this.style.position = 'relative'
    this._rtl = css.direction === 'rtl'
    this._insetX = parseFloat(css.borderLeftWidth) || 0
    this._insetY = parseFloat(css.borderTopWidth) || 0
    wordify(this)
    this._wordEls = [...this.querySelectorAll<HTMLElement>('[data-word]')]
    this.append(this._clip)
    this.addEventListener('scrittochange', this._onChange)
  }

  disconnectedCallback() {
    pendingFlows.delete(this)
    this.removeEventListener('scrittochange', this._onChange)
    this._drop()
    this._resetWords()
  }

  private _onChange = (event: Event) => {
    if (!(event instanceof CustomEvent) || !isFlowHost(event.target)) return
    if (event.target.closest('scritto-flow') !== this) return
    const { phase, animate } = event.detail
    if (phase === 'before') {
      this._pending.add(event.target)
      pendingFlows.add(this)
      if (animate) {
        for (const host of this.querySelectorAll('scritto-text')) {
          if (!isFlowHost(host) || this._pending.has(host) || host.closest('scritto-flow') !== this) continue
          this._pending.add(host)
          this._relayed.add(host)
        }
      }
      if (!animate) {
        this._prepareReads()
        this._prepareWrites()
        pendingFlows.delete(this)
        this._pending.clear()
      }
      return
    }
    if (!animate) pendingFlows.delete(this)
  }

  _prepareWrites() {
    if (!this._pending.size) return
    this._gen += 1
    this._drop()
    for (const prev of this._hosts) if (!this._pending.has(prev)) this._clearHost(prev)
    this._hosts = new Set(this._pending)
    this._resetWords()
    for (const [host, fade] of this._fromFade) {
      host.style.setProperty(FLOW_FADE_VAR, `${fade}px`)
      host._holdBand?.()
    }
  }

  private _visibleRange() {
    const words = this._wordEls
    if (!words.length) return [0, 0] as const
    const flow = this.getBoundingClientRect()
    const clip = visibleClip(this)
    const visibleTop = Math.max(flow.top, clip.top)
    const visibleBottom = Math.min(Math.max(flow.bottom, flow.top + this._heightTo), clip.bottom)
    if (visibleBottom <= visibleTop) return [0, 0] as const
    const lo = lowerBound(words, visibleTop - flow.top)
    const hi = lowerBound(words, visibleBottom - flow.top)
    return [lo, Math.max(lo, hi)] as const
  }

  private _measureSlice(lo: number, hi: number) {
    const words = this._wordEls
    // Not viewport: a scroll between the two reads would look like every word changing line.
    const origin = this.getBoundingClientRect()
    const out = new Array<Box>(Math.max(0, hi - lo))
    for (let i = lo; i < hi; i++) out[i - lo] = boxOf(words[i], origin, this._insetX, this._insetY)
    return out
  }

  _prepareReads() {
    if (!this._pending.size) return
    if (this._relayed.size) {
      const flow = this.getBoundingClientRect()
      const clip = visibleClip(this)
      const top = Math.max(flow.top, clip.top)
      const bottom = Math.min(flow.bottom, clip.bottom)
      for (const host of this._relayed) {
        const r = host.getBoundingClientRect()
        if (!host.getClientRects().length || r.bottom <= top || r.top >= bottom) this._pending.delete(host)
      }
      this._relayed.clear()
    }
    const [lo, hi] = this._visibleRange()
    this._lo = lo
    this._hi = hi
    // As rendered, so an ease still under way picks up where it stands.
    this._fromH = this.getBoundingClientRect().height
    this._fromShown.clear()
    this._fromCut.clear()
    this._first = this._measureSlice(lo, hi)
    for (let i = 0; i < this._first.length; i++) {
      const word = this._wordEls[lo + i]
      const ghost = word && this._paintedGhost(word)
      if (!ghost) continue
      this._first[i] = this._boxOf(ghost)
      this._noteGhost(word, ghost)
    }
    this._fromPad = this._padOf()
    this._fromBox.clear()
    this._fromInk.clear()
    this._fromFade.clear()
    for (const host of this._pending) {
      // A host mid-relay was painted as its ghost, not at its own box.
      const ghost = this._paintedGhost(host)
      if (ghost) this._noteGhost(host, ghost)
      const box = this._boxOf(ghost ?? host)
      // A box pinned mid-roll carries the band's slack, which would count twice.
      const slack = ghost ? 0 : parseFloat(host.style.getPropertyValue(FLOW_SLACK_VAR)) || 0
      if (slack) {
        const width = box.width - slack
        if (this._rtl) box.left += box.width - width
        box.width = width
      }
      this._fromBox.set(host, box)
      if (host.getAttribute('data-shrink-clip') === '') {
        this._fromFade.set(host, parseFloat(getComputedStyle(host).getPropertyValue(FLOW_FADE_VAR)) || 0)
        host._readBand?.()
      }
      // Taken now: once the flow knows the host changed line, its old value is gone.
      const ink = host._snapshot?.()
      if (ink) this._fromInk.set(host, { ink, at: ghost ? this._boxOf(ghost) : this._lineBoxOf(host) })
    }
  }

  private _noteGhost(el: HTMLElement, ghost: HTMLElement) {
    this._fromShown.set(el, parseFloat(getComputedStyle(ghost).opacity) || 0)
    const portal = ghost.parentElement
    if (!portal?.hasAttribute('data-wrap-portal')) return
    const css = getComputedStyle(portal)
    const gutterPx = this._gutterPx()
    const lo = parseFloat(css.getPropertyValue(PORTAL_START)) - gutterPx
    const hi = parseFloat(css.getPropertyValue(PORTAL_END)) - gutterPx
    if (Number.isFinite(lo) && Number.isFinite(hi)) this._fromCut.set(el, { lo, hi })
  }

  // Shown whole, a ghost still crossing its portal would bring back what the portal hid.
  private _crossing(el: HTMLElement, box: Box) {
    const cut = this._fromCut.get(el)
    return !!cut && (box.left < cut.lo - 0.5 || box.left + box.width > cut.hi + 0.5)
  }

  private _paintedGhost(el: HTMLElement) {
    const flight = this._inFlight.get(el)
    if (!flight || el.style.visibility !== 'hidden') return null
    const shown = (ghost: HTMLElement) => (ghost.isConnected ? parseFloat(getComputedStyle(ghost).opacity) || 0 : -1)
    const ghost = shown(flight.into) >= shown(flight.out) ? flight.into : flight.out
    return ghost.isConnected ? ghost : null
  }

  _measureLast() {
    if (!this._pending.size) return false
    this._last = this._measureSlice(this._lo, this._hi)
    this._toH = this.getBoundingClientRect().height
    this._toPad = this._padOf()
    this._toBox.clear()
    this._toAt.clear()
    for (const host of this._pending) {
      const box = this._boxOf(host)
      const reach = host.getClientRects().length > 1 ? 0 : (host._finalReach?.() ?? 0)
      if (reach > box.width) {
        if (this._rtl) box.left -= reach - box.width
        box.width = reach
      }
      this._toBox.set(host, box)
      if (this._fromInk.has(host)) this._toAt.set(host, this._lineBoxOf(host))
    }
    return true
  }

  private _boxOf(el: HTMLElement) {
    return boxOf(el, this.getBoundingClientRect(), this._insetX, this._insetY)
  }

  private _padOf(): Pad {
    const css = getComputedStyle(this)
    return { left: parseFloat(css.paddingLeft) || 0, right: parseFloat(css.paddingRight) || 0 }
  }

  private _fitClip() {
    // Portals already hold each ghost to its line; a band over them squares their ramps.
    this._clip.style.maskImage = this._portals ? 'none' : CLIP_MASK
    // Back to the band's own box: an empty value would drop its bottom and fold it to nothing.
    this._clip.style.bottom = '0'
    this._clip.style.height = ''
    const left = Math.min(this._fromPad.left, this._toPad.left)
    const right = Math.min(this._fromPad.right, this._toPad.right)
    this._clip.style.left = left ? `calc(${left}px - ${GUTTER})` : `-${GUTTER}`
    this._clip.style.right = right ? `calc(${right}px - ${GUTTER})` : `-${GUTTER}`
  }

  private _lineBoxOf(host: FlowHost) {
    const start = host._lineStart?.()
    const box = this._boxOf(start ?? host)
    if (!start) return box
    return { ...box, left: this._boxOf(host).left }
  }

  private _resetWords() {
    for (const word of this._touched) {
      word.style.transform = ''
      word.style.visibility = ''
    }
    this._touched.length = 0
  }

  private _clearHost(host: FlowHost | null) {
    if (!host) return
    host._holdWrap?.(false)
    for (const anim of host.getAnimations()) if (anim.id === WIDTH_ANIM) anim.cancel()
    host.style.width = ''
    host.style.marginInlineEnd = ''
    host.style.removeProperty(FLOW_SLACK_VAR)
    host.style.display = ''
    host.style.textAlign = ''
    host._clearBand?.()
  }

  private _drop() {
    this._inFlight.clear()
    this._heightTo = 0
    // At rest the clip keeps its band: portals only stand in for it while they run.
    this._clip.style.maskImage = CLIP_MASK
    clearTimeout(this._settleTimer)
    this._settleTimer = undefined
    for (const ride of this._rides) {
      try {
        ride.commitStyles()
      } catch {}
      ride.cancel()
    }
    this._rides.length = 0
    for (const anim of this._anims) anim.cancel()
    this._anims.length = 0
    for (const child of [...this._clip.children]) if (!this._leaving.has(child)) child.remove()
    for (const host of this._hosts) this._clearHost(host)
  }

  // A shared teardown would cancel every in-flight ghost when the first one ended.
  private _run(anim: Animation, gen: number, done?: () => void) {
    this._anims.push(anim)
    anim.onfinish = () => {
      if (gen !== this._gen) return
      done?.()
    }
  }

  private _settle = (gen: number) => {
    if (gen !== this._gen) return
    this._drop()
    this._resetWords()
  }

  _playMeasured() {
    const gen = this._gen
    const hosts = [...this._pending]
    this._pending.clear()
    let duration = 0
    for (const host of hosts) {
      duration = Math.max(duration, host.transition.duration + (host._tailMs?.() ?? 0))
    }
    this._duration = duration
    // One ease both ways, the edge's not the roll's spring: a line opens as fast as it closes.
    const easing = SHRINK_EASING
    // Hosts take the same track, or two lengths of one ease drift apart mid-roll.
    for (const host of hosts) host._retime?.(easing, duration)
    const play: Play = (el, frames, done) => {
      const anim = onClock(el.animate(frames, { duration, easing, fill: 'forwards' }))
      this._run(anim, gen, done)
      return anim
    }

    this._portals = PORTAL_READY
    const align = getComputedStyle(this).textAlign
    this._atEnd = align === 'end' || align === (this._rtl ? 'left' : 'right')
    this._fitClip()
    this._easeHeight(play)
    const travel = this._lineTravel(hosts)
    const clipped = this._playHosts(hosts, play, travel)
    this._playWords(play, travel)
    if (!this._anims.length && !clipped) return
    this._settleTimer = setTimeout(this._settle, duration + SETTLE_SLACK, gen)
  }

  /** A line gained or lost moves what follows the flow, so its own box eases there with the words. */
  private _easeHeight(play: Play) {
    const { _fromH: from, _toH: to } = this
    if (Math.abs(to - from) < STILL_PX) return
    const css = getComputedStyle(this)
    // Whatever of the border box `height` leaves out under the author's box-sizing.
    const rest = to - (parseFloat(css.height) || 0)
    const borders = (parseFloat(css.borderTopWidth) || 0) + (parseFloat(css.borderBottomWidth) || 0)
    // The clip spans the taller box, so a ghost on the line coming or going is never cut off.
    this._clip.style.bottom = 'auto'
    this._clip.style.height = `${Math.max(from, to) - borders}px`
    this._heightTo = to
    const anim = play(this, [{ height: `${from - rest}px` }, { height: `${to - rest}px` }], () => {
      anim.cancel()
      this._heightTo = 0
      this._clip.style.bottom = '0'
      this._clip.style.height = ''
    })
  }

  private _playHosts(hosts: FlowHost[], play: Play, travel: Lines) {
    let clipped = false
    for (const host of hosts) {
      const fromW = this._fromBox.get(host)?.width ?? 0
      const toW = this._toBox.get(host)?.width ?? 0
      const single = host.getClientRects().length < 2
      // On an end-aligned line a value opens and closes from its start, so its ink holds to the end edge.
      const atEnd = this._atEnd && single && Math.abs(toW - fromW) >= 0.5
      if (!atEnd && this._armBand(host)) clipped = true
      this._slideHost(host, play, travel)
      this._pinWidth(host, play, atEnd)
      this._openBand(host, play)
      host._paceEnters?.(this._duration, single ? fromW : toW, toW, atEnd)
    }
    return clipped
  }

  /** Only a shrink earns the mask, tested by reach so an interrupted grow counts too. */
  private _armBand(host: FlowHost) {
    const toW = this._toBox.get(host)?.width ?? 0
    // Wrapped ink has no single edge, and a one-line ramp would mask the other line away.
    if ((host._exitEndPx?.() ?? 0) <= toW + 0.5 || host._exitsWrapped?.()) return false
    const { _first: first, _last: last } = this
    const lineH = first[0]?.height || 1
    const disturbed =
      last.length > 0 &&
      first.some((a, i) => {
        const b = last[i]
        return !!b && (Math.abs(b.left - a.left) >= 0.5 || Math.abs(b.top - a.top) >= lineH * 0.5)
      })
    const followed = (boxes: Box[], box: Box | undefined) =>
      !!box &&
      boxes.some(
        (b) =>
          Math.min(b.top + b.height, box.top + box.height) - Math.max(b.top, box.top) >
            Math.min(b.height, box.height) * 0.5 && b.left >= box.left + box.width - 0.5,
      )
    if (!disturbed && !followed(first, this._fromBox.get(host)) && !followed(last, this._toBox.get(host))) {
      return false
    }
    host.setAttribute('data-shrink-clip', '')
    if (!this._fromFade.has(host)) host.style.setProperty(FLOW_FADE_VAR, `${edgeFadePx(host)}px`)
    return true
  }

  private _slideHost(host: FlowHost, play: Play, travel: Lines) {
    const from = this._fromBox.get(host)
    const to = this._toBox.get(host)
    if (!from || !to) return
    // A host that changed line does not fly there: it is handed off like a word.
    if (Math.abs(from.top - to.top) >= Math.min(from.height, to.height) * 0.5 || this._crossing(host, from)) {
      const seen = this._fromInk.get(host)
      const at = this._toAt.get(host)
      const ink = host._snapshot?.()
      if (!seen || !at || !ink || !host._ghostOf) return
      this._handOff(host, host._ghostOf(seen.ink), seen.at, host._ghostOf(ink), at, play, travel)
      return
    }
    const shown = this._fromShown.get(host)
    if (shown !== undefined && shown < 0.99) host._fadeFrom?.(shown, this._duration)
    const shift = this._rtl ? from.left + from.width - (to.left + to.width) : from.left - to.left
    if (Math.abs(shift) < STILL_PX) return
    host.style.transform = `translateX(${shift}px)`
    this._touched.push(host)
    play(host, [{ transform: `translateX(${shift}px)` }, { transform: 'none' }], () => {
      host.style.transform = ''
    })
  }

  /**
   * The band's ramp spans only the ink its edge has already crossed, up to the portals' feather: a glyph is never
   * dimmed before the edge reaches it, and never cut by a step once it has.
   */
  private _openBand(host: FlowHost, play: Play) {
    if (!FADE_READY || host.getAttribute('data-shrink-clip') !== '') return
    // GUTTER, the feather a portal's edge has, in px.
    const feather = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
    const fromW = this._fromBox.get(host)?.width ?? 0
    const toW = this._toBox.get(host)?.width ?? 0
    // The edge rides the pinned width; unpinned, it stands at the new value's end.
    const edge0 = host.style.width ? fromW : toW
    const inkEnd = host._exitEndPx?.() ?? edge0
    const crossed = (p: number) => Math.min(Math.max(inkEnd - (edge0 + (toW - edge0) * p), 0), feather)
    const stops = [0, 1]
    if (Math.abs(toW - edge0) >= 0.5) {
      for (const at of [0, feather]) {
        const p = (inkEnd - edge0 - at) / (toW - edge0)
        if (p > 0 && p < 1) stops.push(p)
      }
    }
    stops.sort((a, b) => a - b)
    // Ink already crossing when the change came keeps the ramp it was shown with.
    const opened = host._exitsFresh?.() ? crossed(0) : Math.min(this._fromFade.get(host) ?? 0, feather)
    play(
      host,
      stops.map((p) => ({ [FLOW_FADE_VAR]: `${p === 0 ? opened : crossed(p)}px`, offset: p })),
    )
  }

  private _pinWidth(host: FlowHost, play: Play, atEnd: boolean) {
    const fromW = this._fromBox.get(host)?.width ?? 0
    const toW = this._toBox.get(host)?.width ?? 0
    if (Math.abs(toW - fromW) < 0.5 || host.getClientRects().length > 1) return
    // Free to wrap, ink in a box held narrower than itself takes a second line for the whole roll.
    host._holdWrap?.(true)
    host.style.display = 'inline-block'
    const slack = edgeSlackPx(host)
    host.style.setProperty(FLOW_SLACK_VAR, `${slack}px`)
    host.style.width = `${fromW + slack}px`
    host.style.marginInlineEnd = `${toW - fromW - slack}px`
    host.style.textAlign = 'start'
    const anim = play(
      host,
      [
        { width: `${fromW + slack}px`, marginInlineEnd: `${toW - fromW - slack}px` },
        { width: `${toW + slack}px`, marginInlineEnd: `${-slack}px` },
      ],
      () => this._clearHost(host),
    )
    anim.id = WIDTH_ANIM
    if (atEnd) this._holdToEnd(host, play, toW - fromW)
  }

  /** The box keeps its start-aligned layout; its ink rides back by what the start edge travels, as a lone value's does. */
  private _holdToEnd(host: FlowHost, play: Play, grow: number) {
    play(host, [{ textIndent: `${-grow}px` }, { textIndent: '0px' }])
    const dx = this._rtl ? -grow : grow
    for (const group of host._exitGroups?.() ?? []) {
      const at = parseFloat(getComputedStyle(group).translate) || 0
      const ride = play(group, [{ translate: `${at}px` }, { translate: `${at + dx}px` }])
      this._anims = this._anims.filter((anim) => anim !== ride)
      this._rides.push(ride)
    }
    // Closing, the start edge crosses the old ink, so that side is the one masked.
    if (grow < 0) {
      host.setAttribute('data-shrink-clip', 'start')
      host.style.setProperty('--scritto-exit-room', `${Math.ceil(-grow + blockSlackPx(host))}px`)
    }
  }

  private _lineTravel(hosts: FlowHost[]): Lines {
    const { _first: first, _last: last, _wordEls: words, _lo: lo } = this
    const lineH = first[0]?.height || 1
    const wrapped = first.map((a, i) => !!last[i] && Math.abs(last[i].top - a.top) >= lineH * 0.5)
    const arriving: Travel = new Map()
    const departing: Travel = new Map()
    const note = (by: Travel, line: number, dx: number) => {
      const seen = by.get(line)
      if (seen) seen.push(dx)
      else by.set(line, [dx])
    }
    const items: Item[] = []
    for (let i = 0; i < first.length; i++) {
      if (!last[i]) continue
      items.push({ el: words[lo + i], a: first[i], b: last[i], moved: wrapped[i] })
      if (wrapped[i]) continue
      const dx = first[i].left - last[i].left
      note(arriving, Math.round(last[i].top), dx)
      note(departing, Math.round(first[i].top), dx)
    }
    for (const host of hosts) {
      const a = this._fromBox.get(host)
      const b = this._toBox.get(host)
      if (!a || !b) continue
      items.push({ el: host, a, b, moved: Math.abs(a.top - b.top) >= Math.min(a.height, b.height) * 0.5 })
    }
    if (hosts.length) {
      items.sort((x, y) => (x.el.compareDocumentPosition(y.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
    }
    return { lineH, wrapped, arriving, departing, items }
  }

  private _runWidth(el: HTMLElement, items: Item[], at: Box) {
    const i = items.findIndex((item) => item.el === el)
    if (i < 0) return at.width
    let lo = i
    let hi = i
    while (lo > 0 && items[lo - 1].moved && sameLine(items[lo - 1].b, at)) lo--
    while (hi < items.length - 1 && items[hi + 1].moved && sameLine(items[hi + 1].b, at)) hi++
    let left = Infinity
    let right = -Infinity
    for (let k = lo; k <= hi; k++) {
      left = Math.min(left, items[k].b.left)
      right = Math.max(right, items[k].b.left + items[k].b.width)
    }
    return right - left
  }

  /** A ghost travels with the nearest thing keeping its line, by the facing edge, so the two never cross. */
  private _travelOf(el: HTMLElement, items: Item[], entering: boolean, down: boolean) {
    const at = items.findIndex((item) => item.el === el)
    if (at < 0) return null
    const mine = entering ? items[at].b : items[at].a
    const box = (item: Item) => (entering ? item.b : item.a)
    const forward = entering === down
    for (const step of forward ? [1, -1] : [-1, 1]) {
      for (let i = at + step; i >= 0 && i < items.length; i += step) {
        const item = items[i]
        if (!sameLine(box(item), mine)) break
        if (item.moved) continue
        const { a, b } = item
        const after = step > 0
        const end = after === this._rtl
        return end ? a.left + a.width - (b.left + b.width) : a.left - b.left
      }
    }
    return null
  }

  private _gutterPx() {
    return this.getBoundingClientRect().left - this._clip.getBoundingClientRect().left
  }

  private _pin(ghost: HTMLElement, at: Box, gutterPx: number, into: HTMLElement = this._clip) {
    ghost.dataset.wrapGhost = ''
    ghost.removeAttribute('data-word')
    ghost.setAttribute('aria-hidden', 'true')
    ghost.style.position = 'absolute'
    ghost.style.left = `${at.left + gutterPx}px`
    ghost.style.top = `${at.top}px`
    ghost.style.margin = '0'
    into.append(ghost)
    return ghost
  }

  // A run changing line together travels as one, or its copies drift into each other.
  private _runBounds(el: HTMLElement, items: Item[], read: 'a' | 'b') {
    const i = items.findIndex((item) => item.el === el)
    if (i < 0) return null
    const at = items[i][read]
    let lo = i
    let hi = i
    while (lo > 0 && items[lo - 1].moved && sameLine(items[lo - 1][read], at)) lo--
    while (hi < items.length - 1 && items[hi + 1].moved && sameLine(items[hi + 1][read], at)) hi++
    let left = Infinity
    let right = -Infinity
    for (let k = lo; k <= hi; k++) {
      left = Math.min(left, items[k][read].left)
      right = Math.max(right, items[k][read].left + items[k][read].width)
    }
    return { lo: left, hi: right }
  }

  // A value that wraps has only its first fragment for a box, but its copy runs the whole value on one line.
  private _withCopy(run: { lo: number; hi: number }, copy: HTMLElement) {
    const box = boxOf(copy, this.getBoundingClientRect(), this._insetX, this._insetY)
    return { lo: Math.min(run.lo, box.left), hi: Math.max(run.hi, box.left + box.width) }
  }

  private _lineEdges(items: Item[], box: Box, read: 'a' | 'b') {
    let lo = Infinity
    let hi = -Infinity
    for (const item of items) {
      const x = item[read]
      if (!sameLine(x, box)) continue
      const cut = read === 'a' ? this._fromCut.get(item.el) : undefined
      lo = Math.min(lo, cut ? Math.max(x.left, cut.lo) : x.left)
      hi = Math.max(hi, cut ? Math.min(x.left + x.width, cut.hi) : x.left + x.width)
    }
    return lo <= hi ? { lo, hi } : null
  }

  /** Each line keeps its own edges, centred or not, so a ghost's portal is its line's edges, travelling on the shared pace. */
  private _portal(items: Item[], box: Box, gutterPx: number, play: Play) {
    if (!this._portals) return null
    const from = this._lineEdges(items, box, 'a')
    const to = this._lineEdges(items, box, 'b')
    const start = from ?? to
    const end = to ?? from
    if (!start || !end) return null
    const portal = document.createElement('span')
    portal.dataset.wrapPortal = ''
    portal.setAttribute('aria-hidden', 'true')
    portal.style.cssText = PORTAL_STYLE
    const edges = (e: { lo: number; hi: number }) => ({
      [PORTAL_START]: `${e.lo + gutterPx}px`,
      [PORTAL_END]: `${e.hi + gutterPx}px`,
    })
    portal.style.setProperty(PORTAL_START, `${end.lo + gutterPx}px`)
    portal.style.setProperty(PORTAL_END, `${end.hi + gutterPx}px`)
    this._clip.append(portal)
    play(portal, [edges(start), edges(end)])
    return portal
  }

  /** A relay, not a dissolve: the old copy is gone by halfway and the new one starts after. */
  private _handOff(
    el: HTMLElement,
    leaving: HTMLElement,
    a: Box,
    entering: HTMLElement,
    b: Box,
    play: Play,
    { lineH, arriving, departing, items }: Lines,
  ) {
    const median = (xs: number[]) => [...xs].sort((x, y) => x - y)[xs.length >> 1]
    const onLine = (by: Travel, top: number) => {
      for (const [line, dxs] of by) if (Math.abs(line - top) < lineH * 0.5) return dxs
      return undefined
    }
    const down = b.top > a.top
    const joins = onLine(arriving, b.top)
    const leaves = onLine(departing, a.top)
    const enterBy = this._travelOf(el, items, true, down)
    const leaveBy = this._travelOf(el, items, false, down)
    const run = this._runWidth(el, items, b)
    const enterX = enterBy ?? (joins?.length ? median(joins) : down ? -run : run)
    const leaveX = leaveBy !== null ? -leaveBy : leaves?.length ? -median(leaves) : down ? GAP * 4 : -GAP * 4
    el.style.visibility = 'hidden'
    this._touched.push(el)

    const gutterPx = this._gutterPx()
    const shown = this._fromShown.get(el) ?? 1
    const done = (node: HTMLElement) => () => {
      node.remove()
      el.style.visibility = ''
      this._inFlight.delete(el)
    }
    // Still crossing its line's edge when the change came: it slides on as one copy, never two on a line.
    if (sameLine(a, b)) {
      const inPortal = this._portal(items, b, gutterPx, play)
      const into = this._pin(entering, b, gutterPx, inPortal ?? this._clip)
      this._inFlight.set(el, { out: into, into })
      play(
        into,
        [
          { opacity: shown, transform: `translateX(${a.left - b.left}px)` },
          { opacity: 1, transform: 'none' },
        ],
        done(inPortal ?? into),
      )
      return
    }
    // In a portal a copy keeps its ink and travels until its far glyph, overhang and all, is past the edge's fade: the mask hides it, not a dissolve.
    const fade = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
    const outEnd = this._lineEdges(items, a, 'b') ?? this._lineEdges(items, a, 'a')
    const outPortal = this._portal(items, a, gutterPx, play)
    const out = this._pin(leaving, a, gutterPx, outPortal ?? this._clip)
    // Beside a word that keeps its place, as on a start-aligned line, a copy still leaves by the line's far end.
    const onward = down === this._rtl ? -1 : 1
    if (outPortal && outEnd) {
      const run = this._withCopy(this._runBounds(el, items, 'a') ?? { lo: a.left, hi: a.left + a.width }, out)
      const travel =
        (leaveX || onward) > 0
          ? Math.max(leaveX, outEnd.hi + 2 * fade - run.lo)
          : Math.min(leaveX, outEnd.lo - 2 * fade - run.hi)
      const anim = play(out, [{ opacity: shown, transform: 'none' }, { opacity: shown, transform: `translateX(${travel}px)` }])
      const own = new Set<Animation>([anim, ...outPortal.getAnimations()])
      this._anims = this._anims.filter((x) => !own.has(x))
      this._leaving.add(outPortal)
      anim.onfinish = () => {
        outPortal.remove()
        this._leaving.delete(outPortal)
      }
    } else {
      play(
        out,
        [
          { opacity: shown, transform: 'none', offset: 0 },
          { opacity: 0, offset: 0.5 },
          { opacity: 0, transform: `translateX(${leaveX}px)`, offset: 1 },
        ],
        () => (outPortal ?? out).remove(),
      )
    }
    const inStart = this._lineEdges(items, b, 'a') ?? this._lineEdges(items, b, 'b')
    const inPortal = this._portal(items, b, gutterPx, play)
    const into = this._pin(entering, b, gutterPx, inPortal ?? this._clip)
    this._inFlight.set(el, { out, into })
    if (inPortal && inStart) {
      const run = this._withCopy(this._runBounds(el, items, 'b') ?? { lo: b.left, hi: b.left + b.width }, into)
      const from =
        (enterX || -onward) < 0
          ? Math.min(enterX, inStart.lo - 2 * fade - run.hi)
          : Math.max(enterX, inStart.hi + 2 * fade - run.lo)
      play(into, [{ transform: `translateX(${from}px)` }, { transform: 'none' }], done(inPortal))
    } else {
      play(
        into,
        [
          { opacity: 0, transform: `translateX(${enterX}px)`, offset: 0 },
          { opacity: 0, offset: 0.45 },
          { opacity: 1, transform: 'none', offset: 1 },
        ],
        done(inPortal ?? into),
      )
    }
  }

  private _playWords(play: Play, travel: Lines) {
    const { _first: first, _last: last, _wordEls: words, _lo: lo } = this
    const { wrapped } = travel
    for (let i = 0; i < first.length; i++) {
      const word = words[lo + i]
      const a = first[i]
      const b = last[i]
      if (!word || !a || !b) continue

      if (!wrapped[i] && !this._crossing(word, a)) {
        const dx = a.left - b.left
        const shown = this._fromShown.get(word)
        if (shown !== undefined && shown < 0.99) play(word, [{ opacity: shown }, { opacity: 1 }])
        if (Math.abs(dx) < STILL_PX) continue
        word.style.transform = `translateX(${dx}px)`
        this._touched.push(word)
        play(word, [{ transform: `translateX(${dx}px)` }, { transform: 'none' }], () => {
          word.style.transform = ''
        })
        continue
      }

      this._handOff(word, copyOf(word), a, copyOf(word), b, play, travel)
    }
  }
}

if (BROWSER && !customElements.get('scritto-flow')) {
  customElements.define('scritto-flow', ScrittoFlow)
}

declare global {
  interface HTMLElementTagNameMap {
    'scritto-flow': ScrittoFlow
  }
}

export { ScrittoFlow }
