import type { NumericTextOptions, Transition, Trend, Value } from './types'
import {
  ServerSafeHTMLElement,
  createEl,
  getRect,
  BROWSER,
  flip,
  isReducedMotion,
  diff,
  reconcileChildren,
  resetAnim,
  finishIdentityAnim,
} from './helpers'
import { CONFIG, DEFAULT_TRANSITION, SPACE, STYLES } from './const'

let styleSheet: CSSStyleSheet
if (BROWSER) {
  styleSheet = new CSSStyleSheet()
  styleSheet.replaceSync(STYLES)
}

class NumericText extends ServerSafeHTMLElement {
  private _prefix: HTMLElement
  private _middle: HTMLElement
  private _suffix: HTMLElement

  private _chars: HTMLElement[] = []
  private _exitingChars: [el: HTMLElement, left: number][] = []

  private _isRTL: boolean = false

  private _value: string = ''
  private _prevValue: string = ''

  public transition: Transition = DEFAULT_TRANSITION
  public trend: Trend = 0
  public respectMotionPreference: boolean = true

  constructor() {
    super()

    const shadow = this.attachShadow({ mode: 'open' })
    if (styleSheet) shadow.adoptedStyleSheets = [styleSheet]

    this._prefix = createEl('span', 'section')
    this._middle = createEl('span', 'section')
    this._suffix = createEl('span', 'section')

    shadow.append(this._prefix, this._middle, this._suffix)
  }

  connectedCallback() {
    this._isRTL = getComputedStyle(this).direction === 'rtl'
    this._render(false)
  }

  disconnectedCallback() {
    // Do not retain animations or absolutely-positioned exit groups while the
    // host is detached. connectedCallback() will render the current value.
    this._resetActiveAnimations()
  }

  get value() {
    return this._value
  }
  set value(v: Value) {
    this.update(v, false)
  }

  update(v: Value, withAnimation = true) {
    v = v + ''
    if (v === this._value) return

    this._prevValue = this._value
    this._value = v

    const shouldAnimate = withAnimation && !(this.respectMotionPreference && isReducedMotion())
    this._render(shouldAnimate)
  }

  setOptions(opts: NumericTextOptions) {
    if (opts.transition) this.transition = { ...DEFAULT_TRANSITION, ...opts.transition }
    if (typeof opts.trend === 'number') this.trend = opts.trend
    if (typeof opts.respectMotionPreference === 'boolean') this.respectMotionPreference = opts.respectMotionPreference
  }

  private _render(animate: boolean) {
    const { prefixCount, suffixCount, labels } = diff(this._chars, this._value)

    // A reconnect or an option-only first render can reach here with no value
    // change. Preserve the nodes, but settle any animations left by a detach or
    // a delayed finish callback before returning.
    if (prefixCount === this._chars.length && prefixCount === labels.length) {
      this._resetActiveAnimations()
      return
    }

    const newMiddleLen = labels.length - prefixCount - suffixCount
    const oldSuffixStart = this._chars.length - suffixCount
    const totalLen = labels.length
    const newSuffixStart = prefixCount + newMiddleLen

    if (!animate) {
      this._resetActiveAnimations()
      const nextChars = new Array<HTMLElement>(totalLen)

      for (let i = 0; i < prefixCount; i++) nextChars[i] = this._chars[i]
      for (let i = 0; i < newMiddleLen; i++) {
        nextChars[prefixCount + i] = createEl('span', 'char', labels[prefixCount + i])
      }
      for (let i = 0; i < suffixCount; i++) {
        nextChars[newSuffixStart + i] = this._chars[oldSuffixStart + i]
      }

      reconcileChildren(this._prefix, nextChars, 0, prefixCount)
      reconcileChildren(this._middle, nextChars, prefixCount, newSuffixStart)
      reconcileChildren(this._suffix, nextChars, newSuffixStart, totalLen)

      this._chars = nextChars
      return
    }

    let trend = this.trend
    if (!trend) {
      const c = parseFloat(this._value)
      const p = parseFloat(this._prevValue)
      trend = !isNaN(c) && !isNaN(p) ? (c > p ? 1 : -1) : 1
    }

    // Read the complete old layout before any DOM/style writes.
    const oldPrefixRect = getRect(this._prefix)
    const oldMiddleRect = getRect(this._middle)
    const oldSuffixRect = getRect(this._suffix)

    let exitingX = 0
    if (prefixCount < oldSuffixStart) {
      const exitingAnchor = this._chars[prefixCount]
      const parent = exitingAnchor.parentElement!
      const parentRect =
        parent === this._prefix ? oldPrefixRect : parent === this._suffix ? oldSuffixRect : oldMiddleRect

      if (this._isRTL) exitingX = parentRect.left + exitingAnchor.offsetLeft + exitingAnchor.offsetWidth
      else exitingX = parentRect.left + exitingAnchor.offsetLeft
    }

    // Current characters can be retained as the next prefix/suffix. Cancelling
    // them would remove an animation that baseline still exposes in-flight and
    // can synchronously mutate exit-group bookkeeping. They have no inline
    // animation styles, so reuse does not carry stale geometry; their old fill
    // effect is harmless until it is replaced or finishes at identity.

    const nextChars = new Array<HTMLElement>(totalLen)
    const exitingNodes = new Array<HTMLElement>(oldSuffixStart - prefixCount)
    for (let i = 0; i < prefixCount; i++) nextChars[i] = this._chars[i]
    for (let i = prefixCount; i < oldSuffixStart; i++) {
      exitingNodes[i - prefixCount] = this._chars[i]
    }

    const newMiddleNodes = new Array<HTMLElement>(newMiddleLen)
    for (let i = 0; i < newMiddleLen; i++) {
      const el = createEl('span', 'char', labels[prefixCount + i])
      newMiddleNodes[i] = el
      nextChars[prefixCount + i] = el
    }

    for (let i = 0; i < suffixCount; i++) {
      nextChars[newSuffixStart + i] = this._chars[oldSuffixStart + i]
    }

    if (exitingNodes.length) {
      const group = createEl('span')
      group.toggleAttribute('inert', true)
      for (let i = 0; i < exitingNodes.length; i++) group.appendChild(exitingNodes[i])

      const newExitEntry = [group, exitingX] as [HTMLElement, number]
      this._exitingChars.push(newExitEntry)
      this.shadowRoot!.appendChild(group)

      let active = exitingNodes.length
      const exitStagger = this._getStagger(exitingNodes)
      for (let i = 0; i < exitingNodes.length; i++) {
        const node = exitingNodes[i]
        this._animateChar(node, true, trend, i * exitStagger, () => {
          node.remove()
          if (--active === 0) {
            group.remove()
            const idx = this._exitingChars.indexOf(newExitEntry)
            if (idx !== -1) this._exitingChars.splice(idx, 1)
          }
        })
      }
    }

    reconcileChildren(this._prefix, nextChars, 0, prefixCount)
    reconcileChildren(this._middle, nextChars, prefixCount, newSuffixStart)
    reconcileChildren(this._suffix, nextChars, newSuffixStart, totalLen)
    this._chars = nextChars

    resetAnim(this._prefix)
    resetAnim(this._suffix)

    // One style/layout flush serves both post-mutation reads.
    const newPrefixRect = getRect(this._prefix)
    const newSuffixRect = getRect(this._suffix)

    const exitingEdge = this._isRTL ? newPrefixRect.right : newPrefixRect.left
    for (let i = 0; i < this._exitingChars.length; i++) {
      const [el, x] = this._exitingChars[i]
      el.style.transform = `translateX(${x - exitingEdge}px)`
    }

    const enterStagger = this._getStagger(newMiddleNodes)
    for (let i = 0; i < newMiddleLen; i++) {
      this._animateChar(newMiddleNodes[i], false, trend, i * enterStagger)
    }

    const pDx = this._getEdgeDx(oldPrefixRect, newPrefixRect, oldMiddleRect, true)
    const sDx = this._getEdgeDx(oldSuffixRect, newSuffixRect, oldMiddleRect, false)

    flip(this._prefix, pDx, this.transition, true)
    flip(this._suffix, sDx, this.transition, true)
  }

  private _resetActiveAnimations() {
    resetAnim(this._prefix)
    resetAnim(this._suffix)
    for (let i = 0; i < this._chars.length; i++) resetAnim(this._chars[i])

    // Exit nodes are no longer in _chars. Explicitly cancel and remove them so
    // a reconnect or a non-animated/no-op render cannot leave an inert orphan.
    const exitingChars = this._exitingChars
    this._exitingChars = []
    for (let i = 0; i < exitingChars.length; i++) {
      const group = exitingChars[i][0]
      const nodes = group.querySelectorAll<HTMLElement>('.char')
      for (let j = 0; j < nodes.length; j++) resetAnim(nodes[j])
      group.remove()
    }
  }

  private _getStagger(nodes: HTMLElement[]) {
    let animatingCount = 0
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].textContent !== SPACE) {
        animatingCount++
      }
    }

    return (this.transition.duration * CONFIG.stagger) / (animatingCount || 1)
  }

  private _getEdgeDx(oldRect: DOMRect, newRect: DOMRect, oldMiddle: DOMRect, isPrefix: boolean) {
    if (this._isRTL === isPrefix) {
      const oldEdge = oldRect.width ? oldRect.right : oldMiddle.right
      return oldEdge - newRect.right
    } else {
      const oldEdge = oldRect.width ? oldRect.left : oldMiddle.left
      return oldEdge - newRect.left
    }
  }

  private _animateChar(el: HTMLElement, isOut: boolean, trend: number, delay: number, onFinish?: () => void) {
    if (el.textContent === SPACE) {
      if (isOut && onFinish) setTimeout(onFinish, this.transition.duration + delay)
      return
    }

    const m = isOut ? -1 : 1
    const transform = `translateY(${m * trend * CONFIG.y}em) scale(${CONFIG.scale}) rotateZ(${CONFIG.rotate}deg)`
    const filter = `blur(${CONFIG.blur}em)`
    const frames: PropertyIndexedKeyframes = {
      opacity: isOut ? 0 : [0, 1],
      transform: isOut ? transform : [transform, ''],
      filter: isOut ? filter : [filter, ''],
    }

    const anim = el.animate(frames, {
      duration: this.transition.duration,
      easing: this.transition.easing,
      fill: 'both',
      delay,
    })
    if (onFinish) {
      // A cancelled exit must account for its node too; otherwise the group's
      // active count never reaches zero and its absolute-positioned glyphs can
      // survive indefinitely. Guard against engines dispatching both events.
      let cleaned = false
      const cleanup = () => {
        if (cleaned) return
        cleaned = true
        onFinish()
      }
      anim.onfinish = cleanup
      anim.oncancel = cleanup
    } else {
      // Enter animations end at the explicit identity styles in STYLES. Keep
      // fill:both for stagger delays, then release the effect without resolving
      // and committing old composited geometry.
      anim.onfinish = finishIdentityAnim
    }
  }
}

if (BROWSER && !customElements.get('numeric-text')) {
  customElements.define('numeric-text', NumericText)
}

declare global {
  interface HTMLElementTagNameMap {
    'numeric-text': NumericText
  }
}

export type * from './types'
export { NumericText, BROWSER }
