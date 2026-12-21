// Camoufox driven from Node by playwright-core 1.62 (the Juggler version Camoufox 159 speaks), with
// the fingerprint the Python launcher generated (camoufox.utils.launch_options) in tmp/cfx-opts.json.
// Usage: CORE=<playwright-core 1.62> EXE=<camoucat-bin> node fox3.mjs url...
import { createRequire } from 'node:module'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const core = process.env.CORE
const { firefox } = createRequire(join(core, 'package.json'))(core)
const o = JSON.parse((await import('node:fs')).readFileSync(join(root, 'tmp/cfx-opts.json'), 'utf8'))
const context = await firefox.launchPersistentContext(join(root, 'profiles', 'fox' + (process.env.SUFFIX ?? '')), {
  args: o.args, env: { ...process.env, ...o.env }, firefoxUserPrefs: o.firefox_user_prefs,
  executablePath: process.env.EXE,
  headless: true,
  locale: 'ru-RU',
})
const page = context.pages()[0] ?? (await context.newPage())
await page.waitForTimeout(2000)
console.log(JSON.stringify({ ua: await page.evaluate(() => navigator.userAgent) }))
for (const url of process.argv.slice(2)) {
  const started = Date.now()
  const response = await page.goto(url, { waitUntil: 'domcontentloaded' })
  let clicked = false, passed = false, title = ''
  while (Date.now() - started < 45_000) {
    await page.waitForTimeout(2000)
    title = await page.title().catch(() => '')
    if (!/just a moment|один момент|performing security|verifying/i.test(title)) { passed = true; break }
    if (!clicked && Date.now() - started > 10_000) {
      const frame = page.frames().find(f => f.url().includes('challenges.cloudflare.com'))
      const box = frame && (await (await frame.frameElement()).boundingBox())
      if (box) { await page.mouse.click(box.x + 22, box.y + box.height / 2); clicked = true }
    }
  }
  console.log(JSON.stringify({ config: 'fox-pwcore', url, firstStatus: response?.status(), clicked, passed, title, seconds: Math.round((Date.now() - started) / 1000) }))
}
await context.close()
