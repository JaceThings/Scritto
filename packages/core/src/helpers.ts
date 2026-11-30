import { SPACE } from './const'

export const BROWSER = 'window' in globalThis
export const ServerSafeHTMLElement = globalThis.HTMLElement ?? class {}

let reducedMotionQuery: MediaQueryList | undefined
export const isReducedMotion = () =>
  BROWSER && (reducedMotionQuery ??= window.matchMedia('(prefers-reduced-motion: reduce)')).matches

const CLIP_OVERFLOW = /auto|scroll|hidden|clip/

const clips = (style: CSSStyleDeclaration) =>
  CLIP_OVERFLOW.test(style.overflow) || CLIP_OVERFLOW.test(style.overflowX) || CLIP_OVERFLOW.test(style.overflowY)

export const visibleClip = (el: HTMLElement) => {
  let top = 0
  let left = 0
  let bottom = window.innerHeight
  let right = window.innerWidth
  for (let node = el.parentElement; node; node = node.parentElement) {
    if (!clips(getComputedStyle(node))) continue
    const rect = node.getBoundingClientRect()
    top = Math.max(top, rect.top)
    left = Math.max(left, rect.left)
    bottom = Math.min(bottom, rect.bottom)
    right = Math.min(right, rect.right)
  }
  return { top, left, bottom, right }
}

/** What a reader sees as holding the value: the nearest ancestor that clips or paints an edge. */
export const boundsOf = (el: HTMLElement) => {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node)
    const paints =
      style.backgroundImage !== 'none' ||
      (style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.backgroundColor !== 'transparent')
    const bordered = parseFloat(style.borderLeftWidth) > 0 || parseFloat(style.borderRightWidth) > 0
    if (clips(style) || paints || bordered) return node.getBoundingClientRect()
  }
  return new DOMRect(0, 0, window.innerWidth, window.innerHeight)
}

export const isOnscreen = (el: HTMLElement) => {
  const clip = visibleClip(el)
  if (clip.bottom <= clip.top || clip.right <= clip.left) return false
  const rect = el.getBoundingClientRect()
  return rect.bottom > clip.top && rect.top < clip.bottom && rect.right > clip.left && rect.left < clip.right
}

export type Char = HTMLElement & { pooled?: boolean }

const CHAR_POOL: Char[] = []
const CHAR_POOL_MAX = 1024

export const createEl = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string) => {
  const el = document.createElement(tag)
  el.setAttribute('aria-hidden', 'true')
  if (className) el.className = className
  if (text) el.textContent = text
  return el
}

export const createChar = (text: string): Char => {
  const el = CHAR_POOL.pop()
  if (!el) return createEl('span', 'char', text)
  el.pooled = false
  resetAnim(el)
  el.textContent = text
  return el
}

export const releaseChar = (el: Char) => {
  if (el.pooled) return
  el.pooled = true
  resetAnim(el)
  el.remove()
  if (CHAR_POOL.length < CHAR_POOL_MAX) CHAR_POOL.push(el)
}

export const cancelAnim = (el: HTMLElement) => {
  const anims = el.getAnimations()
  for (let i = 0; i < anims.length; i++) anims[i].cancel()
}

export const clearAnimStyle = (el: HTMLElement) => {
  if (!el.hasAttribute('style')) return
  el.style.removeProperty('opacity')
  el.style.removeProperty('transform')
  el.style.removeProperty('filter')
  if (!el.getAttribute('style')) el.removeAttribute('style')
}

export const resetAnim = (el: HTMLElement) => {
  cancelAnim(el)
  clearAnimStyle(el)
}

export const finishIdentityAnim = (event: AnimationPlaybackEvent) => {
  const anim = event.currentTarget
  if (anim instanceof Animation && anim.playState === 'finished') anim.cancel()
}

let clock: CSSNumberish | null = null

/**
 * One start time for everything a flush animates. A flow backdates its slides
 * to the frame already painted, and a run that counter-flips a slide only
 * cancels it when both started on the same frame.
 */
export const startClock = () => {
  clock = BROWSER ? document.timeline.currentTime : null
}

export const stopClock = () => {
  clock = null
}

/** The flush's start time as a timestamp, so work planned against it lines up with what it animates. */
export const clockNow = () => (typeof clock === 'number' ? clock : performance.now())

export const onClock = (anim: Animation) => {
  if (clock !== null) anim.startTime = clock
  return anim
}

export const flip = (el: HTMLElement, dx: number, duration: number, easing: string, alreadyCancelled = false) => {
  if (!dx) return
  if (!alreadyCancelled) cancelAnim(el)
  const anim = onClock(el.animate({ transform: [`translateX(${dx}px)`, ''] }, { duration, easing, fill: 'both' }))
  anim.onfinish = finishIdentityAnim
  return anim
}

/** Chars grouped into words, each keeping the spaces after it, so a line can only break between words. */
export const reconcileWords = (parent: HTMLElement, nodes: HTMLElement[], start: number, end: number) => {
  const words: [HTMLElement, HTMLElement[]][] = []
  const spare = [...parent.children].filter((el): el is HTMLElement => el.className === 'word')
  let current: HTMLElement[] | null = null
  let broke = false
  for (let i = start; i < end; i++) {
    const node = nodes[i]
    const space = node.textContent === SPACE
    if (!current || (broke && !space)) {
      current = []
      words.push([spare.shift() ?? createEl('span', 'word'), current])
    }
    current.push(node)
    broke = space
  }
  for (const [word, chars] of words) reconcileChildren(word, chars, 0, chars.length)
  reconcileChildren(
    parent,
    words.map(([word]) => word),
    0,
    words.length,
  )
}

export const reconcileChildren = (parent: HTMLElement, nodes: HTMLElement[], start: number, end: number) => {
  let current = parent.firstChild
  for (let i = start; i < end; i++) {
    const node = nodes[i]
    if (node === current) current = current.nextSibling
    else parent.insertBefore(node, current)
  }
  while (current) {
    const next = current.nextSibling
    current.remove()
    current = next
  }
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

const splitGraphemes = (value: string): string[] => {
  const ascii = new Array<string>(value.length)
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code > 0x7f || (code === 0x0d && value.charCodeAt(i + 1) === 0x0a)) {
      const result: string[] = []
      for (const item of segmenter.segment(value)) result.push(item.segment === ' ' ? SPACE : item.segment)
      return result
    }
    ascii[i] = code === 0x20 ? SPACE : value[i]
  }
  return ascii
}

/** Alignments searched either side of the flush suffix, for an end that grew or shrank. */
const RUN_BAND = 2

/** One letter shared by two unrelated words ('seven' -> 'nine') is noise, not a run. */
const MIN_FLOAT_RUN = 2

/** A run that travels must start a word in both values, or letters slide out of the middle of one. */
const LETTER = /\p{L}/u

/** A run buys its travel with its own length plus a separator's width. */
const GROUP_WIDTH = 2

const earnsTravel = (run: number, travel: number) => Math.abs(travel) <= run + GROUP_WIDTH

const NUMBER = /[-\u2212]?\d[\d,_' \u00A0\u202F]*(?:\.\d+)?/g

const read = (match: string) => {
  const n = parseFloat(match.replace(/[^\d.]/g, ''))
  if (!Number.isFinite(n)) return null
  return /^[-\u2212]/.test(match) ? -n : n
}

const numbersOf = (value: string) => {
  const out: number[] = []
  for (const match of value.match(NUMBER) ?? []) {
    const n = read(match)
    if (n !== null) out.push(n)
  }
  return out
}

/** The first number that differs decides; a changed count reads as a rise. */
export const trendOf = (prev: string, next: string) => {
  const before = numbersOf(prev)
  const after = numbersOf(next)
  if (!before.length || before.length !== after.length) return 1
  for (let i = 0; i < before.length; i++) {
    if (after[i] !== before[i]) return after[i] > before[i] ? 1 : -1
  }
  return 1
}

/**
 * Longest common prefix, then the longest run either value ends with, then one
 * flush with neither end. `anchor` is 0 start, 1 end, 0.5 middle.
 */
export const diff = (prev: HTMLElement[], newValue: string, anchor = 0) => {
  const labels = splitGraphemes(newValue)
  const lenOld = prev.length
  const lenNew = labels.length

  let start = 0
  while (start < lenOld && start < lenNew && prev[start].textContent === labels[start]) start++

  const midWord = (a: string | null, b: string | null) => LETTER.test(a ?? '') && LETTER.test(b ?? '')
  const mayTravel = (i: number, j: number, travel: number) =>
    Math.abs(travel) <= 1e-9 ||
    (!(i > 0 && midWord(prev[i].textContent, prev[i - 1].textContent)) && !(j > 0 && midWord(labels[j], labels[j - 1])))

  let best = 0
  const maxSuffix = Math.min(lenOld - start, lenNew - start)
  while (best < maxSuffix && prev[lenOld - 1 - best].textContent === labels[lenNew - 1 - best]) best++
  if (best && !mayTravel(lenOld - best, lenNew - best, (1 - anchor) * (lenNew - lenOld))) best = 0
  let oldSuffix = lenOld - best
  let midEnd = lenNew - best

  // `shift` aligns old index to new (new = old + shift), walking out from the
  // flush suffix, nearer side first, so ties travel least.
  const near = lenNew < lenOld ? 1 : -1
  for (let step = 0; step <= RUN_BAND * 2; step++) {
    const shift = lenNew - lenOld + ((step + 1) >> 1) * (step & 1 ? near : -near)
    const lo = shift < 0 ? start - shift : start // never reach back into the prefix
    let run = 0
    for (let i = Math.min(lenOld, lenNew - shift) - 1; i >= lo; i--) {
      if (prev[i].textContent === labels[i + shift]) {
        run++
        const travel = shift - anchor * (lenNew - lenOld)
        if (run > best && run >= MIN_FLOAT_RUN && earnsTravel(run, travel) && mayTravel(i, i + shift, travel)) {
          best = run
          oldSuffix = i
          midEnd = i + shift
        }
      } else run = 0
      if (run + i - lo <= best) break // cannot beat the run in hand
    }
  }

  return { prefixCount: start, suffixCount: best, oldSuffix, midEnd, labels }
}

/** y(x) for a CSS cubic-bezier, by Newton. */
export const cubicBezierEase = (x1: number, y1: number, x2: number, y2: number) => {
  const cx = 3 * x1
  const bx = 3 * (x2 - x1) - cx
  const ax = 1 - cx - bx
  const cy = 3 * y1
  const by = 3 * (y2 - y1) - cy
  const ay = 1 - cy - by
  const xAt = (t: number) => ((ax * t + bx) * t + cx) * t
  const slopeAt = (t: number) => (3 * ax * t + 2 * bx) * t + cx
  return (x: number) => {
    if (x <= 0) return 0
    if (x >= 1) return 1
    let t = x
    for (let i = 0; i < 8; i++) {
      const off = xAt(t) - x
      if (Math.abs(off) < 1e-5) break
      const slope = slopeAt(t)
      if (Math.abs(slope) < 1e-6) break
      t -= off / slope
    }
    if (t < 0) t = 0
    else if (t > 1) t = 1
    return ((ay * t + by) * t + cy) * t
  }
}

/**
 * Where a `linear()` spring first reaches `target`, as a fraction of its run.
 * At 1 an exit's clamped opacity is 0, so its ink is gone. Anything unreadable
 * gets the conservative 1.
 */
export const crossingFraction = (easing: string, target: number) => {
  if (!easing.startsWith('linear(') || !easing.endsWith(')')) return 1
  const stops = easing.slice(7, -1).split(',').map(Number)
  if (stops.length < 2 || stops.some(Number.isNaN)) return 1
  for (let i = 1; i < stops.length; i++) {
    if (stops[i] >= target) {
      const lo = stops[i - 1]
      const within = lo >= target ? 0 : (target - lo) / (stops[i] - lo)
      return (i - 1 + within) / (stops.length - 1)
    }
  }
  return 1
}

/** SHRINK_EASING in JS; keep the two in step. */
export const shrinkEase = cubicBezierEase(0.22, 1, 0.36, 1)
