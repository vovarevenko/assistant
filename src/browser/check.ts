// A small MCP client that starts a browser server as Claude Code would and calls its tools: the
// check of `ctl doctor`. Run as a program it takes the server and the calls as JSON and prints
// what came back, so that the doctor can run it as the executor user too:
//   node src/browser/check.ts '<server>' '<calls>'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

/** A stdio server as an MCP configuration names it. */
export interface ServerCommand {
  command: string
  args?: string[]
  env?: Record<string, string>
}

export interface ToolCall {
  name: string
  arguments?: Record<string, unknown>
}

export interface CheckResult {
  tools: string[]
  calls: { text: string; isError: boolean }[]
}

interface Answer {
  id?: number
  result?: {
    tools?: { name: string }[]
    content?: { type: string; text?: string }[]
    isError?: boolean
  }
  error?: { message: string }
}

/** Variables of this process the server gets, as Claude Code passes its own on. */
const PASSED = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'TZ']

export function checkServer(
  server: ServerCommand,
  calls: readonly ToolCall[],
  timeoutMs = 120_000,
): Promise<CheckResult> {
  return new Promise((resolve, reject) => {
    const env: Record<string, string> = {}
    for (const name of PASSED) {
      const value = process.env[name]
      if (value) env[name] = value
    }
    const child = spawn(server.command, server.args ?? [], {
      env: { ...env, ...server.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000)
    })
    const waiting = new Map<number, (answer: Answer) => void>()
    createInterface({ input: child.stdout }).on('line', line => {
      let answer: Answer
      try {
        answer = JSON.parse(line) as Answer
      } catch {
        return
      }
      if (answer.id !== undefined) waiting.get(answer.id)?.(answer)
    })
    let sequence = 0
    const request = (
      method: string,
      params: Record<string, unknown>,
    ): Promise<Answer> => {
      sequence += 1
      const id = sequence
      const answer = new Promise<Answer>(done => waiting.set(id, done))
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`,
      )
      return answer
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`no answer in ${String(timeoutMs / 1000)} s; ${stderr}`))
    }, timeoutMs)
    child.once('error', error => {
      clearTimeout(timer)
      reject(error)
    })
    let finished = false
    child.once('exit', code => {
      clearTimeout(timer)
      if (!finished)
        reject(
          new Error(
            `the server ended (${String(code)}): ${stderr.trim() || 'no output'}`,
          ),
        )
    })

    void (async () => {
      const init = await request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'assistant-doctor', version: '1' },
      })
      if (init.error) throw new Error(init.error.message)
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
      )
      const list = await request('tools/list', {})
      const tools = (list.result?.tools ?? []).map(tool => tool.name)
      const results: CheckResult['calls'] = []
      for (const call of calls) {
        // oxlint-disable-next-line no-await-in-loop -- the calls drive one page in order
        const answer = await request('tools/call', {
          name: call.name,
          arguments: call.arguments ?? {},
        })
        results.push({
          text:
            answer.error?.message ??
            (answer.result?.content ?? [])
              .map(part => part.text ?? `[${part.type}]`)
              .join('\n'),
          isError: Boolean(answer.error ?? answer.result?.isError),
        })
      }
      finished = true
      child.stdin.end()
      clearTimeout(timer)
      resolve({ tools, calls: results })
    })().catch((error: unknown) => {
      clearTimeout(timer)
      child.kill('SIGKILL')
      reject(error instanceof Error ? error : new Error(String(error)))
    })
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [server = '{}', calls = '[]'] = process.argv.slice(2)
  try {
    const result = await checkServer(
      JSON.parse(server) as ServerCommand,
      JSON.parse(calls) as ToolCall[],
    )
    console.log(JSON.stringify(result))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
