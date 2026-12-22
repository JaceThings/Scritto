import { SPACE } from './const'

export const BROWSER = 'window' in globalThis
export const ServerSafeHTMLElement = globalThis.HTMLElement ?? class {}

let reducedMotionQuery: MediaQueryList | undefined
export const isReducedMotion = () =>
  BROWSER && (reducedMotionQuery ??= window.matchMedia('(prefers-reduced-motion: reduce)')).matches

const CLIP_OVERFLOW = /auto|scroll|hidden|clip/

const clips = (style: CSSStyleDeclaration) =>
  CLIP_OVERFLOW.test(style.overflow) || CLIP_OVERFLOW.test(style.overflowX) || CLIP_OVERFLOW.test(style.overflowY)

/** Overflow on the page's own scroller applies to the viewport, not to the box that asked for it. */
const scrollsPage = (el: HTMLElement) =>
  el === document.documentElement || (el === document.body && !clips(getComputedStyle(document.documentElement)))

/** The box around this one, out through the shadow root it may stand in. */
export const parentOf = (el: HTMLElement) =>
  el.parentElement ?? ((el.getRootNode() as ShadowRoot).host as HTMLElement | undefined) ?? null

// Rects come back in screen pixels and styles are written in the element's own, so under a scale or a zoom each rect
// is brought back to the element's.
let scale = 1

export const scaleOf = (box: HTMLElement | null) => {
  if (!box?.offsetWidth || !box.offsetHeight) return 1
  const { width, height } = box.getBoundingClientRect()
  // offsetWidth rounds, so a difference under a pixel is not a scale.
  if (Math.abs(width - box.offsetWidth) < 1) return 1
  const found = width / box.offsetWidth
  // A rotation stretches the two sides differently and is not a scale either.
  return Math.abs(height / box.offsetHeight - found) < found * 0.05 ? found : 1
}

export const measureAt = (next: number) => {
  scale = next
}

const unscaled = (rect: DOMRect) =>
  scale === 1 ? rect : new DOMRect(rect.x / scale, rect.y / scale, rect.width / scale, rect.height / scale)

export const rectOf = (el: Element) => unscaled(el.getBoundingClientRect())
export const rectsOf = (el: Element | Range) => [...el.getClientRects()].map(unscaled)

export const visibleClip = (el: HTMLElement) => {
  let top = 0
  let left = 0
  let bottom = window.innerHeight / scale
  let right = window.innerWidth / scale
  for (let node = parentOf(el); node; node = parentOf(node)) {
    if (!clips(getComputedStyle(node)) || scrollsPage(node)) continue
    const rect = rectOf(node)
    top = Math.max(top, rect.top)
    left = Math.max(left, rect.left)
    bottom = Math.min(bottom, rect.bottom)
    right = Math.min(right, rect.right)
  }
  return { top, left, bottom, right }
}

export const boundsOf = (el: HTMLElement) => {
  for (let node = parentOf(el); node; node = parentOf(node)) {
    const style = getComputedStyle(node)
    const paints =
      style.backgroundImage !== 'none' ||
      (style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.backgroundColor !== 'transparent')
    const bordered = parseFloat(style.borderLeftWidth) > 0 || parseFloat(style.borderRightWidth) > 0
    if (clips(style) || paints || bordered) return rectOf(node)
  }
  return new DOMRect(0, 0, window.innerWidth / scale, window.innerHeight / scale)
}

export const isOnscreen = (el: HTMLElement) => {
  // No frame runs in a background tab, so a roll started there never ends and its ghosts pile up.
  if (document.hidden) return false
  const clip = visibleClip(el)
  if (clip.bottom <= clip.top || clip.right <= clip.left) return false
  const rect = rectOf(el)
  // An empty value has no width, so flush with an edge it only touches the clip.
  const slack = rect.width ? 0 : 1
  return (
    rect.bottom > clip.top && rect.top < clip.bottom && rect.right + slack > clip.left && rect.left - slack < clip.right
  )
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
  el.textContent = text
  return el
}

export const releaseChar = (el: Char) => {
  if (el.pooled) return
  el.pooled = true
  // Chromium lists no animations on a detached node, so one released there may still hold a roll: it is not reused.
  const clean = el.isConnected
  resetAnim(el)
  el.remove()
  if (clean && CHAR_POOL.length < CHAR_POOL_MAX) CHAR_POOL.push(el)
}

const cancelAnim = (el: HTMLElement) => {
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

type Paint = { opacity: string; transform: string; filter: string }
export type InkWord = {
  text: string
  /** Where its first glyph stands among the value's. */
  at: number
  glyphs: HTMLElement[]
  paint: (Paint | null)[]
  box: { left: number; top: number; width: number; height: number }
}

const paintOf = (glyph: HTMLElement): Paint | null => {
  if (!glyph.getAnimations().length && !glyph.hasAttribute('style')) return null
  const { opacity, transform, filter } = getComputedStyle(glyph)
  return { opacity, transform, filter }
}

/** A value's ink word by word, its spaces left out. `painted` reads a roll as it shows, not as it is laid out. */
export const inkWords = (root: ShadowRoot, rtl: boolean, painted = false): InkWord[] => {
  const out: InkWord[] = []
  let open: InkWord | null = null
  let at = 0
  for (const el of root.querySelectorAll<HTMLElement>('.section > .word')) {
    const all = [...el.children] as HTMLElement[]
    const glyphs = all.filter((char) => char.textContent !== SPACE)
    const text = glyphs.map((glyph) => glyph.textContent).join('')
    const paint = glyphs.map((glyph) => (painted ? paintOf(glyph) : null))
    const { left, top, width, height } = rectOf(el)
    const space = all.slice(glyphs.length).reduce((sum, char) => sum + rectOf(char).width, 0)
    // A kept word is already sliding by now, and where it lands is what is asked for.
    const { transform } = getComputedStyle(el)
    const slid = painted || transform === 'none' ? 0 : new DOMMatrixReadOnly(transform).m41
    const box = { left: left - slid + (rtl ? space : 0), top, width: width - space, height }
    // A kept run and the glyphs rolled in beside it are two boxes of one word, unless a line broke between them.
    if (open && text && Math.abs(open.box.top - top) < height * 0.5) {
      open.box.left = Math.min(open.box.left, box.left)
      open.box.width += box.width
      open.text += text
      open.glyphs.push(...glyphs)
      open.paint.push(...paint)
    } else if (text) out.push((open = { text, at, glyphs, paint, box }))
    if (space) open = null
    at += all.length
  }
  return out
}

export const onLines = (words: { box: { top: number; height: number } }[]) =>
  words.some(({ box }) => Math.abs(box.top - words[0].box.top) >= box.height * 0.5)

let clock: CSSNumberish | null = null

// Firefox stops the page's clock while nothing moves. A roll pinned to one that far behind is over before it shows,
// so it is left to start on the next frame.
const STOPPED_MS = 50

export const startClock = (now: number) => {
  const time = BROWSER ? document.timeline.currentTime : null
  clock = typeof time === 'number' && now - time > STOPPED_MS ? null : time
}

export const stopClock = () => {
  clock = null
}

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

const reconcileChildren = (parent: HTMLElement, nodes: HTMLElement[], start: number, end: number) => {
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
  // The page collapses these to a space before the element is defined, so they are one here too.
  value = value.replace(/\r\n|[\t\n\f\r]/g, ' ')
  const ascii = new Array<string>(value.length)
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code > 0x7f) {
      const result: string[] = []
      for (const item of segmenter.segment(value)) result.push(item.segment === ' ' ? SPACE : item.segment)
      return result
    }
    ascii[i] = code === 0x20 ? SPACE : value[i]
  }
  return ascii
}

const RUN_BAND = 2

const MIN_FLOAT_RUN = 2

const LETTER = /\p{L}/u

const GROUP_WIDTH = 2

// A hyphen straight after a letter or a digit joins a date, a range or a code; it is not a minus sign. Two dots make a
// version or an address, whose parts count one by one, and a comma and a space together part a list, not thousands.
const NUMBER =
  /(?:(?<![\p{L}\d])[-\u2212])?(?:\d(?:[,_' \u00A0\u202F]?\d)*(?:(?<!\.\d+)\.\d+(?!\.?\d))?|(?<!\d)\.\d+(?!\.?\d))/gu

const numbersOf = (value: string) => {
  const out: number[] = []
  for (const match of value.match(NUMBER) ?? []) {
    const n = parseFloat(match.replace(/[^\d.]/g, ''))
    if (Number.isFinite(n)) out.push(/^[-\u2212]/.test(match) ? -n : n)
  }
  return out
}

export const trendOf = (prev: string, next: string) => {
  const before = numbersOf(prev)
  const after = numbersOf(next)
  if (!before.length || before.length !== after.length) return 1
  for (let i = 0; i < before.length; i++) {
    if (after[i] !== before[i]) return after[i] > before[i] ? 1 : -1
  }
  return 1
}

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

  // new = old + shift, walking out from the flush suffix, nearer side first so ties travel least.
  const near = lenNew < lenOld ? 1 : -1
  for (let step = 0; step <= RUN_BAND * 2; step++) {
    const shift = lenNew - lenOld + ((step + 1) >> 1) * (step & 1 ? near : -near)
    const lo = shift < 0 ? start - shift : start
    let run = 0
    for (let i = Math.min(lenOld, lenNew - shift) - 1; i >= lo; i--) {
      if (prev[i].textContent === labels[i + shift]) {
        run++
        const travel = shift - anchor * (lenNew - lenOld)
        if (
          run > best &&
          run >= MIN_FLOAT_RUN &&
          Math.abs(travel) <= run + GROUP_WIDTH &&
          mayTravel(i, i + shift, travel)
        ) {
          best = run
          oldSuffix = i
          midEnd = i + shift
        }
      } else run = 0
      if (run + i - lo <= best) break
    }
  }

  return { prefixCount: start, suffixCount: best, oldSuffix, midEnd, labels }
}

const cubicBezierEase = (x1: number, y1: number, x2: number, y2: number) => {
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

const SAMPLES = 64
const curves = new Map<string, number[]>()

/** Any easing the browser accepts, read off an animation that is never played. */
const sampled = (easing: string) => {
  let stops = curves.get(easing)
  if (!stops) {
    const effect = new KeyframeEffect(null, null, { duration: SAMPLES, easing, fill: 'both' })
    const anim = new Animation(effect)
    stops = Array.from({ length: SAMPLES + 1 }, (_, i) => {
      anim.currentTime = i
      return effect.getComputedTiming().progress ?? 1
    })
    curves.set(easing, stops)
  }
  return stops
}

export const crossingFraction = (easing: string, target: number) => {
  const plain = easing.startsWith('linear(') && easing.endsWith(')') ? easing.slice(7, -1).split(',').map(Number) : []
  const stops = plain.length < 2 || plain.some(Number.isNaN) ? sampled(easing) : plain
  for (let i = 1; i < stops.length; i++) {
    if (stops[i] >= target) {
      const lo = stops[i - 1]
      const within = lo >= target ? 0 : (target - lo) / (stops[i] - lo)
      return (i - 1 + within) / (stops.length - 1)
    }
  }
  return 1
}

// Must match SHRINK_EASING.
export const shrinkEase = cubicBezierEase(0.65, 0, 0.35, 1)

export const easeAt = (ease: (t: number) => number, progress: number) => {
  let lo = 0
  let hi = 1
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2
    if (ease(mid) < progress) lo = mid
    else hi = mid
  }
  return hi
}
