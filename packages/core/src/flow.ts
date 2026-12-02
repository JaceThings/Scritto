import { BROWSER, ServerSafeHTMLElement, onClock, visibleClip } from './helpers'
import { FLOW_FADE_VAR, FLOW_SLACK_VAR, GHOST_TYPE, SHRINK_EASING, WIDTH_ANIM, edgeFadePx, edgeSlackPx } from './const'
import type { Transition } from './types'

/**
 * `before` comes ahead of anything being read, `commit` once the new values are
 * laid out and before any of them is measured, which is where a page changes the
 * layout around them, and `after` once each host has planned its roll.
 */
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
  _paceEnters?: (duration: number, fromW: number, toW: number) => void
  _fadeFrom?: (opacity: number, duration: number) => void
  _retime?: (easing: string, duration: number) => void
  _inkReach?: () => number
  _exitsFresh?: () => boolean
  _finalReach?: () => number
  _readBand?: () => void
  _holdBand?: () => void
}
type Box = { left: number; top: number; width: number; height: number }
/** A host as it read before the change: its ink, and the line box that ink starts on. */
type Seen = { ink: Node[]; at: Box }
/** How far the words keeping each line travel, by the line's top. */
type Travel = Map<number, number[]>
/** Everything the two reads placed, words and hosts, in reading order. */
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

/**
 * A line that re-centres by a fraction of a pixel still moves: left unslid, it
 * jumps that fraction the moment the value changes.
 */
const STILL_PX = 0.01

/** Roughly a word space, so a ghost never fades on top of its old neighbour. */
const GAP = 6

/** Samples of the pace a flow takes when a widening host's ink sets it. */

/** So the teardown backstop lands after the last frame, not on it. */
const SETTLE_SLACK = 50

// Fades in the gutters past the text: more than a 16px stage padding is clipped.
const GUTTER = '1rem'
const CLIP_STYLE = `position:absolute;top:0;bottom:0;left:-${GUTTER};right:-${GUTTER};overflow:hidden;pointer-events:none;mask-image:linear-gradient(90deg,transparent,#000 ${GUTTER},#000 calc(100% - ${GUTTER}),transparent)`

// The line's own edges, soft by a gutter past them: whatever crosses one has left that line.
const PORTAL_STYLE = `position:absolute;inset:0;pointer-events:none;mask-image:linear-gradient(90deg,transparent calc(var(${PORTAL_START}) - ${GUTTER}),#000 var(${PORTAL_START}),#000 var(${PORTAL_END}),transparent calc(var(${PORTAL_END}) + ${GUTTER}))`

// The first fragment, not the union: a value that wrapped spans the whole column,
// and comparing that against the single line it becomes reads as the host jumping
// a line's indent sideways.
const boxOf = (el: HTMLElement, origin: DOMRect, insetX: number, insetY: number): Box => {
  const rect = el.getClientRects()[0] ?? el.getBoundingClientRect()
  return {
    left: rect.left - origin.left - insetX,
    top: rect.top - origin.top - insetY,
    width: rect.width,
    height: rect.height,
  }
}

/** A word's own styles are its place in the line, which a ghost does not have; its type it keeps. */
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
    // Not `parts.length < 2`: a lone token has no whitespace to split on, and
    // left bare it jumps to its new place while every word around it slides.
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
  /** How far each band's ramp had opened when the change came, so an interrupted one carries on from there. */
  private _fromFade = new Map<FlowHost, number>()
  private _hosts = new Set<FlowHost>()
  private _wordEls: HTMLElement[] = []
  private _insetX = 0
  private _insetY = 0
  private _rtl = false
  private _pending = new Set<FlowHost>()
  /** Values pending only because one beside them changed. */
  private _relayed = new Set<FlowHost>()
  private _duration = 0
  /** How opaque the ghost of each relayed element was where the change caught it. */
  private _fromShown = new Map<HTMLElement, number>()
  /** How much of each relayed element's ghost its portal still showed. */
  private _fromCut = new Map<HTMLElement, { lo: number; hi: number }>()
  /** The two copies a relay is carrying for each element, while they fly. */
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
      // A value that did not change still sits in a line that may re-centre or
      // re-wrap around the one that did, and left out it would jump there.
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
    // The ramp's animation went with the rest; hold it where it had opened.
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
    const visibleBottom = Math.min(flow.bottom, clip.bottom)
    if (visibleBottom <= visibleTop) return [0, 0] as const
    const lo = lowerBound(words, visibleTop - flow.top)
    const hi = lowerBound(words, visibleBottom - flow.top)
    return [lo, Math.max(lo, hi)] as const
  }

  private _measureSlice(lo: number, hi: number) {
    const words = this._wordEls
    // Not viewport: the two reads straddle a layout change, and a scroll between
    // them would look like every word changing line.
    const origin = this.getBoundingClientRect()
    const out = new Array<Box>(Math.max(0, hi - lo))
    for (let i = lo; i < hi; i++) out[i - lo] = boxOf(words[i], origin, this._insetX, this._insetY)
    return out
  }

  _prepareReads() {
    if (!this._pending.size) return
    // A value only relayed moves for what moved around it, which matters only
    // where it can be seen; anywhere else it lands like the words out there.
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
      // A host still being relayed is hidden behind its ghosts, and what was
      // painted is whichever of them showed: its own box sits a fraction off.
      const ghost = this._paintedGhost(host)
      if (ghost) this._noteGhost(host, ghost)
      const box = this._boxOf(ghost ?? host)
      // A box still pinned from a roll in flight carries the band's slack past
      // its ink, and counting it again would throw the band that far out.
      const slack = ghost ? 0 : parseFloat(host.style.getPropertyValue(FLOW_SLACK_VAR)) || 0
      if (slack) {
        // Arriving glyphs wait for the box, so the box is what was laid out.
        const width = box.width - slack
        if (this._rtl) box.left += box.width - width
        box.width = width
      }
      this._fromBox.set(host, box)
      if (host.getAttribute('data-shrink-clip') === '') {
        this._fromFade.set(host, parseFloat(getComputedStyle(host).getPropertyValue(FLOW_FADE_VAR)) || 0)
        host._readBand?.()
      }
      // Taken now: by the time the flow knows the host changed line, its old
      // value is gone.
      const ink = host._snapshot?.()
      if (ink) this._fromInk.set(host, { ink, at: ghost ? this._boxOf(ghost) : this._lineBoxOf(host) })
    }
  }

  /** What a reader saw of an element in relay: how opaque its ghost was, and how much its portal showed. */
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

  /** The copy of an element in relay that a reader sees: the more opaque of the two. */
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
    this._toPad = this._padOf()
    this._toBox.clear()
    this._toAt.clear()
    for (const host of this._pending) {
      const box = this._boxOf(host)
      // A box pinned to the roll's own width would end inside the last glyph
      // where the final ink runs a fraction past it.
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

  /**
   * The gutters sit past the text, not past the box: a flow sized by its
   * padding would otherwise let a ghost travel far beyond the words before any
   * fade reached it. Either read's text counts, so nothing standing is cut.
   */
  private _fitClip() {
    // Portals already hold every ghost to its line, and a second band over
    // theirs would square their ramps into a hard edge.
    this._clip.style.maskImage = this._portals ? 'none' : ''
    const left = Math.min(this._fromPad.left, this._toPad.left)
    const right = Math.min(this._fromPad.right, this._toPad.right)
    this._clip.style.left = left ? `calc(${left}px - ${GUTTER})` : `-${GUTTER}`
    this._clip.style.right = right ? `calc(${right}px - ${GUTTER})` : `-${GUTTER}`
  }

  /** Where a ghost of the host has to sit for its glyphs to land on theirs. */
  private _lineBoxOf(host: FlowHost) {
    const start = host._lineStart?.()
    const box = this._boxOf(start ?? host)
    if (!start) return box
    return { ...box, left: this._boxOf(host).left }
  }

  // Not the measured slice: it moves with the scroll, so a word can fall outside
  // it and stay hidden for good.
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
    // Ghosts outlive the box's transition and the band is theirs, so the host
    // lifts it when the last of them has gone.
    host._clearBand?.()
  }

  private _drop() {
    this._inFlight.clear()
    clearTimeout(this._settleTimer)
    this._settleTimer = undefined
    for (const anim of this._anims) anim.cancel()
    this._anims.length = 0
    this._clip.replaceChildren()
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

  /** Backstop for ghosts whose own finish never fired. */
  private _settle = (gen: number) => {
    if (gen !== this._gen) return
    this._drop()
    this._resetWords()
  }

  _playMeasured() {
    const gen = this._gen
    const hosts = [...this._pending]
    this._pending.clear()
    // A roll staggers its glyphs past its own duration, leaving or arriving, so
    // this outlasts both: a change and its reverse then take the same time.
    let duration = 0
    for (const host of hosts) {
      duration = Math.max(duration, host.transition.duration + (host._tailMs?.() ?? 0))
    }
    this._duration = duration
    // The edge's ease, not the roll's spring, which would outrun the shrink, and
    // the same one both ways: a line opens exactly as fast as it closes.
    const easing = SHRINK_EASING
    // Duration too: a host's runs counter the slide this flow gives it, and two
    // tracks of one ease over different lengths drift apart mid-roll.
    for (const host of hosts) host._retime?.(easing, duration)
    const play: Play = (el, frames, done) => {
      const anim = onClock(el.animate(frames, { duration, easing, fill: 'forwards' }))
      this._run(anim, gen, done)
      return anim
    }

    this._portals = PORTAL_READY && getComputedStyle(this).textAlign === 'center'
    this._fitClip()
    const travel = this._lineTravel(hosts)
    const clipped = this._playHosts(hosts, play, travel)
    this._playWords(play, travel)
    if (!this._anims.length && !clipped) return
    this._settleTimer = setTimeout(this._settle, duration + SETTLE_SLACK, gen)
  }

  private _playHosts(hosts: FlowHost[], play: Play, travel: Lines) {
    let clipped = false
    for (const host of hosts) {
      const fromW = this._fromBox.get(host)?.width ?? 0
      const toW = this._toBox.get(host)?.width ?? 0
      const single = host.getClientRects().length < 2
      if (this._armBand(host)) clipped = true
      this._slideHost(host, play, travel)
      this._pinWidth(host, play)
      this._openBand(host, play)
      host._paceEnters?.(this._duration, single ? fromW : toW, toW)
    }
    return clipped
  }

  /** Only a shrink earns the mask, tested by reach so an interrupted grow counts too. */
  private _armBand(host: FlowHost) {
    const toW = this._toBox.get(host)?.width ?? 0
    // Ink that wrapped has no single edge to fade against, and a ramp measured on
    // one line's box masks the other line away entirely.
    if ((host._exitEndPx?.() ?? 0) <= toW + 0.5 || host._exitsWrapped?.()) return false
    const { _first: first, _last: last } = this
    const lineH = first[0]?.height || 1
    const disturbed =
      last.length > 0 &&
      first.some((a, i) => {
        const b = last[i]
        return !!b && (Math.abs(b.left - a.left) >= 0.5 || Math.abs(b.top - a.top) >= lineH * 0.5)
      })
    // Overlap, not equal tops: a word box is the line box, a host's only its glyphs.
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

  /** The box already sits where it ends up, but a line that re-centred slides in from where it was. */
  private _slideHost(host: FlowHost, play: Play, travel: Lines) {
    const from = this._fromBox.get(host)
    const to = this._toBox.get(host)
    if (!from || !to) return
    // A host that changed line does not fly there: it is handed off like a word.
    if (Math.abs(from.top - to.top) >= Math.min(from.height, to.height) * 0.5) {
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
   * The band ends on the next word, so its ramp lies over the last glyph: at
   * full width from the first frame it dims that glyph before anything moved.
   * It opens on the flow's pace from wherever it stood, nothing for a new band.
   */
  private _openBand(host: FlowHost, play: Play) {
    if (!FADE_READY || host.getAttribute('data-shrink-clip') !== '') return
    const fade = edgeFadePx(host)
    // Ink that has only now started leaving was painted whole a frame ago, and
    // it leaves from the band's own edge: a ramp already open there dims it.
    const opened = host._exitsFresh?.() ? 0 : Math.min(this._fromFade.get(host) ?? 0, fade)
    if (fade - opened < 0.05) return
    play(host, [{ [FLOW_FADE_VAR]: `${opened}px` }, { [FLOW_FADE_VAR]: `${fade}px` }])
  }

  private _pinWidth(host: FlowHost, play: Play) {
    const fromW = this._fromBox.get(host)?.width ?? 0
    const toW = this._toBox.get(host)?.width ?? 0
    // A value spanning lines has no single width to pin, and pinning one to the
    // width of a single line would reflow the paragraph under it.
    if (Math.abs(toW - fromW) < 0.5 || host.getClientRects().length > 1) return
    // Ink free to wrap takes a second line inside a box held narrower than
    // itself, and the block grows for the whole roll.
    host._holdWrap?.(true)
    host.style.display = 'inline-block'
    // The end margin takes the mask's slack back out of the layout.
    const slack = edgeSlackPx(host)
    host.style.setProperty(FLOW_SLACK_VAR, `${slack}px`)
    host.style.width = `${fromW + slack}px`
    host.style.marginInlineEnd = `${toW - fromW - slack}px`
    // The glyphs were placed against the final layout, so hold them there.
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
  }

  /** How far the words keeping each line travel, read off the two measurements. */
  private _lineTravel(hosts: FlowHost[]): Lines {
    const { _first: first, _last: last, _wordEls: words, _lo: lo } = this
    const lineH = first[0]?.height || 1
    const wrapped = first.map((a, i) => !!last[i] && Math.abs(last[i].top - a.top) >= lineH * 0.5)
    // A ghost held at a fixed offset sits still while its line moves under it,
    // so it travels with the line instead.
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

  /** How wide the unbroken run of things changing line with `el` is where it lands. */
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

  /**
   * How far a ghost travels: with the nearest thing keeping the line it is on,
   * by the edge that faces it, so the two never cross. A word beside a value
   * that changes width moves by that value's edge, not by the line as a whole.
   */
  private _travelOf(el: HTMLElement, items: Item[], entering: boolean, down: boolean) {
    const at = items.findIndex((item) => item.el === el)
    if (at < 0) return null
    const mine = entering ? items[at].b : items[at].a
    const box = (item: Item) => (entering ? item.b : item.a)
    // Arriving at the start of a line it follows what comes after it; at the
    // end, what comes before. Leaving is the mirror.
    const forward = entering === down
    for (const step of forward ? [1, -1] : [-1, 1]) {
      for (let i = at + step; i >= 0 && i < items.length; i += step) {
        const item = items[i]
        if (!sameLine(box(item), mine)) break
        if (item.moved) continue
        const { a, b } = item
        const after = step > 0
        // The facing edge: a start for what follows, an end for what precedes.
        const end = after === this._rtl
        return end ? a.left + a.width - (b.left + b.width) : a.left - b.left
      }
    }
    return null
  }

  /** The clip is wider than the flow by its gutter, and ghosts are placed in it. */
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

  /** Where the line through `box` starts and ends, in one of the two reads. */
  private _lineEdges(items: Item[], box: Box, read: 'a' | 'b') {
    let lo = Infinity
    let hi = -Infinity
    for (const item of items) {
      const x = item[read]
      if (!sameLine(x, box)) continue
      // A ghost half through its portal was painted only as far as the portal.
      const cut = read === 'a' ? this._fromCut.get(item.el) : undefined
      lo = Math.min(lo, cut ? Math.max(x.left, cut.lo) : x.left)
      hi = Math.max(hi, cut ? Math.min(x.left + x.width, cut.hi) : x.left + x.width)
    }
    return lo <= hi ? { lo, hi } : null
  }

  /**
   * In a centred flow every line re-centres on its own, so a ghost riding its
   * line runs far past where that line ends, and a band fitted to the column
   * cuts it in empty space while the words beside it stay whole. Its portal is
   * the line's own edges instead, travelling from where they stood to where
   * they land on the shared pace: a copy leaves through the end it rides
   * towards and arrives from behind the one it rides in from.
   */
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

  /**
   * A relay, not a dissolve: the old copy is gone by halfway and the new one
   * only starts after, so the thing is never two solid copies at once. Each
   * copy travels with what keeps its line beside it.
   */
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
    // By the nearest line, not an exact top: a host's line box and a word's can
    // round a pixel apart on the same line.
    const onLine = (by: Travel, top: number) => {
      for (const [line, dxs] of by) if (Math.abs(line - top) < lineH * 0.5) return dxs
      return undefined
    }
    const down = b.top > a.top
    const joins = onLine(arriving, b.top)
    const leaves = onLine(departing, a.top)
    const enterBy = this._travelOf(el, items, true, down)
    const leaveBy = this._travelOf(el, items, false, down)
    // Nothing kept either line, so there is no group to travel with: it goes by
    // the width of the run changing line with it, which still reads as leaving
    // the line rather than the page, and keeps the run together as it goes.
    const run = this._runWidth(el, items, b)
    const enterX = enterBy ?? (joins?.length ? median(joins) : down ? -run : run)
    const leaveX = leaveBy !== null ? -leaveBy : leaves?.length ? -median(leaves) : down ? GAP * 4 : -GAP * 4
    el.style.visibility = 'hidden'
    this._touched.push(el)

    const gutterPx = this._gutterPx()
    const outPortal = this._portal(items, a, gutterPx, play)
    const out = this._pin(leaving, a, gutterPx, outPortal ?? this._clip)
    play(
      out,
      [
        { opacity: this._fromShown.get(el) ?? 1, transform: 'none', offset: 0 },
        { opacity: 0, offset: 0.5 },
        { opacity: 0, transform: `translateX(${leaveX}px)`, offset: 1 },
      ],
      () => (outPortal ?? out).remove(),
    )
    const inPortal = this._portal(items, b, gutterPx, play)
    const into = this._pin(entering, b, gutterPx, inPortal ?? this._clip)
    this._inFlight.set(el, { out, into })
    play(
      into,
      [
        { opacity: 0, transform: `translateX(${enterX}px)`, offset: 0 },
        { opacity: 0, offset: 0.45 },
        { opacity: 1, transform: 'none', offset: 1 },
      ],
      () => {
        const node = inPortal ?? into
        node.remove()
        el.style.visibility = ''
        this._inFlight.delete(el)
      },
    )
  }

  /**
   * A word keeping its line slides along it. One changing line hands off between
   * two ghosts, since flying it diagonally drags the eye through unrelated text.
   */
  private _playWords(play: Play, travel: Lines) {
    const { _first: first, _last: last, _wordEls: words, _lo: lo } = this
    const { wrapped } = travel
    for (let i = 0; i < first.length; i++) {
      const word = words[lo + i]
      const a = first[i]
      const b = last[i]
      if (!word || !a || !b) continue

      if (!wrapped[i]) {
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
