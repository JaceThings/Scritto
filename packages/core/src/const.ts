import type { Transition } from './types'

export const SPACE = '\u00A0'
export const CONFIG = {
  y: 0.35,
  scale: 0.6,
  blur: 0.1,
  rotate: 2,
  stagger: 0.3,
}

export const DEFAULT_TRANSITION: Transition = {
  duration: 550,
  easing:
    'linear(0,.1052,.3155,.532,.7112,.8414,.9265,.9765,1.0023,1.013,1.0151,1.0133,1.01,1.0068,1.0041,1.0022,1.001,1)',
}

export const BOUNCE_TRANSITION: Transition = {
  duration: 550,
  easing:
    'linear(0,0.0843,0.2682,0.4765,0.6659,0.8165,0.9238,0.9918,1.0289,1.044,1.0453,1.039,1.0298,1.0204,1.0123,1.0062,1.0021,1)',
}

export const SHRINK_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'
export const WIDTH_ANIM = 'scritto-width'

const EDGE_FADE_EM = 0.3
const EDGE_FADE = `${EDGE_FADE_EM}em`
const EDGE_SLACK = 0.4
export const BLOCK_SLACK_EM = 0.5

export const fontPx = (el: HTMLElement) => parseFloat(getComputedStyle(el).fontSize) || 16
export const edgeFadePx = (el: HTMLElement) => fontPx(el) * EDGE_FADE_EM
export const edgeSlackPx = (el: HTMLElement) => fontPx(el) * EDGE_SLACK
export const blockSlackPx = (el: HTMLElement) => fontPx(el) * BLOCK_SLACK_EM

const ROOM = 'var(--scritto-exit-room, 0px)'
export const FLOW_SLACK_VAR = '--scritto-flow-slack'
export const FLOW_FADE_VAR = '--scritto-flow-fade'
export const WIPE_VAR = '--scritto-exit-wipe'
export const WIPE_FADE_VAR = '--scritto-exit-wipe-fade'
const WIPE = `var(${WIPE_VAR}, 0px)`
const WIPE_FADE = `var(${WIPE_FADE_VAR}, ${EDGE_FADE})`

// Overscaled vertically: a band only cuts horizontally, so descenders and blur keep their ink.
const mask = (stops: string, overscale = false) =>
  ['-webkit-', ''].map(
    (p) => `
    ${p}mask-image: linear-gradient(90deg, ${stops});
    ${p}mask-repeat: no-repeat;` +
      (overscale
        ? `
    ${p}mask-size: 100% 400%;
    ${p}mask-position: 0 50%;`
        : ''),
  ).join('')

const clipRules = () => {
  const sides: [value: string, start: boolean, end: boolean, inset: string][] = [
    ['', false, true, ` - var(${FLOW_SLACK_VAR}, 0px)`],
    ['end', false, true, ''],
    ['start', true, false, ''],
    ['both', true, true, ''],
  ]
  return sides
    .flatMap(([value, start, end, inset]) =>
      [false, true].map((rtl) => {
        const host = `[data-shrink-clip='${value}']${rtl ? ':dir(rtl)' : ''}`
        const [left, right] = rtl ? [end, start] : [start, end]
        const leftInset = rtl && inset ? inset.replace(' - ', ' + ') : ''
        const rightInset = rtl ? '' : inset
        const fade = inset ? `var(${FLOW_FADE_VAR}, ${EDGE_FADE})` : EDGE_FADE
        const stops = [
          left
            ? leftInset
              ? `transparent calc(${ROOM}${leftInset}), #000 calc(${ROOM}${leftInset} + ${fade})`
              : `transparent ${ROOM}, #000 calc(${ROOM} + ${EDGE_FADE})`
            : '#000 0',
          right
            ? `#000 calc(100% - ${ROOM}${rightInset} - ${fade}), transparent calc(100% - ${ROOM}${rightInset})`
            : '#000 100%',
        ].join(', ')
        return `
  :host(${host}) .exits {${mask(stops, true)}
    padding: ${BLOCK_SLACK_EM}em ${ROOM} !important;
    margin-block: -${BLOCK_SLACK_EM}em !important;
    inset-inline-start: calc(-1 * ${ROOM});
  }
  :host(${host}) .exits > [inert] {
    inset-inline-start: ${ROOM};
  }`
      }),
    )
    .join('')
}

const TO_END = `#000 0, #000 calc(100% - ${WIPE} - ${WIPE_FADE}), transparent calc(100% - ${WIPE})`
const TO_START = `transparent ${WIPE}, #000 calc(${WIPE} + ${WIPE_FADE}), #000 100%`

const wipeRules = () =>
  [false, true]
    .map(
      (rtl) => `
  .exits > [inert][data-wipe]${rtl ? ':dir(rtl)' : ''} {${mask(rtl ? TO_START : TO_END)}
    padding: ${BLOCK_SLACK_EM}em !important;
    margin: -${BLOCK_SLACK_EM}em !important;
  }`,
    )
    .join('') +
  [false, true]
    .map(
      (rtl) => `
  .exits > [inert][data-wipe='start']${rtl ? ':dir(rtl)' : ''} {${mask(rtl ? TO_END : TO_START)}
  }`,
    )
    .join('')

export const STYLES = `
  :host {
    position: relative;
    display: inline;
    box-sizing: border-box;
    white-space: nowrap !important;
    isolation: isolate;
    vertical-align: baseline;
  }
  :host([data-wrap]) {
    white-space: normal !important;
  }
  .exits {
    position: absolute;
    inset-inline-start: 0;
    width: 100%;
    display: inline-flex !important;
    z-index: 2;
    pointer-events: none;
  }
  .exits::before {
    content: "\\200B";
  }
${clipRules()}${wipeRules()}
  span {
    margin: 0 !important;
    padding: 0 !important;
    text-indent: 0;
    transform-origin: center;
  }
  .exits > [inert] {
    position: absolute !important;
    display: inline-flex !important;
    inset-inline-start: 0;
  }
  /* Inline, not inline-flex, so a long value can still break. */
  .section {
    position: relative !important;
    display: inline !important;
    transform: none;
    z-index: 1;
  }
  .word {
    display: inline-block !important;
    white-space: nowrap !important;
  }
  /* Inline-block, or its zero-width space swallows the real space after the host. */
  .section:empty {
    display: inline-block !important;
  }
  .section:empty::before {
    content: "\\200B";
  }
  .char {
    display: inline-block !important;
    opacity: 1;
    transform: none;
    filter: none;
    white-space: pre !important;
  }`

export const GHOST_TYPE = [
  'color',
  'direction',
  'font-family',
  'font-size',
  'font-stretch',
  'font-style',
  'font-weight',
  'font-variant',
  'font-feature-settings',
  'font-variation-settings',
  'font-optical-sizing',
  'font-kerning',
  'letter-spacing',
  'line-height',
  'text-transform',
  'word-spacing',
]
