import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk'

import type { Config } from './config.ts'

/**
 * A connector is a shared tool that switches on when its credentials are present in `.env`.
 * Connectors belong to the assistant profile only: executors never see personal tools.
 */
export interface Connector {
  name: string
  /** One line for the assistant's prompt: what the tool is for. */
  summary: string
  server?: McpServerConfig
  /** Extra environment for the agent process (for command-line tools such as `gh`). */
  env?: Record<string, string>
}

/** Connectors enabled by the current configuration. */
export function enabledConnectors(config: Config): Connector[] {
  const connectors: Connector[] = []
  const { githubToken, icloud, cloudflareToken } = config.connectors

  if (githubToken) {
    connectors.push({
      name: 'github',
      summary: 'GitHub: `gh` and `git` in Bash are already authenticated.',
      env: { GH_TOKEN: githubToken, GITHUB_TOKEN: githubToken },
    })
  }
  if (icloud) {
    connectors.push({
      name: 'calendar',
      summary:
        'iCloud calendar, shared calendars included: tools `mcp__calendar__*`.',
      server: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', 'caldav-mcp@2.5.1'],
        env: {
          CALDAV_BASE_URL: 'https://caldav.icloud.com',
          CALDAV_USERNAME: icloud.username,
          CALDAV_PASSWORD: icloud.appPassword,
        },
      },
    })
  }
  if (cloudflareToken) {
    connectors.push({
      name: 'cloudflare',
      summary:
        'Cloudflare: tools `mcp__cloudflare__*` (deploy status, DNS, Workers and Pages).',
      server: {
        type: 'http',
        url: 'https://mcp.cloudflare.com/mcp',
        headers: { Authorization: `Bearer ${cloudflareToken}` },
      },
    })
  }
  return connectors
}
