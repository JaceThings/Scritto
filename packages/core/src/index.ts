import type { EdgeFade, ScrittoOptions, Transition, Trend, Value } from './types'
import {
  ServerSafeHTMLElement,
  createEl,
  createChar,
  releaseChar,
  BROWSER,
  flip,
  isReducedMotion,
  isOnscreen,
  boundsOf,
  diff,
  reconcileWords,
  clearAnimStyle,
  crossingFraction,
  easeAt,
  shrinkEase,
  clockNow,
  resetAnim,
  finishIdentityAnim,
  trendOf,
  inkWords,
  onLines,
  onClock,
  startClock,
  stopClock,
  type Char,
} from './helpers'
import {
  BOUNCE_TRANSITION,
  CONFIG,
  DEFAULT_TRANSITION,
  BLOCK_SLACK_EM,
  FLOW_FADE_VAR,
  FLOW_SLACK_VAR,
  SHRINK_EASING,
  SPACE,
  STYLES,
  WIDTH_ANIM,
  GHOST_TYPE,
  WIPE_FADE_VAR,
  WIPE_VAR,
  blockSlackPx,
  edgeFadePx,
  edgeSlackPx,
  fontPx,
} from './const'
import { ScrittoFlow, playFlows, prepareFlows, type ScrittoChangeDetail } from './flow'

let styleSheet: CSSStyleSheet
if (BROWSER) {
  styleSheet = new CSSStyleSheet()
  styleSheet.replaceSync(STYLES)
}

const ENVELOPE_STEPS = 32

type Layout = {
  prefixCount: number
  suffixCount: number
  oldSuffix: number
  midEnd: number
  exitingTail: HTMLElement[]
  next: HTMLElement[]
}

type Plan = Layout & {
  wraps: boolean
  fromW: number
  fromEdge: number
  enters: HTMLElement[]
  trend: number
  oldPrefixX: number
  oldPrefixTop: number
  oldRunX: number
  oldRunTop: number
  exitingX: number
  tailX: number
  exitGlyphs: Glyph[]
  tailGlyphs: Glyph[]
}

type Glyph = { offset: number; width: number; left: number; top: number; height: number }
type QueuedExit = { group: HTMLElement; nodes: HTMLElement[]; glyphs: Glyph[]; entry: ExitEntry }
type ExitEntry = [el: HTMLElement, left: number, top: number, width: number]

const WIPE_READY =
  BROWSER &&
  (() => {
    try {
      CSS.registerProperty({ name: WIPE_VAR, syntax: '<length>', inherits: false, initialValue: '0px' })
      return true
    } catch (error) {
      // Another copy of this module registered it first.
      return (error as DOMException).name === 'InvalidModificationError'
    }
  })()

const WIPE_FADE_READY =
  WIPE_READY &&
  (() => {
    try {
      CSS.registerProperty({ name: WIPE_FADE_VAR, syntax: '<length>', inherits: false, initialValue: '0px' })
      return true
    } catch (error) {
      return (error as DOMException).name === 'InvalidModificationError'
    }
  })()

const centerX = (rect: DOMRect) => (rect.left + rect.right) * 0.5

const lineOf = (section: HTMLElement) => {
  let box: { left: number; right: number; top: number; bottom: number; height: number } | null = null
  for (let i = 0; i < section.children.length; i++) {
    const r = section.children[i].getBoundingClientRect()
    if (!r.width) continue
    if (!box) {
      box = { left: r.left, right: r.right, top: r.top, bottom: r.bottom, height: r.height }
      continue
    }
    if (Math.abs(r.top - box.top) >= box.height * 0.5) return null
    box.left = Math.min(box.left, r.left)
    box.right = Math.max(box.right, r.right)
  }
  return box
}

const clearRun = (section: HTMLElement) => {
  for (let i = 0; i < section.children.length; i++) clearAnimStyle(section.children[i] as HTMLElement)
}

const startOf = (rect: DOMRect, rtl: boolean) => (rtl ? rect.right : rect.left)

// offsetLeft rounds, so solve the untransformed box from its bounds: a glyph turns about its centre.
const layoutStart = (el: HTMLElement, rtl: boolean) => {
  const rect = el.getBoundingClientRect()
  const transform = getComputedStyle(el).transform
  if (transform === 'none') return startOf(rect, rtl)
  const m = new DOMMatrixReadOnly(transform)
  const det = Math.abs(m.a * m.d) - Math.abs(m.b * m.c)
  if (!m.is2D || Math.abs(det) < 0.05) return null
  const width = (rect.width * Math.abs(m.d) - rect.height * Math.abs(m.c)) / det
  const center = centerX(rect) - m.e
  return rtl ? center + width * 0.5 : center - width * 0.5
}

type Caught = { running: Animation[]; from: { opacity: string; transform: string; filter: string } }

/** A glyph caught mid-roll leaves from how it looks now: on top of its arrival it would fade up first. */
const caughtMid = (el: HTMLElement): Caught | undefined => {
  if (el.textContent === SPACE) return
  const running = el.getAnimations()
  if (!running.length) return
  const { opacity, transform, filter } = getComputedStyle(el)
  return { running, from: { opacity, transform, filter } }
}

const pending = new Set<Scritto>()
let flushScheduled = false
let flushes = 0
export const flushStats = { prepare: 0, commit: 0, finish: 0, hosts: 0 }

const enqueue = (el: Scritto) => {
  pending.add(el)
  if (flushScheduled) return
  flushScheduled = true
  queueMicrotask(flushAnimated)
}

const flushAnimated = () => {
  flushScheduled = false
  flushes++
  const now = performance.now()
  const list = [...pending]
  pending.clear()
  const each = (fn: (el: Scritto) => void) => {
    for (const el of list) if (el.isConnected) fn(el)
  }

  let t = performance.now()
  each((el) => el._emit('before', true))
  prepareFlows()
  each((el) => el._prepareAnimated())
  flushStats.prepare += performance.now() - t

  t = performance.now()
  each((el) => el._commitAnimated())
  // Every value is in and nothing measured yet, so a layout written here is what hosts and flows both read.
  each((el) => el._emit('commit', true))
  flushStats.commit += performance.now() - t

  t = performance.now()
  startClock(now)
  try {
    each((el) => {
      el._finishAnimated()
      el._emit('after', true)
    })
    playFlows()
  } finally {
    stopClock()
  }
  flushStats.finish += performance.now() - t
  flushStats.hosts += list.length
}

class Scritto extends ServerSafeHTMLElement {
  private _prefix = createEl('span', 'section')
  private _middle = createEl('span', 'section')
  private _suffix = createEl('span', 'section')
  private _tail = createEl('span', 'section')
  private _exits = createEl('span', 'exits')
  private _sections = [this._prefix, this._middle, this._suffix, this._tail]
  private _chars: HTMLElement[] = []
  private _exitingChars: ExitEntry[] = []
  private _freshExits = 0
  private _exitWrapped = false
  private _exitQueue: QueuedExit[] = []
  private _exitEnd = 0
  private _anchor: number | null = null
  private _room = { start: Infinity, end: Infinity }
  private _exitTail = 0
  private _exitFlush = -1
  private _toReach = 0
  private _widthAnims: Animation[] = []
  private _widthTo: number | null = null
  private _widthTiming: { duration: number; easing: string; fill: 'forwards' } | null = null
  private _widthDx = 0
  private _inkSpans: { end: number; from: number; ramp: number; until: number }[] = []
  private _widthTravel: number[] | null = null
  private _widthLead = 0
  private _rides: Animation[] = []
  private _arriving: {
    flush: number
    tail: number
    ink: { start: number; end: number; delay: number; anim: Animation }[]
    runs: { edge: number; back: number; before: boolean }[]
  } | null = null
  private _bandHold: { group: HTMLElement; at: number; fade: number }[] = []
  private _runWipes: Animation[] = []
  private _borrowed = new Map<string, { was: string; priority: string; set: string }>()
  private _wrapHeld = false
  private _isRTL = false
  private _value = ''
  private _prevValue = ''
  private _plain = document.createTextNode('')
  // Only hidden glyphs are drawn, so the value is named here. A role or label on the tag still wins.
  private _internals = this.attachInternals()
  private _readyPlan: Plan | null = null
  private _anims: Animation[] = []

  public transition: Transition = { ...DEFAULT_TRANSITION }
  public trend: Trend = 0
  public edgeFade: EdgeFade = 'auto'
  public respectMotionPreference = true
  public bounce = false

  constructor() {
    super()
    this._internals.role = 'img'
    const shadow = this.attachShadow({ mode: 'open' })
    if (styleSheet) shadow.adoptedStyleSheets = [styleSheet]
    this._exits.toggleAttribute('inert', true)
    // Exits first: last in the shadow, their static position drops to a second line when the value wraps.
    shadow.append(this._exits, ...this._sections)
  }

  connectedCallback() {
    // Not in the constructor: adding children there makes createElement() fail.
    if (this._plain.parentNode !== this) {
      // Server-rendered or cloned, text already in the tag is the starting value.
      if (!this._value) this._setText((this.textContent ?? '').trim())
      this.replaceChildren(this._plain)
    }
    this._isRTL = getComputedStyle(this).direction === 'rtl'
    this._render()
  }

  disconnectedCallback() {
    pending.delete(this)
    this._readyPlan = null
    this._reset()
  }

  get value() {
    return this._value
  }
  set value(v: Value) {
    this.update(v, false)
  }

  private _setText(text: string) {
    this._value = this._plain.nodeValue = this._internals.ariaLabel = text
  }

  update(v: Value, withAnimation = true) {
    v = v + ''
    if (v === this._value) return
    // Several updates in one tick roll once, from the value still on show.
    if (!pending.has(this)) this._prevValue = this._value
    this._setText(v)
    const animate =
      withAnimation && !(this.respectMotionPreference && isReducedMotion()) && isOnscreen(this)
    if (!animate) {
      pending.delete(this)
      this._readyPlan = null
      this._emit('before', false)
      this._render()
      this._emit('commit', false)
      this._emit('after', false)
      return
    }
    enqueue(this)
  }

  _emit(phase: ScrittoChangeDetail['phase'], animate: boolean) {
    const detail: ScrittoChangeDetail = { phase, animate }
    this.dispatchEvent(new CustomEvent('scrittochange', { bubbles: true, detail }))
  }

  setOptions({ bounce, transition, trend, respectMotionPreference, edgeFade }: ScrittoOptions) {
    if (typeof bounce === 'boolean') this.bounce = bounce
    if (transition || typeof bounce === 'boolean') {
      this.transition = { ...(this.bounce ? BOUNCE_TRANSITION : DEFAULT_TRANSITION), ...transition }
    }
    if (trend === -1 || trend === 0 || trend === 1) this.trend = trend
    if (edgeFade === 'auto' || edgeFade === 'always' || edgeFade === 'never') this.edgeFade = edgeFade
    if (typeof respectMotionPreference === 'boolean') this.respectMotionPreference = respectMotionPreference
  }

  private _render() {
    const layout = this._buildLayout()
    this._reset()
    if (!layout) return
    for (let i = layout.prefixCount; i < layout.oldSuffix; i++) releaseChar(this._chars[i])
    for (let i = 0; i < layout.exitingTail.length; i++) releaseChar(layout.exitingTail[i])
    this._commit(layout.next, layout.prefixCount, layout.midEnd, layout.suffixCount)
  }

  _prepareAnimated() {
    this._isRTL = getComputedStyle(this).direction === 'rtl'
    this._room = this._roomAtRest()
    this._readyPlan = this._buildPlan()
  }

  private _roomAtRest() {
    const box = this.getBoundingClientRect()
    const bounds = boundsOf(this)
    const beside = this._besideOnLine(box, Math.max(box.width, bounds.width - box.width))
    const before = box.left - bounds.left
    const after = bounds.right - box.right
    return {
      start: beside.start ? 0 : this._isRTL ? after : before,
      end: beside.end ? 0 : this._isRTL ? before : after,
    }
  }

  _commitAnimated() {
    const plan = this._readyPlan
    if (!plan) return
    this._cancelTracked()
    this._exitTail = 0
    this._exitFlush = flushes
    this._exitWrapped = false
    this._freshExits = this._exitingChars.length
    this._queueExit(this._chars.slice(plan.prefixCount, plan.oldSuffix), plan.exitingX, plan.exitGlyphs)
    this._queueExit(plan.exitingTail, plan.tailX, plan.tailGlyphs)
    this._commit(plan.next, plan.prefixCount, plan.midEnd, plan.suffixCount)
    for (const el of plan.enters) if (el.textContent !== SPACE) el.style.opacity = '0'
    clearRun(this._prefix)
    clearRun(this._suffix)
  }

  _finishAnimated() {
    const plan = this._readyPlan
    this._readyPlan = null
    if (!plan) return
    // Where the last ride had carried its ink is already read; the new plan places everything afresh.
    for (const ride of this._rides) ride.cancel()
    this._rides.length = 0
    let reached: number | null = null
    if (this._widthAnims.length && this._widthTo !== null && Math.abs(this._naturalWidth() - this._widthTo) >= 0.5) {
      reached = this.getBoundingClientRect().width - edgeSlackPx(this)
      for (let i = 0; i < this._widthAnims.length; i++) this._widthAnims[i].cancel()
      this._widthAnims.length = 0
      this._clearWidth()
    }
    const newPrefix = this._prefix.getBoundingClientRect()
    const newSuffix = this._suffix.getBoundingClientRect()
    const prefixAnchor = plan.prefixCount ? this._chars[0].getBoundingClientRect() : null
    const suffixAnchor = plan.suffixCount ? this._chars[plan.midEnd].getBoundingClientRect() : null
    const edge = startOf(newPrefix, this._isRTL)
    const box = this.getBoundingClientRect()
    const toW = box.width
    this._toReach = Math.max(toW, this._inkReach())
    const exits = plan.exitGlyphs.concat(plan.tailGlyphs)
    const enterGlyphs = this._glyphsOf(plan.enters, edge)
    const exitDelayAt = this._sweep(exits)
    const enterDelayAt = this._sweep(enterGlyphs)
    const inFlow = !!this.closest('scritto-flow')
    // Alone, a value's old ink clears together and quickly, and the new ink only shows once it has: never text over text.
    const exitMs = inFlow ? this.transition.duration : this.transition.duration / 2
    const handOff =
      inFlow || !exits.length
        ? 0
        : Math.max(
            0,
            crossingFraction(this.transition.easing, 0.9) * exitMs -
              crossingFraction(this.transition.easing, 0.1) * this.transition.duration,
          )
    // Nor before glyphs kept from a change still waiting to arrive, or the value assembles right to left.
    let pending = 0
    if (!inFlow) {
      const arriving = new Set<Element>(plan.enters)
      for (const el of this._chars) {
        if (arriving.has(el)) continue
        for (const a of el.getAnimations()) {
          const delay = a.effect?.getComputedTiming().delay ?? 0
          const at = Number(a.currentTime ?? delay)
          if (at < delay) pending = Math.max(pending, delay - at)
        }
      }
    }
    const enterDelays = enterGlyphs.map((g) => enterDelayAt(g.offset) + Math.max(handOff, pending))
    this._startExits(plan.trend, inFlow ? exitDelayAt : () => 0, exitMs)
    this._exitEnd = exits.reduce((end, g) => Math.max(end, g.offset + g.width), this._exitEnd)
    const nowMs = clockNow()
    const duration = this.transition.duration
    const showsAt = crossingFraction(this.transition.easing, 0.15) * duration
    const solidAt = crossingFraction(this.transition.easing, 0.35) * duration
    const blurPad = fontPx(this) * CONFIG.blur * 2
    for (let i = this._inkSpans.length - 1; i >= 0; i--) {
      if (this._inkSpans[i].until <= nowMs) this._inkSpans.splice(i, 1)
    }
    let lastShows = 0
    for (let i = 0; i < enterGlyphs.length; i++) {
      const g = enterGlyphs[i]
      this._inkSpans.push({
        end: Math.min(g.offset + g.width + blurPad, toW),
        from: nowMs + enterDelays[i] + showsAt,
        ramp: Math.max(solidAt - showsAt, 1),
        until: nowMs + enterDelays[i] + duration,
      })
      lastShows = Math.max(lastShows, enterDelays[i] + showsAt)
    }
    this._widthLead = lastShows
    const total = this.transition.duration + this._exitTail
    const carried = inFlow ? plan.fromEdge - edge : 0
    // In a flow, ink from an earlier commit is already in place; re-placing it jumps it.
    for (let i = inFlow ? this._freshExits : 0; i < this._exitingChars.length; i++) {
      const [el, x, y] = this._exitingChars[i]
      el.style.transform = `translate(${x - edge - carried}px, ${y}px)`
    }
    if (this._exitWrapped) this._armWipes(edge, carried, toW, total)
    const line = newPrefix.height || 1
    const prefixDx =
      !prefixAnchor || Math.abs(newPrefix.top - plan.oldPrefixTop) >= line * 0.5
        ? 0
        : plan.oldPrefixX - centerX(prefixAnchor) - carried
    const suffixDx =
      !suffixAnchor || Math.abs(newSuffix.top - plan.oldRunTop) >= line * 0.5
        ? 0
        : plan.oldRunX - centerX(suffixAnchor) - carried
    this._wipeRuns(
      [
        [this._prefix, prefixDx],
        [this._suffix, suffixDx],
      ],
      total,
    )
    this._flipRun(this._prefix, prefixDx, total)
    this._flipRun(this._suffix, suffixDx, total)
    const rolls = this._armEnters(plan.enters, plan.trend, enterDelays, !inFlow && (handOff > 0 || pending > 0))
    // Alone, a re-centred value moves as one label: its new and old ink ride with the kept text instead of standing apart from it.
    if (!inFlow && Math.abs(prefixDx) >= 0.5) {
      const timing = { duration: total, easing: SHRINK_EASING, fill: 'both' as const }
      for (const el of plan.enters) {
        const ride = onClock(el.animate({ translate: [`${prefixDx}px`, '0px'] }, timing))
        ride.onfinish = finishIdentityAnim
        this._rides.push(ride)
      }
      for (const [group] of this._exitingChars) {
        this._rides.push(onClock(group.animate({ translate: ['0px', `${-prefixDx}px`] }, timing)))
      }
    }
    if (!inFlow && this.getClientRects().length < 2 && !plan.wraps && !this._wraps()) {
      this._transitionWidth(reached ?? plan.fromW, toW, edge)
    }
    const ink: { start: number; end: number; delay: number; anim: Animation }[] = []
    for (let i = 0; i < enterGlyphs.length; i++) {
      const anim = rolls[i]
      if (!anim) continue
      const g = enterGlyphs[i]
      ink.push({ start: g.offset, end: Math.min(g.offset + g.width + blurPad, toW), delay: enterDelays[i], anim })
    }
    // A kept run sliding home crosses the arriving glyphs in its way, so they wait for it too.
    const along = this._isRTL ? -1 : 1
    const runs: { edge: number; back: number; before: boolean }[] = []
    if (suffixAnchor && suffixDx * along < -0.5) {
      runs.push({ edge: Math.abs(startOf(suffixAnchor, this._isRTL) - edge), back: -suffixDx * along, before: true })
    }
    if (prefixAnchor && prefixDx * along > 0.5) {
      const end = Math.abs(startOf(newPrefix, !this._isRTL) - edge)
      runs.push({ edge: end, back: prefixDx * along, before: false })
    }
    this._arriving = { flush: flushes, tail: enterDelays.reduce((t, d) => Math.max(t, d), 0), ink, runs }
  }

  /** The box opens on its closing pace, so an arriving glyph waits for it or lands on the next word. */
  _paceEnters(duration: number, fromW: number, toW: number, atEnd = false) {
    const arriving = this._arriving
    if (arriving?.flush !== flushes) return
    const showsAt = crossingFraction(this.transition.easing, 0.15) * this.transition.duration
    const grows = toW - fromW >= 0.5
    for (const { start, end, delay, anim } of arriving.ink) {
      // Held to the end edge, the box opens from its start, so a glyph waits for that edge to pass its own start.
      const opens = atEnd ? toW - start : end
      let need = grows ? Math.min((opens - fromW) / (toW - fromW), 1 - 0.5 / (toW - fromW)) : 0
      for (const run of arriving.runs) {
        const gap = run.before ? run.edge - end : start - run.edge
        if (gap < -0.5) continue
        need = Math.max(need, Math.min(1 - gap / run.back, 1 - 0.5 / run.back))
      }
      if (need <= 0) continue
      const wait = easeAt(shrinkEase, need) * duration - showsAt
      if (wait > delay) anim.effect?.updateTiming({ delay: wait })
    }
  }

  _exitGroups() {
    return this._exitingChars.map(([group]) => group)
  }

  _fadeFrom(opacity: number, duration: number) {
    for (const section of this._sections) {
      onClock(section.animate({ opacity: [opacity, 1] }, { duration, easing: SHRINK_EASING }))
    }
  }

  _retime(easing: string, duration: number) {
    for (let i = 0; i < this._anims.length; i++) this._anims[i].effect?.updateTiming({ easing, duration })
    for (let i = 0; i < this._runWipes.length; i++) this._runWipes[i].effect?.updateTiming({ easing, duration })
  }

  private _wipeRuns(runs: [section: HTMLElement, dx: number][], total: number) {
    this._runWipes = []
    if (!WIPE_READY || !this._exitingChars.length) return
    const pad = blockSlackPx(this)
    for (const [section, dx] of runs) {
      if (Math.abs(dx) < 0.5) continue
      const run = lineOf(section)
      if (!run) continue
      const fromLeft = run.left + dx
      const fromRight = run.right + dx
      for (const [group] of this._exitingChars) {
        const g = group.getBoundingClientRect()
        if (Math.min(g.bottom, run.bottom) - Math.max(g.top, run.top) <= Math.min(g.height, run.height) * 0.5) continue
        const centre = centerX(g)
        const left = dx > 0
        if (left ? centre >= fromLeft || g.right <= run.left : centre <= fromRight || g.left >= run.right) continue
        const side = left === this._isRTL ? 'start' : ''
        let from = left ? g.right + pad - fromLeft : fromRight - (g.left - pad)
        if (group.hasAttribute('data-wipe')) {
          // Wiped by an earlier change: re-aimed at this slide from where it stands, never uncovering ink.
          if (group.getAttribute('data-wipe') !== side) continue
          from = Math.max(from, parseFloat(getComputedStyle(group).getPropertyValue(WIPE_VAR)) || 0)
          for (const a of group.getAnimations()) {
            if ((a.effect as KeyframeEffect | null)?.getKeyframes().some((k) => k[WIPE_VAR] !== undefined)) a.cancel()
          }
        }
        group.setAttribute('data-wipe', side)
        const fade = WIPE_FADE_READY ? { [WIPE_FADE_VAR]: ['0px', `${edgeFadePx(this)}px`] } : {}
        if (WIPE_FADE_READY) group.style.setProperty(WIPE_FADE_VAR, `${edgeFadePx(this)}px`)
        this._runWipes.push(
          onClock(
            group.animate(
              { [WIPE_VAR]: [`${from}px`, `${from + Math.abs(dx)}px`], ...fade },
              { duration: total, easing: SHRINK_EASING, fill: 'forwards' },
            ),
          ),
        )
      }
    }
  }

  private _flipRun(section: HTMLElement, dx: number, total: number) {
    for (let i = 0; i < section.children.length; i++) {
      const anim = flip(section.children[i] as HTMLElement, dx, total, SHRINK_EASING, true)
      if (anim) this._anims.push(anim)
    }
  }

  _readBand() {
    this._bandHold = []
    if (this.getAttribute('data-shrink-clip') !== '' || !this._exitingChars.length) return
    const box = this.getBoundingClientRect()
    const slack = parseFloat(this.style.getPropertyValue(FLOW_SLACK_VAR)) || 0
    const fade = parseFloat(getComputedStyle(this).getPropertyValue(FLOW_FADE_VAR)) || 0
    const end = this._isRTL ? box.left + slack : box.right - slack
    const pad = blockSlackPx(this)
    for (const [group] of this._exitingChars) {
      if (group.hasAttribute('data-wipe')) continue
      const r = group.getBoundingClientRect()
      const at = this._isRTL ? r.right + pad - end : end - r.left + pad
      const held = Number(group.dataset.band ?? Infinity)
      this._bandHold.push({ group, at: Math.min(at, held), fade })
    }
  }

  _holdBand() {
    const pad = `${BLOCK_SLACK_EM}em`
    for (const { group, at, fade } of this._bandHold) {
      group.dataset.band = `${at}`
      group.dataset.bandFade = `${fade}`
      const stops = this._isRTL
        ? `transparent calc(100% - ${at}px), #000 calc(100% - ${at - fade}px)`
        : `#000 ${at - fade}px, transparent ${at}px`
      for (const prefix of ['-webkit-', '']) {
        group.style.setProperty(`${prefix}mask-image`, `linear-gradient(90deg, ${stops})`)
        group.style.setProperty(`${prefix}mask-repeat`, 'no-repeat')
        group.style.setProperty(`${prefix}mask-size`, '100% 400%')
        group.style.setProperty(`${prefix}mask-position`, '0 50%')
      }
      group.style.setProperty('padding', pad, 'important')
      group.style.setProperty('margin', `-${pad}`, 'important')
    }
    this._bandHold = []
  }

  _inkReach() {
    const box = this.getBoundingClientRect()
    let reach = 0
    for (const section of this._sections) {
      const r = section.getBoundingClientRect()
      if (!r.width) continue
      reach = Math.max(reach, this._isRTL ? box.right - r.left : r.right - box.left)
    }
    return reach
  }

  _snapshot() {
    return this._sections.map((section) => section.cloneNode(true))
  }

  _ghostOf(ink: Node[]) {
    const ghost = document.createElement('span')
    const shadow = ghost.attachShadow({ mode: 'open' })
    if (styleSheet) shadow.adoptedStyleSheets = [styleSheet]
    shadow.append(...ink)
    const css = getComputedStyle(this)
    for (const prop of GHOST_TYPE) ghost.style.setProperty(prop, css.getPropertyValue(prop))
    return ghost
  }

  /** Its ink on more than one line, whatever box the host is. One still pinned is held to a single line. */
  private _wraps() {
    return !this._widthAnims.length && onLines(inkWords(this.shadowRoot!, this._isRTL))
  }

  _lineStart() {
    return this.shadowRoot?.querySelector<HTMLElement>('.section .word') ?? null
  }

  private _setWrap() {
    this.toggleAttribute('data-wrap', /\s/.test(this._value))
  }

  _holdWrap(held: boolean) {
    if (held) {
      this._wrapHeld = this.hasAttribute('data-wrap')
      this.removeAttribute('data-wrap')
      return
    }
    if (!this._wrapHeld) return
    this._wrapHeld = false
    this._setWrap()
  }

  private _glyphsOf(nodes: HTMLElement[], from: number): Glyph[] {
    return nodes.map((el) => {
      const rect = el.getBoundingClientRect()
      const start = startOf(rect, this._isRTL)
      return { offset: Math.abs(start - from), width: rect.width, left: start, top: rect.top, height: rect.height }
    })
  }

  private _sweep(glyphs: { offset: number }[]) {
    let lo = Infinity
    let last = -Infinity
    for (const g of glyphs) {
      lo = Math.min(lo, g.offset)
      last = Math.max(last, g.offset)
    }
    const reach = last > lo ? last - lo : 1
    const step = (this.transition.duration * CONFIG.stagger * Math.max(glyphs.length - 1, 0)) / (glyphs.length || 1)
    return (offset: number) => (step * Math.min(Math.max(offset - lo, 0), reach)) / reach
  }

  _borrow(prop: string, value: string) {
    let held = this._borrowed.get(prop)
    if (!held) {
      held = { was: this.style.getPropertyValue(prop), priority: this.style.getPropertyPriority(prop), set: '' }
      this._borrowed.set(prop, held)
    }
    this.style.setProperty(prop, value)
    held.set = this.style.getPropertyValue(prop)
  }

  // What the page wrote during the roll wins.
  _giveBack() {
    for (const [prop, held] of this._borrowed) {
      if (this.style.getPropertyValue(prop) !== held.set) continue
      if (held.was) this.style.setProperty(prop, held.was, held.priority)
      else this.style.removeProperty(prop)
    }
    this._borrowed.clear()
  }

  private _transitionWidth(fromW: number, toW: number, edge: number) {
    if (this._widthAnims.length && this._widthTiming) {
      const elapsed = Number(this._widthAnims[0].currentTime ?? 0)
      for (const [group, x, y] of this._exitingChars) {
        if (group.getAnimations().length) continue
        this._widthAnims.push(
          onClock(
            group.animate(this._rideFrames(x - edge, this._widthDx, y), { ...this._widthTiming, delay: -elapsed }),
          ),
        )
      }
      return
    }
    if (Math.abs(toW - fromW) < 0.5) return
    const box = this.getBoundingClientRect()
    const css = getComputedStyle(this)
    if (css.display === 'inline') {
      const top = (parseFloat(css.paddingTop) || 0) + (parseFloat(css.borderTopWidth) || 0)
      const bottom = (parseFloat(css.paddingBottom) || 0) + (parseFloat(css.borderBottomWidth) || 0)
      this._borrow('display', 'inline-block')
      if (top) this._borrow('margin-top', `${-top}px`)
      if (bottom) this._borrow('margin-bottom', `${-bottom}px`)
    }
    this._borrow('text-align', 'start')
    this._holdWrap(true)
    const total = this.transition.duration + this._exitTail
    const envelope = this._inkEnvelope(fromW, toW, total)
    const timing = { duration: total, easing: envelope ? 'linear' : SHRINK_EASING, fill: 'forwards' as const }
    this._borrow('flex-shrink', '0')
    const slack = edgeSlackPx(this)
    this._borrow('margin-inline-end', `${-slack}px`)
    // Pinned to the two-keyframe track while the shifts are measured; the envelope goes on after.
    const anim = onClock(this.animate({ width: [`${fromW + slack}px`, `${toW + slack}px`] }, timing))
    anim.id = WIDTH_ANIM
    this._widthTo = toW
    this._widthTiming = timing
    this._widthTravel = envelope ? envelope.map((w) => (w - toW) / (fromW - toW)) : null
    const start = this.getBoundingClientRect()
    const rtl = this._isRTL
    const startEdge = rtl ? start.right : start.left
    const endEdge = rtl ? start.left + slack : start.right - slack
    const startShift = (rtl ? box.right - startEdge : startEdge - box.left) || 0
    const endShift = (rtl ? box.left - endEdge : endEdge - box.right) || 0
    const startTravel = Math.abs(startShift)
    const endTravel = Math.abs(endShift)
    const startMoves = startTravel >= 0.5
    const endMoves = endTravel >= 0.5
    this._anchor = startTravel / (startTravel + endTravel || 1)
    const reach = Math.max(startTravel, endTravel) + blockSlackPx(this)
    const hemmed = (room: number) => this.edgeFade !== 'never' && (this.edgeFade === 'always' || reach > room)
    const clipStart = startMoves && hemmed(this._room.start)
    const clipEnd = endMoves && hemmed(this._room.end) && this._exitEnd > toW + 0.5
    if ((clipStart || clipEnd) && !this._exitWrapped) {
      this.setAttribute('data-shrink-clip', clipStart && clipEnd ? 'both' : clipStart ? 'start' : 'end')
      this.style.setProperty('--scritto-exit-room', `${Math.ceil(reach)}px`)
    }
    const anims = [anim]
    const dx = rtl ? startShift : -startShift
    this._widthDx = startMoves ? dx : 0
    if (startMoves) {
      anims.push(onClock(this.animate(this._indentFrames(startShift), timing)))
      for (const [group, x, y] of this._exitingChars) {
        anims.push(onClock(group.animate(this._rideFrames(x - edge, dx, y), timing)))
      }
    }
    const effect = anim.effect
    if (envelope && effect instanceof KeyframeEffect) {
      effect.setKeyframes(envelope.map((w, k) => ({ width: `${w + slack}px`, offset: k / ENVELOPE_STEPS })))
    }
    anim.onfinish = () => {
      for (const a of this._widthAnims) a.cancel()
      this._widthAnims.length = 0
      this._clearWidth()
    }
    this._widthAnims.push(...anims)
  }

  private _inkEnvelope(fromW: number, toW: number, total: number): number[] | null {
    const spans = this._inkSpans
    if (!spans.length) return null
    const now = clockNow()
    const lead = toW > fromW ? Math.min(Math.max(this._widthLead / total, 0.4), 1) : 1
    let binds = lead < 1
    let peak = Math.max(fromW, toW)
    const widths = Array.from<number>({ length: ENVELOPE_STEPS + 1 })
    for (let k = 0; k <= ENVELOPE_STEPS; k++) {
      const at = k / ENVELOPE_STEPS
      const base = fromW + (toW - fromW) * shrinkEase(Math.min(at / lead, 1))
      let w = base
      const t = now + at * total
      for (const s of spans) {
        if (t < s.from || t >= s.until) continue
        const eased = s.ramp > 0 ? base + (s.end - base) * Math.min((t - s.from) / s.ramp, 1) : s.end
        if (eased > w) {
          w = eased
          binds = true
        }
      }
      widths[k] = w
      if (w > peak) peak = w
    }
    if (!binds) return null
    // Cap the descent so an expiring span cannot drop the box a glyph at once, then walk back to land on toW.
    const drop = ((peak - Math.min(fromW, toW)) * total) / ENVELOPE_STEPS / 180
    for (let k = 1; k <= ENVELOPE_STEPS; k++) {
      if (widths[k] < widths[k - 1] - drop) widths[k] = widths[k - 1] - drop
    }
    widths[ENVELOPE_STEPS] = toW
    for (let k = ENVELOPE_STEPS - 1; k > 0; k--) {
      if (widths[k] > widths[k + 1] + drop) widths[k] = widths[k + 1] + drop
    }
    return widths
  }

  private _indentFrames(startShift: number): Keyframe[] | PropertyIndexedKeyframes {
    const travel = this._widthTravel
    if (!travel) return { textIndent: [`${-startShift}px`, '0px'] }
    return travel.map((r, k) => ({ textIndent: `${-startShift * r}px`, offset: k / ENVELOPE_STEPS }))
  }

  private _rideFrames(base: number, dx: number, y: number): Keyframe[] | PropertyIndexedKeyframes {
    const travel = this._widthTravel
    if (!travel) return { transform: [`translate(${base + dx}px, ${y}px)`, `translate(${base}px, ${y}px)`] }
    return travel.map((r, k) => ({ transform: `translate(${base + dx * r}px, ${y}px)`, offset: k / ENVELOPE_STEPS }))
  }

  private _naturalWidth() {
    const css = getComputedStyle(this)
    let content = 0
    for (const section of this._sections) content += section.getBoundingClientRect().width
    return (
      content +
      (parseFloat(css.paddingInlineStart) || 0) +
      (parseFloat(css.paddingInlineEnd) || 0) +
      (parseFloat(css.borderInlineStartWidth) || 0) +
      (parseFloat(css.borderInlineEndWidth) || 0)
    )
  }

  private _anchorHint() {
    if (this._anchor !== null) return this._anchor
    const align = getComputedStyle(this).textAlign
    if (align === 'center') return 0.5
    if (align === 'end') return 1
    if (align === 'right') return this._isRTL ? 0 : 1
    if (align === 'left') return this._isRTL ? 1 : 0
    return 0
  }

  private _besideOnLine(box: DOMRect, reach: number) {
    let block: HTMLElement | null = this.parentElement
    while (block && /^(inline|table)/.test(getComputedStyle(block).display)) block = block.parentElement
    const beside = { start: false, end: false }
    const range = document.createRange()
    range.selectNodeContents(block ?? this.getRootNode())
    const rects = range.getClientRects()
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i]
      if (r.width === 0) continue
      const overlap = Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top)
      if (overlap <= Math.min(r.height, box.height) * 0.5) continue
      if (r.left >= box.left - 0.5 && r.right <= box.right + 0.5) continue
      const after = r.left >= box.right - 0.5 && r.left <= box.right + reach
      const before = r.right <= box.left + 0.5 && r.right >= box.left - reach
      if (after) beside[this._isRTL ? 'start' : 'end'] = true
      if (before) beside[this._isRTL ? 'end' : 'start'] = true
    }
    range.detach()
    return beside
  }

  private _clearWidth() {
    this._widthTo = null
    this._widthTiming = null
    this._widthDx = 0
    this._widthTravel = null
    this._giveBack()
    this._holdWrap(false)
    this._clearBand()
  }

  _clearBand() {
    if (this._exitingChars.length) return
    this.style.removeProperty('--scritto-exit-room')
    this.style.removeProperty(FLOW_FADE_VAR)
    this.removeAttribute('data-shrink-clip')
  }

  private _buildLayout(): Layout | null {
    const found = diff(this._chars, this._value, this._anchorHint())
    const { prefixCount, suffixCount, labels } = found
    if (prefixCount === this._chars.length && prefixCount === labels.length) return null

    let oldSuffix = found.oldSuffix
    let midEnd = found.midEnd
    // A leading comma rolls alone while the digits behind it are kept; only sound with no suffix kept.
    if (!suffixCount) {
      let peel = prefixCount
      while (peel < midEnd && labels[peel] === ',') peel++
      if (peel > prefixCount && peel < midEnd) midEnd = peel
      let oldLead = prefixCount
      while (oldLead < oldSuffix && this._chars[oldLead].textContent === ',') oldLead++
      if (oldLead > prefixCount && oldLead < oldSuffix) oldSuffix = oldLead
    }
    return {
      prefixCount,
      suffixCount,
      oldSuffix,
      midEnd,
      exitingTail: this._chars.slice(oldSuffix + suffixCount),
      next: this._nextChars(prefixCount, midEnd, suffixCount, oldSuffix, labels),
    }
  }

  private _buildPlan(): Plan | null {
    const layout = this._buildLayout()
    if (!layout) return null

    const trend = this.trend || trendOf(this._prevValue, this._value)

    // The first fragment, not the union: offsetLeft is measured from where the first line starts.
    const boxOf = (el: HTMLElement) => el.getClientRects()[0] ?? el.getBoundingClientRect()
    const oldPrefix = boxOf(this._prefix)
    const oldSuffixRect = boxOf(this._suffix)
    const midRect = boxOf(this._middle)
    const oldTail = boxOf(this._tail)
    const sectionRect = (el: HTMLElement | null) =>
      el === this._prefix ? oldPrefix : el === this._suffix ? oldSuffixRect : el === this._tail ? oldTail : midRect
    const sectionOf = (char: HTMLElement) => char.closest<HTMLElement>('.section')

    const exitX = (anchor: HTMLElement) => {
      const exact = layoutStart(anchor, this._isRTL)
      if (exact !== null) return exact
      const rect = sectionRect(sectionOf(anchor))
      const left = rect.left + anchor.offsetLeft
      return this._isRTL ? left + anchor.offsetWidth : left
    }

    const { prefixCount, suffixCount, oldSuffix, midEnd, exitingTail, next } = layout
    const prefixAnchor = prefixCount ? this._chars[0] : null
    const runAnchor = suffixCount ? this._chars[oldSuffix] : null
    const prefixAnchorRect = prefixAnchor?.getBoundingClientRect()
    const runAnchorRect = runAnchor?.getBoundingClientRect()
    const fromEdge = startOf(oldPrefix, this._isRTL)
    return {
      ...layout,
      wraps: this._wraps(),
      fromW: this.getBoundingClientRect().width,
      fromEdge,
      enters: next.slice(prefixCount, midEnd).concat(next.slice(midEnd + suffixCount)),
      trend,
      oldPrefixX: prefixAnchorRect ? centerX(prefixAnchorRect) : 0,
      oldPrefixTop: prefixAnchor ? sectionRect(sectionOf(prefixAnchor)).top : oldPrefix.top,
      oldRunX: runAnchorRect ? centerX(runAnchorRect) : 0,
      oldRunTop: runAnchor ? sectionRect(sectionOf(runAnchor)).top : oldSuffixRect.top,
      exitingX: prefixCount < oldSuffix ? exitX(this._chars[prefixCount]) : 0,
      tailX: exitingTail.length ? exitX(exitingTail[0]) : 0,
      exitGlyphs: this._glyphsOf(this._chars.slice(prefixCount, oldSuffix), fromEdge),
      tailGlyphs: this._glyphsOf(exitingTail, fromEdge),
    }
  }

  private _nextChars(
    prefixCount: number,
    midEnd: number,
    suffixCount: number,
    oldSuffix: number,
    labels: string[],
  ) {
    const next = new Array<HTMLElement>(labels.length)
    for (let i = 0; i < prefixCount; i++) next[i] = this._chars[i]
    for (let i = prefixCount; i < midEnd; i++) next[i] = createChar(labels[i])
    for (let i = 0; i < suffixCount; i++) next[midEnd + i] = this._chars[oldSuffix + i]
    for (let i = midEnd + suffixCount; i < labels.length; i++) next[i] = createChar(labels[i])
    return next
  }

  private _commit(chars: HTMLElement[], prefixCount: number, midEnd: number, suffixCount: number) {
    this._setWrap()
    reconcileWords(this._prefix, chars, 0, prefixCount)
    reconcileWords(this._middle, chars, prefixCount, midEnd)
    reconcileWords(this._suffix, chars, midEnd, midEnd + suffixCount)
    reconcileWords(this._tail, chars, midEnd + suffixCount, chars.length)
    // A survivor owns its roll: clear its inline style, which its effect outranks, rather than cancel it.
    // A fresh glyph has none: the pool only holds clean ones.
    const kept = new Set(this._chars)
    for (let i = 0; i < chars.length; i++) {
      if (kept.has(chars[i])) clearAnimStyle(chars[i])
    }
    this._chars = chars
  }

  _tailMs() {
    if (this._exitFlush !== flushes) return 0
    return Math.max(this._exitTail, this._arriving?.flush === flushes ? this._arriving.tail : 0)
  }

  _finalReach() {
    return this._exitFlush === flushes ? this._toReach : 0
  }

  _exitsFresh() {
    return this._exitFlush === flushes && this._exitingChars.length > this._freshExits
  }

  _exitEndPx() {
    return this._exitEnd
  }

  _exitsWrapped() {
    return this._exitWrapped
  }

  private _queueExit(nodes: HTMLElement[], x: number, glyphs: Glyph[]) {
    if (!nodes.length) return
    const line = glyphs[0].top
    // Half a line, not a pixel: a glyph mid-roll wobbles a fraction.
    const step = (glyphs[0].height || 1) * 0.5
    let start = 0
    for (let end = 1; end <= nodes.length; end++) {
      if (end < nodes.length && Math.abs(glyphs[end].top - glyphs[start].top) < step) continue
      const runX = x + glyphs[start].left - glyphs[0].left
      if (start) this._exitWrapped = true
      this._queueRun(nodes.slice(start, end), runX, glyphs[start].top - line, glyphs.slice(start, end))
      start = end
    }
  }

  private _queueRun(nodes: HTMLElement[], x: number, y: number, glyphs: Glyph[]) {
    const group = createEl('span')
    group.toggleAttribute('inert', true)
    for (let i = 0; i < nodes.length; i++) {
      clearAnimStyle(nodes[i])
      group.appendChild(nodes[i])
    }
    const last = glyphs[glyphs.length - 1]
    const entry: ExitEntry = [group, x, y, Math.abs(last.left - glyphs[0].left) + last.width]
    this._exitingChars.push(entry)
    this._exits.appendChild(group)
    this._exitQueue.push({ group, nodes, glyphs, entry })
  }

  private _armWipes(edge: number, carried: number, toW: number, total: number) {
    if (!WIPE_READY || this.edgeFade === 'never') return
    const dir = this._isRTL ? -1 : 1
    const pad = blockSlackPx(this)
    const ramp = edgeSlackPx(this)
    for (const [group, x, top, width] of this._exitingChars) {
      const from = (x - carried - edge) * dir
      const keeps = top === 0 ? Math.min(Math.max(toW, from), from + width) : from
      const sweep = Math.ceil(from + width - keeps + pad + ramp)
      if (sweep <= 0) continue
      group.toggleAttribute('data-wipe', true)
      if (WIPE_FADE_READY) group.style.setProperty(WIPE_FADE_VAR, `${edgeFadePx(this)}px`)
      onClock(
        group.animate(
          { [WIPE_VAR]: ['0px', `${sweep}px`] },
          { duration: total, easing: SHRINK_EASING, fill: 'forwards' },
        ),
      )
    }
  }

  private _startExits(trend: number, delayAt: (offset: number) => number, duration = this.transition.duration) {
    const queue = this._exitQueue
    this._exitQueue = []
    // Every read before any roll starts: one between two starts costs a style pass per glyph.
    const caught = new Map(queue.flatMap(({ nodes }) => nodes.map((node) => [node, caughtMid(node)] as const)))
    for (const { group, nodes, glyphs, entry } of queue) {
      let left = nodes.length
      for (let i = 0; i < nodes.length; i++) {
        const delay = delayAt(glyphs[i].offset)
        this._exitTail = Math.max(this._exitTail, delay)
        this._animateChar(nodes[i], true, trend, delay, duration, caught.get(nodes[i]), () => {
          // Already released; releasing again would take a live glyph.
          if (nodes[i].parentNode !== group) return
          releaseChar(nodes[i])
          if (--left) return
          group.remove()
          const idx = this._exitingChars.indexOf(entry)
          if (idx !== -1) this._exitingChars.splice(idx, 1)
          if (this._exitingChars.length) return
          this._exitEnd = 0
          this._clearBand()
        })
      }
    }
  }

  private _armEnters(enters: HTMLElement[], trend: number, delays: number[], held = false) {
    const rolls: (Animation | null)[] = []
    for (let i = 0; i < enters.length; i++) {
      if (enters[i].textContent === SPACE) {
        // A held word's space shows with it, not ahead of it.
        if (held) {
          const anim = onClock(enters[i].animate({ opacity: [0, 1] }, { ...this.transition, fill: 'both', delay: delays[i] }))
          anim.onfinish = finishIdentityAnim
        }
        rolls.push(null)
        continue
      }
      enters[i].style.opacity = ''
      rolls.push(this._animateChar(enters[i], false, trend, delays[i]))
    }
    return rolls
  }

  /** The in-place roll on copies a flow holds. `by` is when a glyph's place is taken as it leaves, or free as it arrives. */
  _rollCopies(glyphs: { el: HTMLElement; offset: number; by: number }[], isOut: boolean, onDone?: () => void) {
    const { duration, easing } = this.transition
    const trend = this.trend || trendOf(this._prevValue, this._value)
    const delayAt = this._sweep(glyphs)
    const seen = crossingFraction(easing, isOut ? 0.9 : 0.15) * duration
    let left = glyphs.length
    let end = 0
    for (const { el, offset, by } of glyphs) {
      const delay = isOut ? Math.min(delayAt(offset), Math.max(by - seen, 0)) : Math.max(delayAt(offset), by - seen)
      // However soon its place is taken, it fades: gone at once, it would blink out.
      const ms = isOut ? duration * Math.min(Math.max(by / seen, 0.25), 1) : duration
      this._animateChar(
        el,
        isOut,
        trend,
        delay,
        ms,
        isOut ? caughtMid(el) : undefined,
        isOut ? () => !--left && onDone?.() : undefined,
      )
      end = Math.max(end, delay + ms)
    }
    return end
  }

  private _cancelTracked() {
    for (let i = 0; i < this._anims.length; i++) this._anims[i].cancel()
    this._anims.length = 0
    if (!this._widthAnims.length) this._clearWidth()
  }

  private _reset() {
    for (let i = 0; i < this._widthAnims.length; i++) this._widthAnims[i].cancel()
    this._widthAnims.length = 0
    this._cancelTracked()
    for (const section of this._sections) clearRun(section)
    for (let i = 0; i < this._chars.length; i++) resetAnim(this._chars[i])

    this._exitQueue = []
    this._exitEnd = 0
    this._inkSpans = []
    const exiting = this._exitingChars
    this._exitingChars = []
    for (let i = 0; i < exiting.length; i++) {
      const group = exiting[i][0]
      const nodes = group.querySelectorAll<HTMLElement>('.char')
      for (let j = 0; j < nodes.length; j++) releaseChar(nodes[j])
      group.remove()
    }
    this._clearBand()
  }

  private _animateChar(
    el: Char,
    isOut: boolean,
    trend: number,
    delay: number,
    duration = this.transition.duration,
    caught?: Caught,
    onFinish?: () => void,
  ) {
    const dir = isOut ? -1 : 1
    const transform = `translateY(${dir * trend * CONFIG.y}em) scale(${CONFIG.scale}) rotateZ(${CONFIG.rotate}deg)`
    const filter = `blur(${CONFIG.blur}em)`
    const from = caught?.from
    if (caught) for (const a of caught.running) a.cancel()
    // A space runs a no-op animation so it holds its slot on the glyphs' clock.
    const anim = onClock(
      el.animate(
        el.textContent === SPACE
          ? { opacity: 1 }
          : from
            ? { opacity: [from.opacity, '0'], transform: [from.transform, transform], filter: [from.filter, filter] }
            : {
                opacity: isOut ? 0 : [0, 1],
                transform: isOut ? transform : [transform, ''],
                filter: isOut ? filter : [filter, ''],
              },
        { ...this.transition, duration, fill: 'both', delay },
      ),
    )
    if (!onFinish) {
      anim.onfinish = finishIdentityAnim
      return anim
    }

    let done = false
    const finish = () => {
      if (done) return
      done = true
      onFinish()
    }
    anim.onfinish = finish
    anim.oncancel = finish
    return anim
  }
}

if (BROWSER && !customElements.get('scritto-text')) {
  customElements.define('scritto-text', Scritto)
}

declare global {
  interface HTMLElementTagNameMap {
    'scritto-text': Scritto
  }
}

export type * from './types'
export type { ScrittoChangeDetail } from './flow'
export { Scritto, ScrittoFlow, BROWSER }
