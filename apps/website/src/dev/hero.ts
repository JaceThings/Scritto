import type { Scritto } from '@scritto/core'
import '@scritto/core'

const HERO_VALUES = {
  mode: ['buy', 'rent', 'buy into a new development'],
  kind: ['a penthouse', 'an apartment', 'one of 2 kinds of home', 'a house of character', 'any kind of home'],
  where: ['Tas-Sliema', 'San Ġiljan or Tas-Sliema', 'one of 2 places', 'Il-Mosta', 'San Pawl il-Baħar', 'Malta or Gozo'],
} as const

type Slot = keyof typeof HERO_VALUES

const hosts = Object.fromEntries(
  (Object.keys(HERO_VALUES) as Slot[]).map((slot) => [slot, document.querySelector<Scritto>(`#${slot}`)!]),
) as Record<Slot, Scritto>

for (const slot of Object.keys(hosts) as Slot[]) {
  hosts[slot].setOptions({ respectMotionPreference: false })
  hosts[slot].update(HERO_VALUES[slot][0], false)
}

declare global {
  interface Window {
    __hero: { values: typeof HERO_VALUES; set: (slot: Slot, value: string, animate: boolean) => void }
  }
}

// The matrix check drives the hosts directly, so a run never waits on a menu.
window.__hero = { values: HERO_VALUES, set: (slot, value, animate) => hosts[slot].update(value, animate) }
