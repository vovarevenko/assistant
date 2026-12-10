import { logger } from '../log.ts'
import { t } from '../texts.ts'
import type { AppleMusic } from './api.ts'
import { MusicSetupError } from './developer.ts'

const log = logger('music')

/**
 * The sign-in page of Apple Music. The agent of a realm gives the owner a one-time link; the
 * page loads MusicKit JS from Apple, the owner signs in with their Apple ID, and the page hands
 * the Music User Token to the gateway, which binds it to the realm of the link. The page needs
 * a secure context: the public HTTPS address of the gateway, or localhost on the same machine.
 */

export const CONNECT_PATH = '/music/connect'

const MUSICKIT_SCRIPT = 'https://js-cdn.music.apple.com/musickit/v3/musickit.js'

/** Longest user token the gateway accepts; Apple's are a few hundred characters. */
const TOKEN_LIMIT = 4096

export interface WebResponse {
  status: number
  headers: Record<string, string>
  body: string
}

/**
 * The link carries a one-time code, so the page is not cached and its address goes out as a bare
 * origin. A referrer is needed all the same: the sign-in window of Apple learns from
 * `document.referrer` which page opened it and answers only that origin; with no referrer it has
 * nobody to hand the token to, closes, and MusicKit JS reports "Unauthorized".
 */
const PRIVATE = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'strict-origin',
  'X-Frame-Options': 'DENY',
}

const html = (status: number, body: string): WebResponse => ({
  status,
  headers: { 'Content-Type': 'text/html; charset=utf-8', ...PRIVATE },
  body,
})

const answer = (status: number, value: unknown): WebResponse => ({
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', ...PRIVATE },
  body: JSON.stringify(value),
})

const escape = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')

/** JSON inside a `<script>` element: nothing in it may close the element. */
const scriptJson = (value: unknown): string =>
  JSON.stringify(value).replaceAll('<', String.raw`\u003c`)

function pageHtml(title: string, content: string, script = ''): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escape(title)}</title>
<style>
body { font: 17px/1.5 -apple-system, system-ui, sans-serif; max-width: 32rem; margin: 3rem auto; padding: 0 1rem; color: #1d1d1f; }
button { font: inherit; padding: .7rem 1.4rem; border: 0; border-radius: .6rem; background: #fa243c; color: #fff; cursor: pointer; }
button:disabled { opacity: .5; cursor: default; }
.hint { color: #6e6e73; font-size: 15px; }
</style>
</head>
<body>
<h1>${escape(title)}</h1>
${content}
${script}
</body>
</html>
`
}

/** The page behind a sign-in link, or a notice that the link is not valid. */
export function connectPage(
  music: AppleMusic,
  code: string | null,
  appName: string,
): WebResponse {
  const title = t('music.page.title')
  if (!code || music.accounts.peekLink(code) === undefined)
    return html(
      404,
      pageHtml(title, `<p>${escape(t('music.page.expired'))}</p>`),
    )
  let developerToken: string
  try {
    developerToken = music.developer.page()
  } catch (error) {
    log.error('cannot sign a developer token for the sign-in page', { error })
    return html(500, pageHtml(title, `<p>${escape(t('music.page.setup'))}</p>`))
  }
  const data = {
    code,
    developerToken,
    app: appName,
    texts: {
      working: t('music.page.working'),
      done: t('music.page.done'),
      failed: t('music.page.failed'),
    },
  }
  const content = `<p>${escape(t('music.page.intro'))}</p>
<p><button id="connect" disabled>${escape(t('music.page.button'))}</button></p>
<p id="status">${escape(t('music.page.loading'))}</p>
<p class="hint">${escape(t('music.page.popup'))}</p>`
  const script = `<script id="data" type="application/json">${scriptJson(data)}</script>
<script>
const data = JSON.parse(document.getElementById('data').textContent)
const button = document.getElementById('connect')
const status = document.getElementById('status')
let music
document.addEventListener('musickitloaded', async () => {
  try {
    music = await MusicKit.configure({ developerToken: data.developerToken, app: { name: data.app, build: '1.0.0' } })
    status.textContent = ''
    button.disabled = false
  } catch (error) {
    status.textContent = data.texts.failed + ' ' + error
  }
})
button.addEventListener('click', async () => {
  button.disabled = true
  status.textContent = data.texts.working
  try {
    const token = await music.authorize()
    const response = await fetch(location.pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: data.code, token }),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error)
    status.textContent = data.texts.done
  } catch (error) {
    console.error(error)
    const code = error && error.errorCode ? ' (' + error.errorCode + ')' : ''
    status.textContent = data.texts.failed + ' ' + (error && error.message ? error.message : error) + code
    button.disabled = false
  }
})
</script>
<script src="${MUSICKIT_SCRIPT}" data-web-components async></script>`
  return html(200, pageHtml(title, content, script))
}

/**
 * Takes the user token the page sends and binds it to the realm of the code, once Apple has
 * accepted it. The code is spent only then: a failed sign-in can be tried again from the page.
 */
export async function completeConnect(
  music: AppleMusic,
  raw: Buffer,
  onConnected: (realm: string) => void,
): Promise<WebResponse> {
  let body: { code?: unknown; token?: unknown }
  try {
    body = JSON.parse(raw.toString('utf8')) as typeof body
  } catch {
    return answer(400, { error: t('music.page.refused') })
  }
  const { code, token } = body
  if (
    typeof code !== 'string' ||
    typeof token !== 'string' ||
    token === '' ||
    token.length > TOKEN_LIMIT
  )
    return answer(400, { error: t('music.page.refused') })
  if (music.accounts.peekLink(code) === undefined)
    return answer(404, { error: t('music.page.expired') })

  let storefront: string
  try {
    storefront = await music.storefrontOf(token)
  } catch (error) {
    log.warn('apple music sign-in refused', { error })
    return error instanceof MusicSetupError
      ? answer(500, { error: t('music.page.setup') })
      : answer(400, { error: t('music.page.refused') })
  }
  const realm = music.accounts.takeLink(code)
  if (realm === undefined)
    return answer(404, { error: t('music.page.expired') })
  music.accounts.save(realm, { token, storefront })
  log.info('apple music connected', { realm, storefront })
  onConnected(realm)
  return answer(200, { ok: true })
}
