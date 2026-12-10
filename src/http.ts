import { createHmac, timingSafeEqual } from 'node:crypto'
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'

import type { Config } from './config.ts'
import type { LinearAuth } from './linear/auth.ts'
import { logger } from './log.ts'
import type { AppleMusic } from './music/api.ts'
import {
  completeConnect,
  CONNECT_PATH,
  connectPage,
  type WebResponse,
} from './music/page.ts'
import type { AgentSessionEvent, TaskRunner } from './runner.ts'
import { t } from './texts.ts'

const log = logger('http')
const BODY_LIMIT = 1024 * 1024
const WEBHOOK_TOLERANCE_MS = 60_000
const REMEMBERED_DELIVERIES = 500

/** Checks the hex HMAC-SHA256 of the raw request body against Linear's signature header. */
export function verifyLinearSignature(
  rawBody: Buffer,
  signature: string | undefined,
  secret: string,
): boolean {
  if (!signature) return false
  const expected = createHmac('sha256', secret).update(rawBody).digest()
  const given = Buffer.from(signature, 'hex')
  return given.length === expected.length && timingSafeEqual(expected, given)
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > BODY_LIMIT) {
        reject(new Error('request body too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      resolve(Buffer.concat(chunks))
    })
    request.on('error', reject)
  })
}

function send(
  response: ServerResponse,
  status: number,
  body: string,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    ...headers,
  })
  response.end(body)
}

export interface HttpDeps {
  config: Config
  auth?: LinearAuth
  runner?: TaskRunner
  /** Called once the Linear application has been installed through the browser. */
  onLinearInstalled?: () => void
  /** Apple Music of the instance: its sign-in page lives here. */
  music?: AppleMusic
  /** Called once the owner of `realm` has connected Apple Music through the browser. */
  onMusicConnected?: (realm: string) => void
}

function reply(response: ServerResponse, web: WebResponse): void {
  response.writeHead(web.status, web.headers)
  response.end(web.body)
}

/**
 * The gateway's only inbound surface: Linear webhooks, the Linear installation redirect, the
 * sign-in page of Apple Music and a health check. It listens on localhost; the public address
 * is a tunnel in front of it.
 */
export function startHttp(deps: HttpDeps): Server {
  const { config, auth, runner } = deps
  const seen: string[] = []

  const handleWebhook = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const secret = config.linear?.webhookSecret
    if (!secret || !runner) {
      send(response, 404, 'not configured')
      return
    }
    const raw = await readBody(request)
    if (
      !verifyLinearSignature(
        raw,
        request.headers['linear-signature'] as string | undefined,
        secret,
      )
    ) {
      send(response, 401, 'bad signature')
      return
    }
    const payload = JSON.parse(raw.toString('utf8')) as {
      type?: string
      webhookTimestamp?: number
    } & Partial<AgentSessionEvent>
    if (
      typeof payload.webhookTimestamp !== 'number' ||
      Math.abs(Date.now() - payload.webhookTimestamp) > WEBHOOK_TOLERANCE_MS
    ) {
      send(response, 401, 'stale webhook')
      return
    }
    // Linear expects an answer within five seconds, so the work starts after the reply.
    send(response, 200, 'ok')

    const delivery = request.headers['linear-delivery'] as string | undefined
    if (delivery) {
      if (seen.includes(delivery)) return
      seen.push(delivery)
      if (seen.length > REMEMBERED_DELIVERIES) seen.shift()
    }
    if (
      payload.type === 'AgentSessionEvent' &&
      payload.agentSession &&
      payload.action
    ) {
      runner
        .handleAgentSessionEvent(payload as AgentSessionEvent)
        .catch((error: unknown) => {
          log.error('agent session event failed', { error })
        })
    }
  }

  const handle = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (request.method === 'GET' && url.pathname === '/healthz') {
      send(response, 200, 'ok')
      return
    }

    if (request.method === 'POST' && url.pathname === '/linear/webhook')
      return handleWebhook(request, response)

    if (
      request.method === 'GET' &&
      url.pathname === '/linear/oauth/start' &&
      auth &&
      config.linear?.auth === 'oauth'
    ) {
      send(response, 302, '', { Location: auth.authorizeUrl() })
      return
    }
    if (
      request.method === 'GET' &&
      url.pathname === '/linear/oauth/callback' &&
      auth
    ) {
      const code = url.searchParams.get('code')
      const state = url.searchParams.get('state')
      if (!code || !state) {
        send(response, 400, 'Linear did not return a code')
        return
      }
      await auth.completeAuthorization(code, state)
      deps.onLinearInstalled?.()
      send(response, 200, t('linear.installed'))
      return
    }
    const { music } = deps
    if (music && url.pathname === CONNECT_PATH) {
      if (request.method === 'GET') {
        reply(
          response,
          connectPage(
            music,
            url.searchParams.get('code'),
            config.assistant.name,
          ),
        )
        return
      }
      if (request.method === 'POST') {
        reply(
          response,
          await completeConnect(music, await readBody(request), realm => {
            deps.onMusicConnected?.(realm)
          }),
        )
        return
      }
    }
    send(response, 404, 'not found')
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      log.error('request failed', { path: request.url, error })
      if (!response.headersSent) send(response, 500, 'error')
    })
  })
  server.listen(config.http.port, '127.0.0.1', () => {
    log.info('http listening', { port: config.http.port })
  })
  return server
}
