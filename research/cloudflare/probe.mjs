// Experiment: does a given Chromium configuration pass the Cloudflare challenge?
// Usage: node probe.mjs <config> [url...]
// Env: CORE = path to the playwright-core (or patchright-core) package to load.
import { createRequire } from 'node:module'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const config = process.argv[2]
const urls = process.argv.slice(3).length
  ? process.argv.slice(3)
  : ['https://tkt.ge/', 'https://nowsecure.nl/', 'https://www.scrapingcourse.com/cloudflare-challenge']
const core = process.env.CORE ?? '/opt/assistant/.tools/playwright/node_modules/playwright-core'
const { chromium } = createRequire(join(core, 'package.json'))(core)

const UA = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.env.MAJOR ?? '160'}.0.0.0 Safari/537.36`
const stealthArgs = ['--disable-blink-features=AutomationControlled', '--window-size=1920,1080', '--lang=ru-RU,ru,en-US,en']
const base = ['--disable-dev-shm-usage', '--renderer-process-limit=2']

const configs = {
  // What production does today: headless shell, nothing else.
  'shell': { headless: true, args: base },
  // Headless shell with the obvious tells removed.
  'shell-stealth': {
    headless: true, args: [...base, ...stealthArgs], ignoreDefaultArgs: ['--enable-automation'],
    userAgent: UA, locale: 'ru-RU', viewport: { width: 1920, height: 1080 },
  },
  // Only the user agent fixed (what production intends today).
  'shell-ua': { headless: true, args: base, userAgent: UA },
  // Only navigator.webdriver removed.
  'shell-wd': {
    headless: true, args: [...base, '--disable-blink-features=AutomationControlled'], ignoreDefaultArgs: ['--enable-automation'],
  },
  // Full Chromium build in the new headless mode, tells removed.
  'new': {
    channel: 'chromium', headless: true, args: [...base, ...stealthArgs], ignoreDefaultArgs: ['--enable-automation'],
    userAgent: UA, locale: 'ru-RU', viewport: { width: 1920, height: 1080 },
  },
  // Same, but no UA override (to see what new headless reports by itself).
  'new-plain': {
    channel: 'chromium', headless: true, args: [...base, ...stealthArgs], ignoreDefaultArgs: ['--enable-automation'],
    locale: 'ru-RU', viewport: { width: 1920, height: 1080 },
  },
  // Full Chromium with a window, to run under Xvfb.
  'headed': {
    headless: false, args: [...base, ...stealthArgs], ignoreDefaultArgs: ['--enable-automation'],
    locale: 'ru-RU', viewport: null,
  },
  // Patchright: its own defaults, as its README recommends (no custom UA, no viewport).
  'patchright': { headless: process.env.HEADED ? false : true, args: base, viewport: null, channel: process.env.CHANNEL },
}
const options = configs[config]
if (!options) throw new Error(`unknown config ${config}`)
if (process.env.EXE) options.executablePath = process.env.EXE

const profile = join(root, 'profiles', config + (process.env.SUFFIX ?? ''))
const shots = join(root, 'shots')
mkdirSync(profile, { recursive: true })
mkdirSync(shots, { recursive: true })

const isChallenge = (title, html) =>
  /just a moment|один момент|attention required|performing security verification/i.test(title) ||
  /cf-chl|challenge-platform\/h\/[bg]\/orchestrate|cf-turnstile-response/.test(html)

const context = await chromium.launchPersistentContext(profile, {
  ...options,
  handleSIGINT: false,
})
const page = context.pages()[0] ?? (await context.newPage())

const fingerprint = await page.evaluate(() => ({
  ua: navigator.userAgent,
  brands: navigator.userAgentData?.brands?.map(b => b.brand).join(','),
  webdriver: navigator.webdriver,
  plugins: navigator.plugins.length,
  chrome: typeof window.chrome,
  languages: navigator.languages.join(','),
  screen: `${screen.width}x${screen.height}`,
  inner: `${innerWidth}x${innerHeight}`,
  gl: (() => {
    try {
      const gl = document.createElement('canvas').getContext('webgl')
      return gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL)
    } catch (e) { return 'none' }
  })(),
}))
console.log(JSON.stringify({ config, fingerprint }))

for (const url of urls) {
  const result = { config, url }
  const started = Date.now()
  try {
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 })
    result.firstStatus = response?.status()
    let clicked = false
    for (;;) {
      await page.waitForTimeout(2_000)
      let title = '', html = ''
      try { title = await page.title(); html = await page.content() } catch { continue }
      if (!isChallenge(title, html)) { result.passed = true; result.title = title; break }
      const elapsed = Date.now() - started
      // After a while, click the Turnstile checkbox once, as a person (or the agent) would.
      if (!clicked && elapsed > 10_000 && process.env.CLICK) {
        const frame = page.frames().find(f => f.url().includes('challenges.cloudflare.com'))
        const box = frame && (await (await frame.frameElement()).boundingBox())
        if (box) {
          await page.mouse.move(box.x + 20 + Math.random() * 10, box.y + box.height / 2, { steps: 12 })
          await page.mouse.click(box.x + 30, box.y + box.height / 2)
          clicked = true
          result.clicked = true
        }
      }
      if (elapsed > 40_000) { result.passed = false; result.title = title; break }
    }
    result.seconds = Math.round((Date.now() - started) / 1000)
    result.finalUrl = page.url()
    result.frames = page.frames().map(f => f.url()).filter(u => u.includes('cloudflare')).length
  } catch (error) {
    result.error = String(error).split('\n')[0]
  }
  const name = `${config}${process.env.SUFFIX ?? ''}-${new URL(url).hostname}.png`
  await page.screenshot({ path: join(shots, name) }).catch(() => {})
  console.log(JSON.stringify(result))
}
if (process.env.HOLD) await page.waitForTimeout(15000)
await context.close()
