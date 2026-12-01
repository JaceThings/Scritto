export type Value = string | number

export type Transition = {
  duration: number
  easing: string
}

export type Trend = -1 | 0 | 1

/** `auto` fades ghosts only where they would reach a neighbour or leave the value's visible box. */
export type EdgeFade = 'auto' | 'always' | 'never'

export type ScrittoOptions = {
  transition?: Partial<Transition>
  trend?: Trend
  respectMotionPreference?: boolean
  bounce?: boolean
  edgeFade?: EdgeFade
}

export type ScrittoProps = ScrittoOptions & {
  value: Value
  animated?: boolean
}
