import type { Transition } from './types'
import { SPACE } from './const'

export const BROWSER = typeof window !== 'undefined'
export const ServerSafeHTMLElement = BROWSER ? HTMLElement : (class {} as unknown as typeof HTMLElement)
let reducedMotionQuery: MediaQueryList | undefined
export const isReducedMotion = () => {
  if (!BROWSER) return false
  return (reducedMotionQuery ??= window.matchMedia('(prefers-reduced-motion: reduce)')).matches
}

export const createEl = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string) => {
  const el = document.createElement(tag)
  el.setAttribute('aria-hidden', 'true')
  if (className) el.className = className
  if (text) el.textContent = text
  return el
}

export const getRect = (el: HTMLElement) => el.getBoundingClientRect()

export const cancelAnim = (el: HTMLElement) => {
  for (const a of el.getAnimations()) a.cancel()
}

/** Settle an element that is about to be reused. */
export const resetAnim = (el: HTMLElement) => {
  cancelAnim(el)
  el.style.removeProperty('opacity')
  el.style.removeProperty('transform')
  el.style.removeProperty('filter')
  if (!el.getAttribute('style')) el.removeAttribute('style')
}

/**
 * Release a finished effect back to the underlying identity CSS.
 *
 * commitStyles() is intentionally not used here. Its value is resolved from
 * the animation's old composited state, which is unsafe to write back after a
 * saturated main thread has queued the finish event. Enter and FLIP effects
 * both end at the identity already declared by STYLES.
 */
export const finishIdentityAnim = (event: AnimationPlaybackEvent) => {
  const anim = event.currentTarget as Animation
  // A render may have cancelled this animation while its finish event was
  // queued. In that case it must not touch a node which may now be reused.
  if (anim.playState !== 'finished') return

  anim.cancel()
}

export const flip = (el: HTMLElement, dx: number, transition: Transition, alreadyCancelled = false) => {
  if (!dx) return
  if (!alreadyCancelled) cancelAnim(el)
  const anim = el.animate(
    { transform: [`translateX(${dx}px)`, ''] },
    {
      duration: transition.duration,
      easing: transition.easing,
      fill: 'both',
    },
  )
  anim.onfinish = finishIdentityAnim
}

/** Reconcile an array range without allocating slices or moving nodes already in place. */
export const reconcileChildren = (parent: HTMLElement, nodes: HTMLElement[], start: number, end: number) => {
  let current = parent.firstChild

  for (let i = start; i < end; i++) {
    const node = nodes[i]
    if (node === current) {
      current = current.nextSibling
    } else {
      parent.insertBefore(node, current)
    }
  }

  while (current) {
    const next = current.nextSibling
    current.remove()
    current = next
  }
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const splitGraphemes = (value: string): string[] => {
  // Numeric values and the overwhelmingly common UI-text case do not need the
  // considerably more expensive Segmenter iterator. ASCII code units are
  // always complete grapheme clusters; all Unicode input keeps the exact
  // Segmenter path.
  const ascii = new Array<string>(value.length)
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code > 0x7f || (code === 0x0d && value.charCodeAt(i + 1) === 0x0a)) {
      const result: string[] = []
      for (const item of segmenter.segment(value)) {
        result.push(item.segment === ' ' ? SPACE : item.segment)
      }
      return result
    }
    ascii[i] = code === 0x20 ? SPACE : value[i]
  }
  return ascii
}

export const diff = (prev: HTMLElement[], newValue: string) => {
  const labels = splitGraphemes(newValue)

  const lenOld = prev.length
  const lenNew = labels.length

  // 1. PREFIX SCAN
  let start = 0
  while (start < lenOld && start < lenNew && prev[start].textContent === labels[start]) {
    start++
  }

  // 2. SUFFIX SCAN
  let end = 0
  const maxSuffix = Math.min(lenOld - start, lenNew - start)
  while (end < maxSuffix) {
    if (prev[lenOld - 1 - end].textContent !== labels[lenNew - 1 - end]) break
    end++
  }

  return { prefixCount: start, suffixCount: end, labels }
}
