// Frame-by-frame look at a managed challenge: wait for the widget, click the box, watch.
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const url = process.argv[2]
const tag = process.argv[3]
const core = process.env.CORE ?? '/opt/assistant/.tools/playwright/node_modules/playwright-core'
const { chromium } = createRequire(join(core, 'package.json'))(core)
const out = join(root, 'shots', 'click-' + tag)
mkdirSync(out, { recursive: true })
const options = { headless: !process.env.HEADED, viewport: null, args: ['--disable-dev-shm-usage'] }
if (process.env.EXE) options.executablePath = process.env.EXE
if (!process.env.CORE) {
  options.ignoreDefaultArgs = ['--enable-automation']
  options.args.push('--disable-blink-features=AutomationControlled')
}
const context = await chromium.launchPersistentContext(join(root, 'profiles', 'click-' + tag), options)
const page = context.pages()[0] ?? (await context.newPage())
const log = []
page.on('response', r => { if (/challenge-platform|cdn-cgi/.test(r.url())) log.push(`${r.status()} ${r.url().slice(0, 120)}`) })
await page.goto(url, { waitUntil: 'domcontentloaded' })
let frame
for (let i = 0; i < 20 && !frame; i++) {
  await page.waitForTimeout(1000)
  frame = page.frames().find(f => f.url().includes('challenges.cloudflare.com'))
}
await page.waitForTimeout(5000)
await page.screenshot({ path: join(out, '0-before.png') })
const box = await (await frame.frameElement()).boundingBox()
console.log('widget box', JSON.stringify(box))
await page.mouse.move(box.x + 100, box.y + 120, { steps: 5 })
await page.mouse.move(box.x + 22, box.y + box.height / 2, { steps: 15 })
await page.waitForTimeout(300)
await page.mouse.down(); await page.waitForTimeout(90); await page.mouse.up()
for (let i = 1; i <= 8; i++) {
  await page.waitForTimeout(2000)
  await page.screenshot({ path: join(out, `${i}.png`) })
  console.log(i * 2, 's', await page.title().catch(() => '?'), page.url())
}
console.log(log.join('\n'))
await context.close()
