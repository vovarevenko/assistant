// What Chromium tells a site about being driven by a program, and what the Chromium server hides.
// Sites behind Cloudflare and similar services refuse a browser that names itself
// `HeadlessChrome` in its user agent, or that sets `navigator.webdriver`.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Arguments that keep Blink from setting `navigator.webdriver`. */
export const AUTOMATION_ARGS = ['--disable-blink-features=AutomationControlled']
/** Default arguments of Playwright left out: `--enable-automation` sets `navigator.webdriver` too. */
export const IGNORED_DEFAULT_ARGS = ['--enable-automation']

/**
 * The user agent of the headless shell Playwright installs, without `HeadlessChrome`. `load`
 * resolves from the folder of Playwright MCP. The package exports `package.json` but not
 * `browsers.json`, so the list of browsers is read from the folder of the former. Throws when the
 * version cannot be found.
 */
export function chromiumUserAgent(load: NodeJS.Require): string {
  const manifest = load.resolve('playwright-core/package.json')
  const browsers = JSON.parse(
    readFileSync(join(dirname(manifest), 'browsers.json'), 'utf8'),
  ) as { browsers?: { name: string; browserVersion?: string }[] }
  const version = browsers.browsers?.find(
    browser => browser.name === 'chromium-headless-shell',
  )?.browserVersion
  const major = version?.split('.')[0]
  if (!major || !/^\d+$/.test(major))
    throw new Error(
      `no version of chromium-headless-shell in the browsers.json of ${dirname(manifest)}`,
    )
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
}
