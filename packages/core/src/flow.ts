import {
  BROWSER,
  ServerSafeHTMLElement,
  createEl,
  easeAt,
  inkWords,
  onClock,
  onLines,
  shrinkEase,
  visibleClip,
  type InkWord,
} from './helpers'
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
  _rollCopies?: (glyphs: Rolling[], isOut: boolean, onDone?: () => void) => number
}
type Box = { left: number; top: number; width: number; height: number }
type Seen = { ink: Node[]; at: Box }
type Travel = Map<number, number[]>
type Cut = { lo: number; hi: number }
type Ink = { a?: Box; b?: Box; cut?: Cut }
type Item = Ink & { el: HTMLElement; a: Box; b: Box; moved: boolean }
type Rolling = { el: HTMLElement; offset: number; by: number }
type Word = InkWord & { cut?: Cut }
/** What a value showed before a change: its words, the glyphs they were, and whether it stood on one line. */
type Before = { words: Word[]; glyphs: Element[]; split: boolean }
/** What a line of a flow holds where a value wraps: a word, a whole value, one word of one that wraps, or a copy still leaving. */
type Part = Ink & {
  el?: HTMLElement
  host?: FlowHost
  from?: Word
  to?: Word
  shown?: number
  out?: () => HTMLElement
  into?: () => HTMLElement
}
type Kept = Part & { a: Box; b: Box }
/** The parts that stay on a line, those leaving it and those arriving on it. */
type Line = { box: Box; keep: Kept[]; a: Part[]; b: Part[] }
type Track = { a: Cut; b: Cut }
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

const level = (x: Box, y: Box) => Math.abs(x.top - y.top) < Math.min(x.height, y.height) * 0.5
const midOf = (box: Box) => box.left + box.width / 2
const edgesOf = (box: Box, by = 0): Cut => ({ lo: box.left + by, hi: box.left + box.width + by })
const spanOf = (boxes: (Box | undefined)[]): Cut | null => {
  const seen = boxes.filter((box) => box !== undefined).map((box) => edgesOf(box))
  return seen.length ? { lo: Math.min(...seen.map((e) => e.lo)), hi: Math.max(...seen.map((e) => e.hi)) } : null
}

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

/** Text a flow leaves alone: values and words it already holds, its own ghosts, and elements an HTML span would break. */
const SEALED = 'scritto-text,[data-word],[data-wrap-clip],svg,math,script,style,textarea'

const wordify = (root: HTMLElement) => {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const nodes: Text[] = []
  while (walker.nextNode()) {
    if (walker.currentNode instanceof Text) nodes.push(walker.currentNode)
  }
  for (const node of nodes) {
    const sealed = node.parentElement?.closest(SEALED)
    if (sealed && root.contains(sealed)) continue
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
  private _fromCut = new Map<HTMLElement, Cut>()
  private _inFlight = new Map<HTMLElement, { out: HTMLElement; into: HTMLElement }>()
  private _last: Box[] = []
  private _before = new Map<FlowHost, Before>()
  private _toWords = new Map<FlowHost, Word[]>()
  // Values played word by word, and the copies standing in for them.
  private _split = new Set<FlowHost>()
  private _copies = new Map<FlowHost, { ghost: HTMLElement; at: number }[]>()
  private _fromExits = new Map<HTMLElement, DOMRect>()
  private _until = 0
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
  private _clipH = 0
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
    this._rtl = getComputedStyle(this).direction === 'rtl'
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
    this._clipH = this._clip.getBoundingClientRect().height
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
    this._before.clear()
    this._fromExits.clear()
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
      this._readWords(host, ghost)
    }
  }

  private _readWords(host: FlowHost, ghost: HTMLElement | null) {
    if (!host.shadowRoot) return
    const copies = this._copies.get(host)?.sort((x, y) => x.at - y.at)
    const words = (copies ?? [{ ghost: ghost ?? host, at: 0 }]).flatMap((copy) =>
      inkWords(copy.ghost.shadowRoot!, this._rtl, true).map((word) => ({
        ...word,
        at: word.at + copy.at,
        box: this._within(word.box),
        cut: this._cutOf(copy.ghost),
      })),
    )
    const split = !!copies || host.getClientRects().length > 1 || onLines(words)
    this._before.set(host, { words, glyphs: [...host.shadowRoot.querySelectorAll('.section .char')], split })
    for (const group of host._exitGroups?.() ?? []) {
      if (getComputedStyle(group).visibility !== 'hidden') this._fromExits.set(group, group.getBoundingClientRect())
    }
  }

  private _within(box: Box): Box {
    const { left, top } = this.getBoundingClientRect()
    return { ...box, left: box.left - left - this._insetX, top: box.top - top - this._insetY }
  }

  private _noteGhost(el: HTMLElement, ghost: HTMLElement) {
    this._fromShown.set(el, parseFloat(getComputedStyle(ghost).opacity) || 0)
    const cut = this._cutOf(ghost)
    if (cut) this._fromCut.set(el, cut)
  }

  private _cutOf(ghost: HTMLElement): Cut | undefined {
    const portal = ghost.parentElement
    if (!portal?.hasAttribute('data-wrap-portal')) return undefined
    const css = getComputedStyle(portal)
    const gutterPx = this._gutterPx()
    const lo = parseFloat(css.getPropertyValue(PORTAL_START)) - gutterPx
    const hi = parseFloat(css.getPropertyValue(PORTAL_END)) - gutterPx
    return Number.isFinite(lo) && Number.isFinite(hi) ? { lo, hi } : undefined
  }

  // Shown whole, a ghost still crossing its portal would bring back what the portal hid.
  private _crossing(cut: Cut | undefined, box: Box) {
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
    this._toWords.clear()
    this._split.clear()
    for (const host of this._pending) {
      const box = this._boxOf(host)
      const before = this._before.get(host)
      if (before && host.shadowRoot) {
        const words = inkWords(host.shadowRoot, this._rtl).map((word) => ({ ...word, box: this._within(word.box) }))
        this._toWords.set(host, words)
        if (before.split || host.getClientRects().length > 1 || onLines(words)) this._split.add(host)
      }
      const reach = host._finalReach?.() ?? 0
      if (reach > box.width) {
        if (this._rtl) box.left -= reach - box.width
        box.width = reach
      }
      this._toBox.set(host, box)
      if (this._fromInk.has(host)) this._toAt.set(host, this._lineBoxOf(host))
    }
    if (!this._split.size) return true
    // Pinning an inline value beside one that wraps can break their lines somewhere else, so it goes word by word too.
    for (const host of this._toWords.keys()) {
      if (getComputedStyle(host).display === 'inline' && !this._changesLine(host)) this._split.add(host)
    }
    return true
  }

  private _changesLine(host: FlowHost) {
    const from = this._fromBox.get(host)
    const to = this._toBox.get(host)
    return !!from && !!to && !level(from, to)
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
    this._copies.clear()
    this._heightTo = 0
    // At rest the clip keeps its band: portals only stand in for it while they run.
    this._clip.style.maskImage = CLIP_MASK
    // Back to the band's own box: an empty value would drop its bottom and fold it to nothing.
    this._clip.style.bottom = '0'
    this._clip.style.height = ''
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
    this._until = duration
    const clipped = this._playHosts(hosts, play, travel)
    this._playWords(play, travel)
    if (this._split.size) this._playLines(hosts, play, travel)
    if (!this._anims.length && !clipped) return
    this._settleTimer = setTimeout(this._settle, this._until + SETTLE_SLACK, gen)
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
    this._clip.style.height = `${Math.max(from - borders, to - borders, this._clipH)}px`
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
      if (this._split.size && (this._split.has(host) || this._changesLine(host))) continue
      const fromW = this._fromBox.get(host)?.width ?? 0
      const toW = this._toBox.get(host)?.width ?? 0
      // On an end-aligned line a value opens and closes from its start, so its ink holds to the end edge.
      const atEnd = this._atEnd && Math.abs(toW - fromW) >= 0.5
      if (!atEnd && this._armBand(host)) clipped = true
      this._slideHost(host, play, travel)
      this._pinWidth(host, play, atEnd)
      this._openBand(host, play)
      host._paceEnters?.(this._duration, fromW, toW, atEnd)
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
    if (!level(from, to) || this._crossing(this._fromCut.get(host), from)) {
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
    const { display, left } = getComputedStyle(host)
    // No width to pin, so it stays inline, which a transform never moves; as an inline-block it could break a line elsewhere.
    if (display === 'inline' && Math.abs(to.width - from.width) < 0.5) {
      const at = parseFloat(left) || 0
      play(host, [{ left: `${at + shift}px` }, { left: `${at}px` }])
      return
    }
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
    if (Math.abs(toW - fromW) < 0.5) return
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
      const el = words[lo + i]
      items.push({ el, a: first[i], b: last[i], moved: wrapped[i], cut: this._fromCut.get(el) })
      if (wrapped[i]) continue
      const dx = first[i].left - last[i].left
      note(arriving, Math.round(last[i].top), dx)
      note(departing, Math.round(first[i].top), dx)
    }
    for (const host of hosts) {
      const a = this._fromBox.get(host)
      const b = this._toBox.get(host)
      if (!a || !b) continue
      items.push({ el: host, a, b, moved: !level(a, b), cut: this._fromCut.get(host) })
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

  private _lineEdges(items: Ink[], box: Box, read: 'a' | 'b') {
    let lo = Infinity
    let hi = -Infinity
    for (const item of items) {
      const x = item[read]
      if (!x || !sameLine(x, box)) continue
      const cut = read === 'a' ? item.cut : undefined
      lo = Math.min(lo, cut ? Math.max(x.left, cut.lo) : x.left)
      hi = Math.max(hi, cut ? Math.min(x.left + x.width, cut.hi) : x.left + x.width)
    }
    return lo <= hi ? { lo, hi } : null
  }

  /** Each line keeps its own edges, centred or not, so a ghost's portal is its line's edges, travelling on the shared pace. */
  private _portal(items: Ink[], box: Box, gutterPx: number, play: Play) {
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
    const edges = (e: Cut) => ({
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
    let outX = leaveX
    if (outPortal && outEnd) {
      const run = this._runBounds(el, items, 'a') ?? edgesOf(a)
      outX =
        (leaveX || onward) > 0
          ? Math.max(leaveX, outEnd.hi + 2 * fade - run.lo)
          : Math.min(leaveX, outEnd.lo - 2 * fade - run.hi)
    }
    this._sendOut(out, outPortal, outX, shown, play)
    const inStart = this._lineEdges(items, b, 'a') ?? this._lineEdges(items, b, 'b')
    const inPortal = this._portal(items, b, gutterPx, play)
    const into = this._pin(entering, b, gutterPx, inPortal ?? this._clip)
    this._inFlight.set(el, { out, into })
    let inX = enterX
    if (inPortal && inStart) {
      const run = this._runBounds(el, items, 'b') ?? edgesOf(b)
      inX =
        (enterX || -onward) < 0
          ? Math.min(enterX, inStart.lo - 2 * fade - run.hi)
          : Math.max(enterX, inStart.hi + 2 * fade - run.lo)
    }
    this._bringIn(into, inPortal, inX, play, done(inPortal ?? into))
  }

  private _sendOut(out: HTMLElement, portal: HTMLElement | null, x: number, shown: number, play: Play) {
    if (!portal) {
      play(
        out,
        [
          { opacity: shown, transform: 'none', offset: 0 },
          { opacity: 0, offset: 0.5 },
          { opacity: 0, transform: `translateX(${x}px)`, offset: 1 },
        ],
        () => out.remove(),
      )
      return
    }
    const anim = play(out, [{ opacity: shown, transform: 'none' }, { opacity: shown, transform: `translateX(${x}px)` }])
    this._outlive(portal, anim, ...portal.getAnimations())
    anim.onfinish = () => this._dismiss(portal)
  }

  private _dismiss(el: Element) {
    el.remove()
    this._leaving.delete(el)
  }

  private _outlive(el: Element, ...anims: Animation[]) {
    const own = new Set(anims)
    this._anims = this._anims.filter((x) => !own.has(x))
    this._leaving.add(el)
  }

  private _bringIn(into: HTMLElement, portal: HTMLElement | null, x: number, play: Play, done?: () => void) {
    play(
      into,
      portal
        ? [{ transform: `translateX(${x}px)` }, { transform: 'none' }]
        : [
            { opacity: 0, transform: `translateX(${x}px)`, offset: 0 },
            { opacity: 0, offset: 0.45 },
            { opacity: 1, transform: 'none', offset: 1 },
          ],
      done,
    )
  }

  /** One word of a value on its own, as a change caught it. */
  private _wordGhost(host: FlowHost, word: Word) {
    const section = createEl('span', 'section')
    const inner = createEl('span', 'word')
    word.glyphs.forEach((glyph, i) => {
      const copy = createEl('span', 'char', glyph.textContent ?? '')
      Object.assign(copy.style, word.paint[i])
      inner.append(copy)
    })
    section.append(inner)
    return host._ghostOf?.([section]) ?? section
  }

  private _partsOf(hosts: FlowHost[], items: Item[]) {
    const parts: Part[] = []
    for (const item of items) {
      const { el, a, b } = item
      const part: Part = { ...item, shown: this._fromShown.get(el), out: () => copyOf(el), into: () => copyOf(el) }
      if (isFlowHost(el)) {
        const seen = this._fromInk.get(el)
        const at = this._toAt.get(el)
        if (this._split.has(el) || !seen || !at) continue
        part.a = { ...seen.at, width: a.width }
        part.b = { ...at, width: b.width }
        part.out = () => el._ghostOf!(seen.ink)
        part.into = () => el._ghostOf!(el._snapshot!())
      }
      parts.push(part)
    }
    for (const host of hosts) {
      if (!this._split.has(host)) continue
      const from = this._before.get(host)?.words ?? []
      const to = this._toWords.get(host) ?? []
      const most = Math.min(from.length, to.length)
      let lead = 0
      while (lead < most && from[lead].text === to[lead].text) lead++
      let trail = 0
      while (trail < most - lead && from[from.length - 1 - trail].text === to[to.length - 1 - trail].text) trail++
      const add = (was?: Word, now?: Word) =>
        parts.push({
          host,
          from: was,
          to: now,
          a: was?.box,
          b: now?.box,
          cut: was?.cut,
          out: was && (() => this._wordGhost(host, was)),
          into: now && (() => this._wordGhost(host, now)),
        })
      to.forEach((word, i) => {
        const after = to.length - i
        add(i < lead ? from[i] : after <= trail ? from[from.length - after] : undefined, word)
      })
      for (const word of from.slice(lead, from.length - trail)) add(word)
    }
    // Copies an earlier change sent out share their line with this one's, so they finish on its clock and by its end.
    for (const portal of [...this._leaving]) {
      const ghost = portal.firstElementChild
      if (!portal.hasAttribute('data-wrap-portal') || !(ghost instanceof HTMLElement)) continue
      const shown = parseFloat(getComputedStyle(ghost).opacity)
      parts.push({ a: this._boxOf(ghost), cut: this._cutOf(ghost), shown, out: () => ghost })
      for (const anim of ghost.getAnimations()) anim.cancel()
      this._leaving.delete(portal)
      portal.remove()
    }
    return parts
  }

  /**
   * A value that does not fit on one line has no box to pin or slide, so its words take their places on each line beside
   * the flow's own. A line's old run leaves by one end as its new one enters from the other, on one clock: they never
   * meet. Where a word that stays is in the way, what changed rolls in place.
   */
  private _playLines(hosts: FlowHost[], play: Play, { lineH, items }: Lines) {
    const parts = this._partsOf(hosts, items)
    for (const host of this._split) {
      host.style.visibility = 'hidden'
      this._touched.push(host)
      this._copies.set(host, [])
      host.removeAttribute('data-shrink-clip')
      // Ink from a roll cut short was never part of the new layout: it fades out where it was.
      for (const group of host._exitGroups?.() ?? []) {
        const was = this._fromExits.get(group)
        if (!was) continue
        group.style.translate = 'none'
        const now = group.getBoundingClientRect()
        group.style.translate = `${was.left - now.left}px ${was.top - now.top}px`
        group.style.visibility = 'visible'
      }
    }
    const bottom = (read: 'a' | 'b') =>
      Math.max(...parts.map(({ el, host, [read]: box }) => ((el || host) && box ? box.top + box.height : 0)))
    const down = bottom('b') - bottom('a') > -lineH * 0.5
    const lines: Line[] = []
    const lineAt = (box: Box) => {
      let line = lines.find((each) => sameLine(each.box, box))
      if (!line) lines.push((line = { box, keep: [], a: [], b: [] }))
      return line
    }
    for (const part of parts) {
      const { a, b } = part
      if (a && b && level(a, b)) lineAt(b).keep.push({ ...part, a, b })
      else {
        if (a) lineAt(a).a.push(part)
        if (b) lineAt(b).b.push(part)
      }
    }
    for (const line of lines) this._playLine(line, parts, down === this._rtl ? -1 : 1, play)
  }

  private _playLine(line: Line, parts: Part[], onward: number, play: Play) {
    const { keep } = line
    const gutterPx = this._gutterPx()
    const fade = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
    const usual = { a: onward, b: -onward }
    // The end of the line a part can reach without crossing a word that stays; none when they are on both sides.
    const sideOf = (part: Part, read: 'a' | 'b') => {
      const right = keep.some((kept) => midOf(kept[read]) > midOf(part[read]!))
      const left = keep.some((kept) => midOf(kept[read]) <= midOf(part[read]!))
      return left && right ? 0 : left ? 1 : right ? -1 : usual[read]
    }
    const carried = (part: Part) => !!part.a && !!part.b
    const rolls = (part: Part, read: 'a' | 'b') => {
      if (!keep.length || carried(part)) return false
      const side = sideOf(part, read)
      const beside = (by: 'a' | 'b') => line[by].filter((other) => sideOf(other, by) === side)
      const facing = beside(read === 'a' ? 'b' : 'a')
      if (!side) return true
      if (!part.host) return facing.some(carried)
      return facing.length > 0 || (side !== usual[read] && !beside(read).some(carried))
    }
    const tracks: Track[] = keep.map(({ a, b }) => ({ a: edgesOf(a), b: edgesOf(b) }))
    const was = spanOf([...keep, ...line.a].map((part) => part.a))
    const will = spanOf([...keep, ...line.b].map((part) => part.b))

    for (const { host, from, to, a, b, cut, into } of keep) {
      if (!host || !from || !to || !into) continue
      const portal = this._crossing(cut, a) ? this._portal(parts, b, gutterPx, play) : null
      const ghost = this._pin(into(), b, gutterPx, portal ?? this._clip)
      this._copies.get(host)?.push({ ghost, at: to.at })
      play(ghost, [{ transform: `translateX(${a.left - b.left}px)` }, { transform: 'none' }])
      this._glyphsIn(ghost).forEach((glyph, i) => {
        if (from.paint[i]) play(glyph, [{ ...from.paint[i] }, { opacity: '1', transform: 'none', filter: 'none' }])
      })
    }

    for (const read of ['a', 'b'] as const) {
      const sliding = line[read].filter((part) => !rolls(part, read))
      const edges = read === 'a' ? (will ?? was) : (was ?? will)
      for (const side of [-1, 1]) {
        const run = sliding.filter((part) => (sideOf(part, read) || usual[read]) === side)
        const bounds = spanOf(run.map((part) => part[read]))
        if (!bounds || !edges) continue
        const x = side > 0 ? edges.hi + 2 * fade - bounds.lo : edges.lo - 2 * fade - bounds.hi
        const there = { lo: bounds.lo + x, hi: bounds.hi + x }
        tracks.push(read === 'a' ? { a: bounds, b: there } : { a: there, b: bounds })
        for (const { el, host, to, shown = 1, out, into, [read]: at } of run) {
          const ghost = read === 'a' ? out?.() : into?.()
          if (!at || !ghost) continue
          const portal = this._portal(parts, at, gutterPx, play)
          this._pin(ghost, at, gutterPx, portal ?? this._clip)
          if (read === 'a') this._sendOut(ghost, portal, x, shown, play)
          else this._bringIn(ghost, portal, x, play)
          if (host && to && read === 'b') this._copies.get(host)?.push({ ghost, at: to.at })
          if (!el) continue
          el.style.visibility = 'hidden'
          this._touched.push(el)
          const flight = this._inFlight.get(el) ?? { out: ghost, into: ghost }
          this._inFlight.set(el, { ...flight, [read === 'a' ? 'out' : 'into']: ghost })
        }
      }
    }
    const rolling = (read: 'a' | 'b') => line[read].filter((part) => rolls(part, read))
    this._rollLine(parts, keep, rolling('a'), rolling('b'), tracks, play)
  }

  private _glyphsIn(ghost: HTMLElement) {
    return [...(ghost.shadowRoot?.querySelectorAll<HTMLElement>('.char') ?? [])]
  }

  /** Words swapped where they stand: they ride with the word before them, and give way to whatever crosses their place. */
  private _rollLine(parts: Part[], keep: Kept[], out: Part[], into: Part[], tracks: Track[], play: Play) {
    const line = out[0]?.a ?? into[0]?.b
    if (!line) return
    const gutterPx = this._gutterPx()
    const was = this._lineEdges(parts, line, 'a') ?? this._lineEdges(parts, line, 'b')
    const will = this._lineEdges(parts, line, 'b') ?? was
    const [start, end] = this._rtl ? (['hi', 'lo'] as const) : (['lo', 'hi'] as const)
    const rideOf = (at: Box, read: 'a' | 'b') => {
      const before = keep.filter((kept) => midOf(kept[read]) > midOf(at) === this._rtl)
      const gap = (kept: Kept) => Math.abs(midOf(kept[read]) - midOf(at))
      const held = before.sort((x, y) => gap(x) - gap(y))[0]
      if (held) return edgesOf(held.b)[end] - edgesOf(held.a)[end]
      return was && will ? will[start] - was[start] : 0
    }
    type Copy = { glyph: HTMLElement; paint: InkWord['paint'][number]; node: Element; index: number; at: Box; ride: number; host: FlowHost }
    const gone = new Map<FlowHost, HTMLElement[]>()
    const copies = (list: Part[], read: 'a' | 'b') =>
      list.flatMap((part): Copy[] => {
        const { host, shown = 1, [read]: at } = part
        const word = read === 'a' ? part.from : part.to
        const ghost = read === 'a' ? part.out?.() : part.into?.()
        if (!ghost || !at) return []
        // Out of its portal, a copy caught halfway through one would bring back what the portal hid.
        const portal = read === 'a' && this._crossing(part.cut, at) ? this._portal(parts, at, gutterPx, play) : null
        this._pin(ghost, at, gutterPx, portal ?? this._clip)
        const top = portal ?? ghost
        if (!host || !word) {
          // A copy already on its way out, with nowhere left to go.
          const anim = play(ghost, [{ opacity: shown }, { opacity: 0, offset: 0.25 }, { opacity: 0 }])
          this._outlive(top, anim, ...(portal?.getAnimations() ?? []))
          anim.onfinish = () => this._dismiss(top)
          return []
        }
        const ride = rideOf(at, read)
        const [first, last] = read === 'a' ? [0, ride] : [-ride, 0]
        const anim = play(ghost, [{ transform: `translateX(${first}px)` }, { transform: `translateX(${last}px)` }])
        if (read === 'a') {
          this._outlive(top, anim, ...(portal?.getAnimations() ?? []))
          gone.set(host, [...(gone.get(host) ?? []), top])
        } else this._copies.get(host)?.push({ ghost, at: word.at })
        // Their widths laid end to end: WebKit reports a fresh right-to-left run as if it ran the other way.
        let edge = this._rtl ? at.left + at.width : at.left
        return this._glyphsIn(ghost).map((glyph, i) => {
          const { width } = glyph.getBoundingClientRect()
          const left = this._rtl ? edge - width : edge
          edge = this._rtl ? left : left + width
          return { glyph, paint: word.paint[i], node: word.glyphs[i], index: word.at + i, at: { ...at, left, width }, ride, host }
        })
      })
    const olds = copies(out, 'a')
    const news = copies(into, 'b')
    // Nor may arriving ink show past the column, or past its line's ends while the word it rides with is still behind one.
    const { width } = this.getBoundingClientRect()
    const column = { lo: 0, hi: width }
    const masked = keep.some(({ cut, a }) => this._crossing(cut, a))
    const [from, to] = masked && was && will ? [was, will] : [column, column]
    const walls: Track[] = [
      { a: { lo: from.lo - width, hi: from.lo }, b: { lo: to.lo - width, hi: to.lo } },
      { a: { lo: from.hi, hi: from.hi + width }, b: { lo: to.hi, hi: to.hi + width } },
    ]

    // The moment a glyph's place is taken by something crossing it, or is clear of everything that crossed it.
    const clash = (a: Cut, b: Cut, leaving: boolean) => {
      let when = leaving ? Infinity : 0
      for (const track of leaving ? tracks : [...tracks, ...walls]) {
        const [from, mine] = leaving ? [track.a, a] : [track.b, b]
        const after = from.lo + from.hi > mine.lo + mine.hi
        const gap0 = after ? track.a.lo - a.hi : a.lo - track.a.hi
        const gap1 = after ? track.b.lo - b.hi : b.lo - track.b.hi
        const free = Math.max(leaving ? gap0 : gap1, 0)
        const shut = leaving ? gap1 : gap0
        if (shut >= -0.5) continue
        const p = free / (free - shut)
        const ms = easeAt(shrinkEase, leaving ? p : 1 - p) * this._duration
        when = leaving ? Math.min(when, ms) : Math.max(when, ms)
      }
      return when
    }

    // A glyph the roll keeps in its place is one glyph, as it is on a line the value has to itself.
    const kept = new Set<Copy>()
    for (const now of news) {
      const index = this._before.get(now.host)?.glyphs.indexOf(now.node)
      const old = olds.find((copy) => copy.host === now.host && copy.index === index)
      const dx = old ? old.at.left - now.at.left + now.ride : Infinity
      if (!old || Math.abs(dx) > now.at.width * 0.5) continue
      kept.add(now).add(old)
      old.glyph.style.visibility = 'hidden'
      play(now.glyph, [
        { opacity: old.paint?.opacity ?? '1', transform: `translateX(${dx}px)` },
        { opacity: '1', transform: 'none' },
      ])
    }
    const roll = (host: FlowHost, list: Copy[], leaving: boolean, done?: () => void) => {
      const glyphs = list.filter((copy) => copy.host === host && !kept.has(copy))
      if (!glyphs.length) return done?.()
      const rolling = glyphs.map(({ glyph: el, at, ride }) => ({
        el,
        offset: this._rtl ? -edgesOf(at).hi : at.left,
        by: clash(edgesOf(at, leaving ? 0 : -ride), edgesOf(at, leaving ? ride : 0), leaving),
      }))
      this._until = Math.max(this._until, host._rollCopies?.(rolling, leaving, done) ?? 0)
    }
    for (const host of this._split) {
      roll(host, olds, true, () => gone.get(host)?.forEach((top) => this._dismiss(top)))
      roll(host, news, false)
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

      if (!wrapped[i] && !this._crossing(this._fromCut.get(word), a)) {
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

      if (wrapped[i] && this._split.size) continue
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
