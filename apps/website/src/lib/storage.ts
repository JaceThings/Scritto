type Area = 'localStorage' | 'sessionStorage'

// Storage throws when it is blocked or full; the value then lasts as long as the page.
const memory = new Map<string, string>()

export const read = (area: Area, key: string) => {
  const kept = memory.get(key)
  if (kept !== undefined) return kept
  try {
    return window[area].getItem(key)
  } catch {
    return null
  }
}

export const write = (area: Area, key: string, value: string) => {
  try {
    window[area].setItem(key, value)
    memory.delete(key)
  } catch {
    memory.set(key, value)
  }
}
