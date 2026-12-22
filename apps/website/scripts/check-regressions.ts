// Guards every core bug fixed in this sweep so none comes back: text already
// in the tag seeds the value, same-tick updates read their direction from the
// value on show, a roll survives landing back on the same text, date and range
// hyphens are not minus signs, versions, bare decimals and lists count number
// by number, page overflow does not clip animation, an empty value flush with
// the edge rolls in, a background tab piles up no ghosts, a roll runs in full
// when the page clock has stopped, re-centred rides clear on landing, a moved
// flow keeps its words whole and leaves svg, style and textarea alone, a
// detached host never revives a pooled glyph, the value is named for screen
// readers, a value inside another shadow root sees its clip, one whose
// direction changes later follows it, a newline or tab draws as a space, each
// value has its own transition object, and a custom easing keeps old and new
// ink apart. Run with `bun run check:regressions`.
import { chromium, type Page } from 'playwright'

const bundle = await Bun.build({
  entrypoints: [`${import.meta.dir}/../../../packages/core/src/index.ts`],
  format: 'esm',
})
if (!bundle.success) throw new Error('could not bundle @scritto/core')
const core = await bundle.outputs[0].text()

type Check = [name: string, run: (page: Page) => Promise<[unknown, unknown]>]
const cases: Check[] = []
const addCase = (name: string, run: (page: Page) => Promise<[unknown, unknown]>) => {
  cases.push([name, run])
}

const load = async (page: Page, html: string, css = '') => {
  await page.setContent(`<!doctype html><style>body{margin:20px;font:20px monospace}${css}</style>${html}`)
  await page.addScriptTag({ type: 'module', content: `${core};window.ready = 1` })
  await page.waitForFunction('window.ready')
}

const shownScript = `window.shown = (el) => [...el.shadowRoot.querySelectorAll('.section .char')].map((char) => char.textContent).join('').replace(/\\u00a0/g, ' ')`

addCase('seed: text in the tag is the starting value', async (page) => {
  await load(page, '<scritto-text id="a">0</scritto-text>')
  await page.evaluate(shownScript)
  const got = await page.evaluate(async () => {
    const el = document.querySelector('#a') as any
    const first = [el.value, (window as any).shown(el)]
    el.update('1')
    await 0
    await new Promise((resolve) => setTimeout(resolve, 50))
    return [...first, el.textContent]
  })
  return [got, ['0', '0', '1']]
})

addCase('seed: clone keeps its value', async (page) => {
  await load(page, '<scritto-text id="a"></scritto-text>')
  await page.evaluate(shownScript)
  const got = await page.evaluate(() => {
    const el = document.querySelector('#a') as any
    el.value = '42'
    const clone = el.cloneNode(true)
    document.body.append(clone)
    return [clone.value, (window as any).shown(clone), clone.textContent]
  })
  return [got, ['42', '42', '42']]
})

addCase('flow: moving it does not nest its words', async (page) => {
  await load(
    page,
    '<div id="x"><scritto-flow id="f">You have <scritto-text></scritto-text> new messages.</scritto-flow></div><div id="y"></div>',
  )
  const got = await page.evaluate(() => {
    const flow = document.querySelector('#f')!
    const wordCount = () => flow.querySelectorAll('[data-word]').length
    const before = wordCount()
    document.querySelector('#y')!.append(flow)
    document.querySelector('#x')!.append(flow)
    return [before, wordCount(), flow.querySelectorAll('[data-word] [data-word]').length]
  })
  return [got, [4, 4, 0]]
})

const trendDirection = (from: string, ...to: string[]) => async (page: Page) => {
  await load(page, '<scritto-text id="a"></scritto-text>')
  return page.evaluate(
    async ([from, to]: [string, string[]]) => {
      const el = document.querySelector('#a') as any
      el.value = from
      for (const value of to) el.update(value)
      await new Promise((resolve) => setTimeout(resolve, 30))
      const frame = [...el.shadowRoot.querySelectorAll('.section .char')]
        .flatMap((char: any) => char.getAnimations())
        .flatMap((anim: any) => anim.effect.getKeyframes())
        .map((keyframe: any) => keyframe.transform)
        .find((transform: string) => /translateY/.test(transform))
      return /translateY\(-/.test(frame) ? 'down' : 'up'
    },
    [from, to] as [string, string[]],
  )
}

addCase('trend: same-tick updates read direction from the shown value', async (page) => {
  return [await trendDirection('9', '5', '7')(page), 'down']
})

const TREND_CASES: [from: string, to: string, want: 'up' | 'down'][] = [
  ['2024-01-05', '2024-01-06', 'up'],
  ['10-20', '10-21', 'up'],
  ['SKU-5', 'SKU-6', 'up'],
  ['-5', '-6', 'down'],
  ['$-5', '$-4', 'up'],
  ['3 -5', '3 -6', 'down'],
  ['−5', '−6', 'down'],
  ['1,000', '999', 'down'],
  ['5 - 3', '5 - 4', 'up'],
  ['555-0100', '555-0101', 'up'],
  ['1.9.0', '1.10.0', 'up'],
  ['1.10.0', '1.9.0', 'down'],
  ['10.0.0.9', '10.0.0.10', 'up'],
  ['.95', '1.05', 'up'],
  ['1.05', '.95', 'down'],
  ['9, 10', '10, 9', 'up'],
  ['1,999', '2,000', 'up'],
]
for (const [from, to, want] of TREND_CASES) {
  addCase(`trend: ${from} -> ${to}`, async (page) => {
    return [await trendDirection(from, to)(page), want]
  })
}

addCase('onscreen: body{overflow-x:hidden} with a 100% tall body, scrolled', async (page) => {
  await load(
    page,
    '<div style="height:3000px"></div><scritto-text id="a"></scritto-text><div style="height:3000px"></div>',
    'html,body{height:100%}body{overflow-x:hidden}',
  )
  const got = await page.evaluate(async () => {
    const el = document.querySelector('#a') as any
    el.value = '1'
    el.scrollIntoView()
    let animate: any
    el.addEventListener('scrittochange', (event: any) => {
      animate = event.detail.animate
    })
    el.update('2')
    await new Promise((resolve) => setTimeout(resolve, 20))
    return animate
  })
  return [got, true]
})

addCase('onscreen: html{overflow-x:hidden;height:100%}, scrolled', async (page) => {
  await load(
    page,
    '<div style="height:3000px"></div><scritto-text id="a"></scritto-text><div style="height:3000px"></div>',
    'html{height:100%;overflow-x:hidden}',
  )
  const got = await page.evaluate(async () => {
    const el = document.querySelector('#a') as any
    el.value = '1'
    el.scrollIntoView()
    let animate: any
    el.addEventListener('scrittochange', (event: any) => {
      animate = event.detail.animate
    })
    el.update('2')
    await new Promise((resolve) => setTimeout(resolve, 20))
    return animate
  })
  return [got, true]
})

addCase('onscreen: empty value at x=0', async (page) => {
  await load(page, '<scritto-text id="a"></scritto-text>', 'body{margin:0}')
  const got = await page.evaluate(async () => {
    const el = document.querySelector('#a') as any
    let animate: any
    el.addEventListener('scrittochange', (event: any) => {
      animate = event.detail.animate
    })
    el.update('2')
    await new Promise((resolve) => setTimeout(resolve, 20))
    return animate
  })
  return [got, true]
})

addCase('background: an update in a hidden tab sets the value without a roll', async (page) => {
  await load(page, '<scritto-text id="a"></scritto-text>')
  const got = await page.evaluate(async () => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    const el = document.querySelector('#a') as any
    el.value = '1'
    let animate: any
    el.addEventListener('scrittochange', (event: any) => {
      animate = event.detail.animate
    })
    el.update('2')
    await new Promise((resolve) => setTimeout(resolve, 20))
    return [animate, el.value, el.shadowRoot.querySelector('.exits').children.length]
  })
  return [got, [false, '2', 0]]
})

addCase('clock: a roll runs in full when the page clock has stopped, as firefox does when idle', async (page) => {
  await load(page, '<scritto-text id="a"></scritto-text>')
  const got = await page.evaluate(async () => {
    const el = document.querySelector('#a') as any
    el.value = '5'
    const stopped = performance.now() - 900
    Object.defineProperty(document.timeline, 'currentTime', { configurable: true, get: () => stopped })
    el.update('6')
    await new Promise((resolve) => setTimeout(resolve, 100))
    return el.shadowRoot.querySelectorAll('.exits .char').length
  })
  return [got, 1]
})

addCase('interrupt: a same-tick there-and-back leaves the roll running', async (page) => {
  await load(page, '<scritto-text id="a"></scritto-text>')
  const got = await page.evaluate(async () => {
    const el = document.querySelector('#a') as any
    el.value = '100'
    el.update('200')
    await new Promise((resolve) => setTimeout(resolve, 120))
    const state = () => [
      el.shadowRoot.querySelectorAll('.exits .char').length,
      el.shadowRoot.getAnimations().length > 0,
    ]
    const was = state()
    el.update('201')
    el.update('200')
    await new Promise((resolve) => setTimeout(resolve, 20))
    return [...was, ...state()]
  })
  return [got, [1, true, 1, true]]
})

addCase('wrap: an interrupted growing value stays on its line', async (page) => {
  await load(page, '<p><scritto-text id="a"></scritto-text></p>')
  const got = await page.evaluate(async () => {
    const el = document.querySelector('#a') as any
    el.value = '1 item'
    const height = el.getBoundingClientRect().height
    el.update('1000 items')
    await new Promise((resolve) => setTimeout(resolve, 120))
    el.update('2000 items')
    let most = 0
    const started = performance.now()
    while (performance.now() - started < 900) {
      await new Promise(requestAnimationFrame)
      most = Math.max(most, el.getBoundingClientRect().height)
    }
    return most <= height * 1.2
  })
  return [got, true]
})

addCase('flow: svg text and style inside a flow survive', async (page) => {
  await load(
    page,
    '<scritto-flow><style>.q{color:rgb(1,2,3)}</style><svg width=80 height=20><text id=t y=15>label</text></svg><i class=q id=q>x</i> <textarea id=ta>two words</textarea> <scritto-text></scritto-text></scritto-flow>',
  )
  const got = await page.evaluate(() => [
    document.querySelector('#t')!.getBoundingClientRect().width > 10,
    getComputedStyle(document.querySelector('#q')!).color,
    (document.querySelector('#ta') as any).value,
  ])
  return [got, [true, 'rgb(1, 2, 3)', 'two words']]
})

addCase('settle: a re-centred value leaves no animation behind', async (page) => {
  await load(page, '<div style="text-align:center;width:400px"><scritto-text id="a"></scritto-text></div>')
  const got = await page.evaluate(async () => {
    const el = document.querySelector('#a') as any
    el.setOptions({ transition: { duration: 200 } })
    el.value = '10 : 20'
    el.update('10 : 2,000')
    await new Promise((resolve) => setTimeout(resolve, 1200))
    return el.shadowRoot.getAnimations().length
  })
  return [got, 0]
})

addCase('detach: a pooled glyph never brings an old roll back', async (page) => {
  await load(page, '<scritto-text id="a"></scritto-text><scritto-text id="b"></scritto-text>')
  const got = await page.evaluate(async () => {
    const first = document.querySelector('#a') as any
    const second = document.querySelector('#b') as any
    first.value = 'abcd'
    first.update('wxyz')
    await new Promise((resolve) => setTimeout(resolve, 120))
    first.remove()
    second.value = 'hijklmnop'
    await new Promise((resolve) => setTimeout(resolve, 20))
    return [
      second.shadowRoot.getAnimations().length,
      [...second.shadowRoot.querySelectorAll('.char')].every((char: any) => getComputedStyle(char).opacity === '1'),
    ]
  })
  return [got, [0, true]]
})

addCase('a11y: the value is named for screen readers', async (page) => {
  await load(
    page,
    '<scritto-text id="a">1,204</scritto-text><scritto-text id="w" role="text" aria-label="x">1,204</scritto-text>',
  )
  await new Promise((resolve) => setTimeout(resolve, 100))
  const client = await page.context().newCDPSession(page)
  const { root } = await client.send('DOM.getDocument', { depth: -1, pierce: true })
  const axOf = async (selector: string) => {
    const { nodes } = await client.send('Accessibility.getFullAXTree')
    const { nodeId } = await client.send('DOM.querySelector', { nodeId: root.nodeId, selector })
    const { node } = await client.send('DOM.describeNode', { nodeId })
    const ax = nodes.find((entry: any) => entry.backendDOMNodeId === node.backendNodeId)
    return { name: ax?.name?.value, role: ax?.role?.value }
  }
  const before = await axOf('#a')
  await page.evaluate(() => {
    ;(document.querySelector('#a') as any).update('1,305')
    ;(document.querySelector('#w') as any).update('1,305')
  })
  await new Promise((resolve) => setTimeout(resolve, 100))
  const after = await axOf('#a')
  const author = await axOf('#w')
  await client.detach()
  return [
    [before.name, after.name, author.name, author.role !== 'image'],
    ['1,204', '1,305', 'x', true],
  ]
})

addCase('shadow: a value inside another shadow root sees the box that clips it', async (page) => {
  await load(
    page,
    '<div id="light" style="width:150px;overflow:hidden"></div><div id="shadow" style="width:150px;overflow:hidden"></div>',
  )
  const clip = await page.evaluate(async () => {
    const mk = (host: HTMLElement, inShadow: boolean) => {
      const el = document.createElement('scritto-text') as any
      if (inShadow) host.attachShadow({ mode: 'open' }).append(el)
      else host.append(el)
      el.setOptions({ respectMotionPreference: false, transition: { duration: 400 } })
      el.value = '1234567890'
      return el
    }
    const a = mk(document.querySelector('#light') as HTMLElement, false)
    const b = mk(document.querySelector('#shadow') as HTMLElement, true)
    await new Promise((resolve) => setTimeout(resolve, 60))
    const seen = { light: new Set<string>(), shadow: new Set<string>() }
    a.update('1')
    b.update('1')
    const started = performance.now()
    while (performance.now() - started < 350) {
      await new Promise(requestAnimationFrame)
      seen.light.add(a.getAttribute('data-shrink-clip') ?? 'none')
      seen.shadow.add(b.getAttribute('data-shrink-clip') ?? 'none')
    }
    return [seen.light.has('end'), seen.shadow.has('end')]
  })
  await page.setContent('')
  await load(
    page,
    '<div id="light" style="height:40px;overflow:hidden;position:relative"></div><div id="shadow" style="height:40px;overflow:hidden;position:relative"></div>',
  )
  const offscreen = await page.evaluate(async () => {
    const mk = (host: HTMLElement, inShadow: boolean) => {
      const el = document.createElement('scritto-text') as any
      el.style.position = 'absolute'
      el.style.top = '300px'
      if (inShadow) host.attachShadow({ mode: 'open' }).append(el)
      else host.append(el)
      el.setOptions({ respectMotionPreference: false, transition: { duration: 400 } })
      el.value = '1'
      return el
    }
    const a = mk(document.querySelector('#light') as HTMLElement, false)
    const b = mk(document.querySelector('#shadow') as HTMLElement, true)
    await new Promise((resolve) => setTimeout(resolve, 60))
    const seen: any = {}
    a.addEventListener('scrittochange', (event: any) => {
      seen.light = event.detail.animate
    })
    b.addEventListener('scrittochange', (event: any) => {
      seen.shadow = event.detail.animate
    })
    a.update('2')
    b.update('2')
    await new Promise((resolve) => setTimeout(resolve, 40))
    return [seen.light, seen.shadow]
  })
  return [[...clip, ...offscreen], [true, true, false, false]]
})

addCase('rtl: a value follows a direction that changes after connect', async (page) => {
  await load(page, '<div id="c" style="width:400px"><scritto-text id="a"></scritto-text></div>')
  const got = await page.evaluate(async () => {
    const c = document.querySelector('#c') as HTMLElement
    const a = document.querySelector('#a') as any
    const d = document.createElement('div')
    d.style.cssText = 'width:400px;direction:rtl'
    const b = document.createElement('scritto-text') as any
    d.append(b)
    document.body.append(d)
    a.setOptions({ respectMotionPreference: false, transition: { duration: 400 } })
    b.setOptions({ respectMotionPreference: false, transition: { duration: 400 } })
    a.value = '100'
    b.value = '100'
    await new Promise((resolve) => setTimeout(resolve, 60))
    c.style.direction = 'rtl'
    await new Promise((resolve) => requestAnimationFrame(resolve))
    a.update('1')
    b.update('1')
    await 0
    const snap = (el: any) => {
      const hasIndent = el
        .getAnimations()
        .some((anim: any) => anim.effect.getKeyframes().some((key: any) => key.textIndent !== undefined))
      const anims = [...el.getAnimations(), ...el.shadowRoot.getAnimations()]
      for (const anim of anims) {
        anim.pause()
        anim.currentTime = 100
      }
      const live = el.shadowRoot.querySelector('.section .char') as HTMLElement
      const left = Math.round(live.getBoundingClientRect().left)
      for (const anim of anims) anim.cancel()
      return { hasIndent, left }
    }
    const toggled = snap(a)
    const fresh = snap(b)
    return [toggled.hasIndent, fresh.hasIndent, Math.abs(toggled.left - fresh.left)]
  })
  return [got, [false, false, 0]]
})

addCase('newline: a newline or tab draws as a space', async (page) => {
  await load(page, '<scritto-text id="a"></scritto-text><span id="s" style="white-space:nowrap"></span>')
  const got = await page.evaluate(async () => {
    const el = document.querySelector('#a') as any
    const plain = document.querySelector('#s') as HTMLElement
    const widths: boolean[] = []
    const kept: boolean[] = []
    for (const [name, value] of [
      ['newline', 'a\nb'],
      ['crlf', 'a\r\nb'],
      ['tab', 'a\tb'],
      ['space', 'a b'],
    ] as const) {
      el.value = value
      plain.textContent = value
      await new Promise((resolve) => requestAnimationFrame(resolve))
      widths.push(
        Math.round(el.getBoundingClientRect().width) === Math.round(plain.getBoundingClientRect().width),
      )
      kept.push(el.value === value)
    }
    return [widths, kept]
  })
  return [
    got,
    [
      [true, true, true, true],
      [true, true, true, true],
    ],
  ]
})

addCase('transition: each value has its own transition object', async (page) => {
  await load(page, '<scritto-text id="a"></scritto-text><scritto-text id="b"></scritto-text>')
  const got = await page.evaluate(async () => {
    const a = document.querySelector('#a') as any
    const b = document.querySelector('#b') as any
    a.transition.duration = 123
    const fresh = document.createElement('scritto-text') as any
    const bDuration = b.transition.duration
    const freshDuration = fresh.transition.duration
    b.setOptions({ respectMotionPreference: false })
    b.value = '1'
    await new Promise((resolve) => setTimeout(resolve, 40))
    b.update('2')
    await 0
    const anim = [...b.shadowRoot.querySelectorAll('.section .char')]
      .flatMap((char: any) => char.getAnimations())[0]
    return [bDuration, freshDuration, anim?.effect.getTiming().duration]
  })
  return [got, [550, 550, 550]]
})

addCase('easing: a custom easing keeps old and new ink apart', async (page) => {
  await load(page, '<scritto-text id="a"></scritto-text>')
  const got = await page.evaluate(async () => {
    const el = document.querySelector('#a') as any
    const sample = async (easing: string) => {
      el.setOptions({ respectMotionPreference: false, transition: { duration: 400, easing } })
      el.value = '9'
      await new Promise((resolve) => setTimeout(resolve, 50))
      el.update('8')
      await 0
      const anims = [...el.getAnimations(), ...el.shadowRoot.getAnimations()]
      for (const anim of anims) {
        anim.pause()
        anim.currentTime = 150
      }
      const exit = el.shadowRoot.querySelector('.exits .char') as HTMLElement | null
      const enter = [...el.shadowRoot.querySelectorAll('.section .char')].find(
        (char: any) => char.textContent === '8',
      ) as HTMLElement | null
      const res = {
        exit: Number(exit ? getComputedStyle(exit).opacity : 0),
        enter: Number(enter ? getComputedStyle(enter).opacity : 0),
      }
      for (const anim of anims) anim.cancel()
      await new Promise((resolve) => setTimeout(resolve, 100))
      return res
    }
    const easeIn = await sample('ease-in')
    const def = await sample(
      'linear(0,.1052,.3155,.532,.7112,.8414,.9265,.9765,1.0023,1.013,1.0151,1.0133,1.01,1.0068,1.0041,1.0022,1.001,1)',
    )
    const round = (n: number) => Math.round(n * 100) / 100
    return [
      easeIn.exit > 0.1 && easeIn.enter > 0.1,
      def.exit > 0.1 && def.enter > 0.1,
      round(def.exit),
      round(def.enter),
    ]
  })
  return [got, [false, false, 0, 0.77]]
})

addCase('flow: script and math inside a flow are left whole', async (page) => {
  await load(
    page,
    '<scritto-flow><script type="application/json" id="s">{"a": 1}</script><math id="m"><mi id="mi">x</mi><mo>+</mo><mi>y</mi></math></scritto-flow><script type="application/json" id="s0">{"a": 1}</script>',
  )
  const got = await page.evaluate(() => {
    const s = document.querySelector('#s') as HTMLScriptElement
    const s0 = document.querySelector('#s0') as HTMLScriptElement
    return [
      s.text === s0.text,
      s.text,
      document.querySelector('#m')!.querySelectorAll('[data-word]').length,
      document.querySelector('#mi')!.querySelectorAll('[data-word]').length,
    ]
  })
  return [got, [true, '{"a": 1}', 0, 0]]
})

addCase('flow: an interrupted height ease folds the clip back', async (page) => {
  const text = (id: string, v: string) =>
    `You have <scritto-text id=${id}>${v}</scritto-text> unread messages in your inbox today and a tail of words.`
  await load(
    page,
    `<div style="width:160px"><scritto-flow id="fa">${text('a', '1,234,567,890')}</scritto-flow></div>
     <div style="width:160px"><scritto-flow id="fb">${text('b', '1,234,567,890')}</scritto-flow></div>
     <div style="width:160px"><scritto-flow id="fc">${text('c', '1,234,567,890')}</scritto-flow></div>
     <div id="dest" style="width:160px"></div>`,
  )
  const got = await page.evaluate(async () => {
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    const a = document.querySelector('#a') as any
    const b = document.querySelector('#b') as any
    const c = document.querySelector('#c') as any
    for (const host of [a, b, c]) host.setOptions({ respectMotionPreference: false, transition: { duration: 500 } })
    a.update('2')
    b.update('2')
    c.update('2')
    await wait(60)
    a.update('3', false)
    document.querySelector('#dest')!.appendChild(document.querySelector('#fb')!)
    const fc = document.querySelector('#fc') as HTMLElement
    const sc = fc.parentElement!
    const next = fc.nextSibling
    fc.remove()
    sc.insertBefore(fc, next)
    await wait(2000)
    const stuck = (flowId: string) => {
      const flow = document.querySelector('#' + flowId) as HTMLElement
      const clip = flow.querySelector(':scope > [data-wrap-clip]') as HTMLElement
      const over = clip.getBoundingClientRect().bottom - flow.getBoundingClientRect().bottom
      return over > 1 && clip.style.height !== ''
    }
    return [stuck('fa'), stuck('fb'), stuck('fc')]
  })
  return [got, [false, false, false]]
})

addCase('flow: a flow follows a direction that changes after connect', async (page) => {
  const text = (host: string) =>
    `The number is <scritto-text id=${host}>1</scritto-text> and it keeps rising all the time across lines.`
  await load(
    page,
    `<div id="wrap" style="width:200px"><scritto-flow id="A">${text('hA')}</scritto-flow></div>
     <div style="width:200px;direction:rtl"><scritto-flow id="B">${text('hB')}</scritto-flow></div>`,
  )
  const got = await page.evaluate(async () => {
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    ;(document.querySelector('#wrap') as HTMLElement).dir = 'rtl'
    await wait(50)
    const hA = document.querySelector('#hA') as any
    const hB = document.querySelector('#hB') as any
    hA.setOptions({ respectMotionPreference: false, transition: { duration: 400 } })
    hB.setOptions({ respectMotionPreference: false, transition: { duration: 400 } })
    const outX = async (flow: any, host: any) => {
      host.update('1,234,567,890')
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      const ghost = [...flow.querySelectorAll<HTMLElement>('[data-wrap-ghost]')].find((g) => {
        if (g.textContent !== 'and') return false
        const frames = g.getAnimations()[0]?.effect instanceof KeyframeEffect ? g.getAnimations()[0].effect!.getKeyframes() : []
        return (
          frames.length > 1 &&
          /translateX|none/.test(String(frames[0].transform)) &&
          !/translateX/.test(String(frames[0].transform)) &&
          /translateX/.test(String(frames[frames.length - 1].transform))
        )
      })
      const frames = ghost ? (ghost.getAnimations()[0].effect as KeyframeEffect).getKeyframes() : []
      const last = String(frames[frames.length - 1]?.transform ?? '')
      return last === 'none' ? 0 : new DOMMatrix(last).m41
    }
    const stale = await outX(document.querySelector('#A'), hA)
    await wait(800)
    const fresh = await outX(document.querySelector('#B'), hB)
    return [stale < 0, fresh < 0]
  })
  return [got, [true, true]]
})

addCase('flow: a roll gives back the inline styles the page put on a value', async (page) => {
  await load(
    page,
    '<div style="width:320px"><scritto-flow>You have <scritto-text id="a" style="display:inline-block;width:120px;margin-inline-end:10px;text-align:center">5</scritto-text> new messages.</scritto-flow></div>' +
      '<div style="width:320px"><scritto-text id="b" style="text-align:center;margin-inline-end:10px;flex-shrink:1">5</scritto-text></div>',
  )
  const got = await page.evaluate(async () => {
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    const a = document.querySelector('#a') as any
    const b = document.querySelector('#b') as any
    a.setOptions({ respectMotionPreference: false, transition: { duration: 200 } })
    b.setOptions({ respectMotionPreference: false, transition: { duration: 200 } })
    let borrowed = false
    let low = Infinity
    let high = 0
    const sample = () => {
      borrowed = borrowed || b.style.flexShrink === '0'
      const width = b.getBoundingClientRect().width
      low = Math.min(low, width)
      high = Math.max(high, width)
    }
    const timer = setInterval(sample, 20)
    a.update('12,345,678')
    b.update('12,345,678')
    await wait(120)
    clearInterval(timer)
    sample()
    await wait(1000)
    const read = (el: any, props: string[]) => props.map((prop) => el.style.getPropertyValue(prop))
    return [
      read(a, ['display', 'width', 'margin-inline-end', 'text-align']),
      read(b, ['text-align', 'margin-inline-end', 'flex-shrink']),
      borrowed,
      high - low > 5,
    ]
  })
  return [got, [['inline-block', '120px', '10px', 'center'], ['center', '10px', '1'], true, true]]
})

addCase('flow: a value that leaves a flow is not cleared by its old flow', async (page) => {
  await load(
    page,
    '<scritto-flow id="A">Alpha <scritto-text id="H">1,234</scritto-text> and <scritto-text id="B">2</scritto-text> omega.</scritto-flow>' +
      '<div id="place" style="width:400px"></div><scritto-text id="S">1,234</scritto-text>',
  )
  const got = await page.evaluate(async () => {
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    const H = document.querySelector('#H') as any
    const B = document.querySelector('#B') as any
    const S = document.querySelector('#S') as any
    H.setOptions({ respectMotionPreference: false, transition: { duration: 200 } })
    B.setOptions({ respectMotionPreference: false, transition: { duration: 200 } })
    S.setOptions({ respectMotionPreference: false, transition: { duration: 800 } })
    H.update('1,234,567')
    await wait(900)
    document.querySelector('#place')!.appendChild(H)
    H.setOptions({ respectMotionPreference: false, transition: { duration: 800 } })
    H.update('12')
    S.update('12')
    await wait(120)
    B.update('22,222', false)
    await wait(50)
    const widthAnim = (el: any) => el.getAnimations().some((anim: Animation) => anim.id === 'scritto-width')
    const at50 = [widthAnim(H), widthAnim(S)]
    await wait(900)
    return [...at50, H.getAttribute('style'), S.getAttribute('style')]
  })
  return [got, [true, true, '', '']]
})

addCase('flow: a value moved out mid-roll keeps its own roll', async (page) => {
  await load(
    page,
    '<div style="width:400px"><scritto-flow id="f">Alpha <scritto-text id="h">1,234</scritto-text> omega.</scritto-flow></div>' +
      '<div id="place" style="width:400px"></div><scritto-text id="twin">12</scritto-text>',
  )
  const got = await page.evaluate(async () => {
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    const h = document.querySelector('#h') as any
    const twin = document.querySelector('#twin') as any
    const started = performance.now()
    h.setOptions({ respectMotionPreference: false, transition: { duration: 600 } })
    h.update('1,234,567,890')
    await wait(300)
    document.querySelector('#place')!.appendChild(h)
    h.setOptions({ respectMotionPreference: false, transition: { duration: 800 } })
    h.update('12')
    await wait(Math.max(0, 850 - (performance.now() - started)))
    const stillRunning = h.getAnimations().some((anim: Animation) => anim.id === 'scritto-width')
    await wait(1200)
    const style = h.getAttribute('style')
    return [stillRunning, style === '' || style === null, Math.abs(h.getBoundingClientRect().width - twin.getBoundingClientRect().width) < 0.5]
  })
  return [got, [true, true, true]]
})

addCase('scale: a value under a scale or a zoom opens to its own width', async (page) => {
  await load(
    page,
    '<div style="width:520px"><scritto-text id="c">1</scritto-text></div>' +
      '<div style="width:520px;transform:scale(0.5);transform-origin:0 0"><scritto-text id="s">1</scritto-text></div>' +
      '<div style="width:520px;zoom:0.5"><scritto-text id="z">1</scritto-text></div>',
  )
  const got = await page.evaluate(async () => {
    const edges = async (el: any) => {
      el.setOptions({ respectMotionPreference: false, transition: { duration: 400 } })
      el.update('1,234,567')
      for (let i = 0; i < 4; i++) await Promise.resolve()
      const anims = [...el.getAnimations(), ...el.shadowRoot.getAnimations()]
      for (const anim of anims) anim.pause()
      const seek = (pct: number) => {
        for (const anim of anims) {
          const duration = Number(anim.effect?.getComputedTiming().duration) || 0
          anim.currentTime = duration * pct
        }
      }
      seek(0.99)
      const end = el.offsetWidth
      seek(0.01)
      return [el.offsetWidth, end]
    }
    const control = await edges(document.querySelector('#c'))
    const scaled = await edges(document.querySelector('#s'))
    const zoomed = await edges(document.querySelector('#z'))
    const same = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]) <= 1)
    return [same(control, scaled), same(control, zoomed)]
  })
  return [got, [true, true]]
})

addCase('scale: words after a value under a scale stay put when the roll ends', async (page) => {
  await load(
    page,
    '<div style="width:300px;height:120px;overflow:hidden"><div style="width:520px;transform:scale(0.5);transform-origin:top left"><scritto-flow id="sflow">You have <scritto-text id="s">1</scritto-text> unread messages today.</scritto-flow></div></div>' +
      '<div style="width:300px;height:120px;overflow:hidden"><div style="width:520px;zoom:0.5"><scritto-flow id="zflow">You have <scritto-text id="z">1</scritto-text> unread messages today.</scritto-flow></div></div>',
  )
  const got = await page.evaluate(async () => {
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    const start = async (flowId: string, hostId: string) => {
      const flow = document.querySelector(flowId)!
      const host = document.querySelector(hostId) as any
      const word = [...flow.querySelectorAll<HTMLElement>('[data-word]')].find((w) => w.textContent === 'unread')!
      host.setOptions({ respectMotionPreference: false, transition: { duration: 200 } })
      host.update('1,234,567,890,123')
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      return { word, during: word.offsetLeft }
    }
    const scaled = await start('#sflow', '#s')
    const zoomed = await start('#zflow', '#z')
    await wait(700)
    return [
      Math.abs(scaled.word.offsetLeft - scaled.during) <= 1,
      Math.abs(zoomed.word.offsetLeft - zoomed.during) <= 1,
    ]
  })
  return [got, [true, true]]
})

const browser = await chromium.launch()
let failed = 0
for (const [name, run] of cases) {
  const context = await browser.newContext()
  const page = await context.newPage()
  try {
    const [got, want] = await run(page)
    const ok = JSON.stringify(got) === JSON.stringify(want)
    if (!ok) failed++
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`)
    if (!ok) {
      console.log(`       got  ${JSON.stringify(got)}`)
      console.log(`       want ${JSON.stringify(want)}`)
    }
  } catch (error) {
    failed++
    console.log(`FAIL ${name}`)
    console.log(`       got  threw ${String((error as Error).message).slice(0, 300)}`)
  }
  await context.close()
}
await browser.close()

if (failed) {
  console.error(`\n${failed} regression check(s) failed`)
  process.exit(1)
}
console.log(`\nall ${cases.length} regression checks passed`)
