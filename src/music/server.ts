import {
  createSdkMcpServer,
  type McpServerConfig,
  tool,
} from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'

import { LINK_TTL_MS } from './accounts.ts'
import type { AppleMusic } from './api.ts'

/**
 * Apple Music of one realm as an in-process MCP server: the catalog, the library, what was
 * played, recommendations, and playlists. Reading tools run on their own; creating a playlist
 * and adding to one change the owner's library, which the API offers no way to undo, so the
 * permission policy holds them for the owner. Playback is deliberately absent.
 */

/** Tool names of the server, split by whether they change the library. */
export const MUSIC_READING_TOOLS = [
  'status',
  'connect',
  'search',
  'library',
  'playlist_tracks',
  'recent',
  'recommendations',
]
export const MUSIC_CHANGING_TOOLS = ['create_playlist', 'add_to_playlist']

interface ToolResult {
  [key: string]: unknown
  content: { type: 'text'; text: string }[]
  isError?: boolean
}

function reply<Args>(
  handler: (args: Args) => Promise<string> | string,
): (args: Args) => Promise<ToolResult> {
  return async args => {
    try {
      return { content: [{ type: 'text', text: await handler(args) }] }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return {
        content: [{ type: 'text', text: `Error: ${reason}` }],
        isError: true,
      }
    }
  }
}

const json = (value: unknown) => JSON.stringify(value)

interface Resource {
  id?: string
  type?: string
  attributes?: Record<string, unknown>
  relationships?: Record<string, { data?: Resource[] } | undefined>
}

interface Page {
  data?: Resource[]
  next?: string
  meta?: { total?: number }
}

const DESCRIPTION_LIMIT = 200

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined

function duration(ms: unknown): string | undefined {
  if (typeof ms !== 'number') return undefined
  const seconds = Math.round(ms / 1000)
  return `${String(Math.floor(seconds / 60))}:${String(seconds % 60).padStart(2, '0')}`
}

/** One line about a song, an album, an artist or a playlist: what an agent needs to pick and refer to it. */
export function brief(resource: Resource): Record<string, unknown> {
  const a = resource.attributes ?? {}
  const description = a.description as { standard?: unknown } | undefined
  const play = a.playParams as { catalogId?: unknown } | undefined
  const notes = text(description?.standard)
  const genres = Array.isArray(a.genreNames)
    ? (a.genreNames as unknown[]).slice(0, 3)
    : undefined
  const line: Record<string, unknown> = {
    id: resource.id,
    type: resource.type,
    name: text(a.name),
    artist: text(a.artistName),
    album: text(a.albumName),
    curator: text(a.curatorName),
    duration: duration(a.durationInMillis),
    tracks: a.trackCount,
    released: text(a.releaseDate),
    genres: genres?.length ? genres : undefined,
    added: text(a.dateAdded),
    canEdit: a.canEdit,
    catalogId: text(play?.catalogId),
    description:
      notes && notes.length > DESCRIPTION_LIMIT
        ? `${notes.slice(0, DESCRIPTION_LIMIT)}…`
        : notes,
    url: text(a.url),
  }
  return Object.fromEntries(
    Object.entries(line).filter(([, value]) => value !== undefined),
  )
}

/** A page of resources: a header line with what is left, then one line per resource. */
export function listing(page: Page, offset?: number): string {
  const data = page.data ?? []
  const header: Record<string, unknown> = { shown: data.length }
  if (page.meta?.total !== undefined) header.total = page.meta.total
  if (offset !== undefined && page.next)
    header.nextOffset = offset + data.length
  return [json(header), ...data.map(item => json(brief(item)))].join('\n')
}

/** Search results grouped by type, as Apple returns them under `results`. */
function grouped(
  results: Record<string, Page | undefined> | undefined,
): string {
  const lines: string[] = []
  for (const [type, page] of Object.entries(results ?? {})) {
    if (!page?.data?.length) continue
    lines.push(`# ${type}`, ...page.data.map(item => json(brief(item))))
  }
  return lines.length > 0 ? lines.join('\n') : 'Nothing found.'
}

const CATALOG_TYPES = ['songs', 'albums', 'artists', 'playlists'] as const
const LIBRARY_TYPES = ['songs', 'albums', 'artists', 'playlists'] as const

const trackShape = z.object({
  id: z
    .string()
    .min(1)
    .describe('Song id: from `search` (catalog) or from `library` (i.…)'),
  type: z
    .enum(['songs', 'library-songs'])
    .describe('`songs` for a catalog id, `library-songs` for a library id'),
})

type Track = z.infer<typeof trackShape>

const trackList = (tracks: Track[]) => ({
  data: tracks.map(track => ({ id: track.id, type: track.type })),
})

const date = (ms: number) => new Date(ms).toISOString().slice(0, 10)

export function musicServer(music: AppleMusic, realm: string): McpServerConfig {
  return createSdkMcpServer({
    name: 'music',
    version: '1.0.0',
    tools: [
      tool(
        'status',
        'Whether Apple Music is connected in this realm: the storefront, when the owner signed in and when the token is expected to run out.',
        {},
        reply(() => {
          const account = music.accounts.get(realm)
          if (!account)
            return json({
              connected: false,
              how: 'Call `connect` and give the owner the link.',
            })
          return json({
            connected: true,
            storefront: account.storefront,
            since: date(account.connectedAt),
            expectedExpiry: date(music.expectedExpiry(account)),
          })
        }),
      ),
      tool(
        'connect',
        `Creates a one-time sign-in link (valid ${String(LINK_TTL_MS / 60_000)} minutes) that connects the owner's Apple Music library to this realm. The owner opens it in a browser and signs in with the Apple ID that has the subscription; a new sign-in replaces the previous token. Give the link to the owner only.`,
        {},
        reply(() => music.connectUrl(realm)),
      ),
      tool(
        'search',
        'Searches the Apple Music catalog in the storefront of the owner. Returns catalog ids for `create_playlist` and `add_to_playlist` (type `songs`).',
        {
          term: z.string().min(1).describe('What to look for'),
          types: z
            .array(z.enum(CATALOG_TYPES))
            .min(1)
            .default(['songs'])
            .describe('Kinds of results'),
          limit: z.number().int().min(1).max(25).default(10),
        },
        reply(async ({ term, types, limit }) => {
          const answer = (await music.catalog(realm, '/search', {
            term,
            types: types.join(','),
            limit,
          })) as { results?: Record<string, Page | undefined> }
          return grouped(answer.results)
        }),
      ),
      tool(
        'library',
        "Lists the owner's library page by page: songs, albums, artists or playlists, with `total`. With `term`, searches the library instead. Playlist ids (p.…) go to `playlist_tracks` and `add_to_playlist`.",
        {
          type: z.enum(LIBRARY_TYPES).default('songs'),
          term: z
            .string()
            .min(1)
            .optional()
            .describe('Search the library for this text'),
          limit: z.number().int().min(1).max(100).default(25),
          offset: z.number().int().min(0).default(0),
        },
        reply(async ({ type, term, limit, offset }) => {
          if (term) {
            const answer = (await music.me(realm, '/library/search', {
              query: {
                term,
                types: `library-${type}`,
                limit: Math.min(limit, 25),
                offset,
              },
            })) as { results?: Record<string, Page | undefined> }
            return grouped(answer.results)
          }
          const page = (await music.me(realm, `/library/${type}`, {
            query: { limit, offset },
          })) as Page
          return listing(page, offset)
        }),
      ),
      tool(
        'playlist_tracks',
        'Lists the tracks of a playlist of the library.',
        {
          playlist: z.string().min(1).describe('Library playlist id (p.…)'),
          limit: z.number().int().min(1).max(100).default(100),
          offset: z.number().int().min(0).default(0),
        },
        reply(async ({ playlist, limit, offset }) => {
          const page = (await music.me(
            realm,
            `/library/playlists/${encodeURIComponent(playlist)}/tracks`,
            { query: { limit, offset } },
          )) as Page
          return listing(page, offset)
        }),
      ),
      tool(
        'recent',
        'What the owner played lately: `tracks` — recently played songs; `containers` — recently played albums, playlists and stations; `heavy_rotation` — what the owner plays a lot.',
        {
          kind: z
            .enum(['tracks', 'containers', 'heavy_rotation'])
            .default('tracks'),
          limit: z.number().int().min(1).max(30).default(20),
          offset: z.number().int().min(0).default(0),
        },
        reply(async ({ kind, limit, offset }) => {
          const path =
            kind === 'tracks'
              ? '/recent/played/tracks'
              : kind === 'containers'
                ? '/recent/played'
                : '/history/heavy-rotation'
          // Apple serves at most 30 recent tracks and 10 of the rest at a time.
          const max = kind === 'tracks' ? 30 : 10
          const page = (await music.me(realm, path, {
            query: { limit: Math.min(limit, max), offset },
          })) as Page
          return listing(page, offset)
        }),
      ),
      tool(
        'recommendations',
        'Personal recommendations of Apple Music for the owner, by group: albums, playlists and stations.',
        { limit: z.number().int().min(1).max(30).default(10) },
        reply(async ({ limit }) => {
          const page = (await music.me(realm, '/recommendations', {
            query: { limit },
          })) as Page
          const lines: string[] = []
          for (const group of page.data ?? []) {
            const title = (
              group.attributes?.title as
                | { stringForDisplay?: unknown }
                | undefined
            )?.stringForDisplay
            lines.push(`# ${text(title) ?? group.id ?? ''}`)
            for (const item of group.relationships?.contents?.data ?? [])
              lines.push(json(brief(item)))
          }
          return lines.length > 0 ? lines.join('\n') : 'No recommendations.'
        }),
      ),
      tool(
        'create_playlist',
        "Creates a playlist in the owner's library, optionally with tracks. The API cannot delete a playlist: only the owner can, in the Music app. Returns the id of the new playlist.",
        {
          name: z.string().min(1).max(100),
          description: z.string().max(300).optional(),
          tracks: z.array(trackShape).max(100).default([]),
        },
        reply(async ({ name, description, tracks }) => {
          const answer = (await music.me(realm, '/library/playlists', {
            method: 'POST',
            body: {
              attributes: { name, ...(description ? { description } : {}) },
              ...(tracks.length > 0
                ? { relationships: { tracks: trackList(tracks) } }
                : {}),
            },
          })) as Page
          const created = answer.data?.[0]
          return created
            ? json({ created: brief(created), tracks: tracks.length })
            : 'The playlist was created; Apple returned no id, find it with `library`.'
        }),
      ),
      tool(
        'add_to_playlist',
        "Adds tracks to the end of a playlist of the owner's library. Apple lets an app change only playlists it may edit (`canEdit` in `library`), usually the ones made through this API. Tracks cannot be removed through the API.",
        {
          playlist: z.string().min(1).describe('Library playlist id (p.…)'),
          tracks: z.array(trackShape).min(1).max(100),
        },
        reply(async ({ playlist, tracks }) => {
          await music.me(
            realm,
            `/library/playlists/${encodeURIComponent(playlist)}/tracks`,
            { method: 'POST', body: trackList(tracks) },
          )
          return json({ playlist, added: tracks.length })
        }),
      ),
    ],
  })
}
