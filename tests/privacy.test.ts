import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import type { Update } from 'grammy/types'

import {
  baseEnvironment,
  buildOptions,
  folderCheck,
  projectSettingsRoot,
} from '../src/agent/options.ts'
import {
  classifyAssistantCall,
  classifyExecutorCall,
  holdsBack,
} from '../src/agent/permissions.ts'
import { assistantPrompt, executorPrompt } from '../src/agent/prompt.ts'
import { assistantSettings, executorSettings } from '../src/agent/settings.ts'
import { encodeEnvironment } from '../src/agent/spawn.ts'
import { ConfigError, parseConfigs } from '../src/config.ts'
import { enabledConnectors } from '../src/connectors.ts'
import { Store } from '../src/store.ts'
import { describeStranger, senderId } from '../src/telegram/access.ts'
import { t } from '../src/texts.ts'
import { toExecutor } from '../src/tools.ts'
import {
  BASE_ENV,
  OTHER_REALM_ID,
  PRIMARY_ID,
  SECOND_ID,
  testConfig,
  testConfigs,
} from './helpers.ts'

const NOW = Date.UTC(2026, 11, 8, 12, 0)

function strangerUpdate(): Update {
  return {
    update_id: 1,
    message: {
      message_id: 10,
      date: Math.floor(NOW / 1000),
      chat: { id: 555, type: 'private', first_name: 'Eve' },
      from: {
        id: 555,
        is_bot: false,
        first_name: 'Eve',
        last_name: 'Mallory',
        username: 'eve_m',
        language_code: 'en',
      },
      text: 'hello, who are you?',
    },
  }
}

test('the sender of an update is found for messages, buttons and stop events', () => {
  assert.equal(senderId(strangerUpdate()), 555)
  assert.equal(
    senderId({
      update_id: 2,
      callback_query: {
        id: '1',
        from: { id: 7, is_bot: false, first_name: 'X' },
        chat_instance: 'c',
      },
    }),
    7,
  )
  assert.equal(
    senderId({
      update_id: 3,
      stopped_message_generation: {
        chat: { id: 9, type: 'private', first_name: 'Y' },
        draft_id: 1,
      },
    }),
    9,
  )
  assert.equal(senderId({ update_id: 4 }), undefined)
})

test('the report about an unknown sender carries who wrote and what', () => {
  const report = describeStranger(strangerUpdate(), 3, 'Europe/Berlin')
  for (const expected of [
    'ID: 555',
    'Eve Mallory',
    '@eve_m',
    t('stranger.language', { language: 'en' }),
    'private (555)',
    '2026-12-08 13:00',
    'hello, who are you?',
    t('stranger.suppressed', { count: 3 }),
  ]) {
    assert.ok(
      report.includes(expected),
      `report should contain "${expected}":\n${report}`,
    )
  }
})

test('nothing about the Telegram account or the owner reaches the assistant prompt', () => {
  // A name left in `.env` by an earlier version is not passed on.
  const config = testConfig({ OWNER_NAME: 'Testoslav' })
  const store = new Store(':memory:')
  const session = store.createSession({
    kind: 'assistant',
    cwd: config.paths.home,
    chatId: PRIMARY_ID,
    threadId: 42,
    title: 'Check',
  })
  const other = store.createSession({
    kind: 'assistant',
    cwd: config.paths.home,
    chatId: SECOND_ID,
    threadId: 43,
    title: 'Second account',
  })
  const prompt = assistantPrompt(config, {
    session,
    home: {
      memory: 'Memory notes',
      reference: '- reference/people.md: Alice',
      journal: '- 2026-12-08 10:00 — decided',
      modelPolicy: 'Rules',
    },
    projects: [],
    sessions: [session, other],
    connectors: [],
    limits: {},
    linearEnabled: false,
    now: NOW,
  })
  for (const forbidden of [
    String(PRIMARY_ID),
    String(SECOND_ID),
    'Testoslav',
    config.telegram.token,
    config.claude.oauthToken,
  ]) {
    assert.ok(
      !prompt.includes(forbidden),
      `the prompt must not contain ${forbidden}`,
    )
  }
  assert.ok(prompt.includes(config.assistant.name))
  assert.ok(
    prompt.includes('Second account'),
    'sessions of every allowed account belong to the same owner',
  )
  assert.ok(!prompt.includes('{{'), 'every placeholder is filled')
})

test('the executor prompt has project context and no personal context', () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const session = store.createSession({
    kind: 'executor',
    cwd: '/w/blog',
    project: 'blog',
    chatId: PRIMARY_ID,
    threadId: 5,
    title: 'blog · fix',
  })
  const sibling = store.createSession({
    kind: 'executor',
    cwd: '/w/blog',
    project: 'blog',
    title: 'blog · dependencies',
  })
  const prompt = executorPrompt(config, {
    session,
    project: {
      slug: 'blog',
      title: 'Blog',
      status: 'active',
      dir: '/w/blog',
      body: 'A personal note about the project',
    },
    siblings: [session, sibling],
    now: NOW,
  })
  assert.ok(
    prompt.includes(sibling.title),
    'the other session of the project is listed',
  )
  assert.ok(!prompt.includes(session.title), 'the session does not list itself')
  for (const forbidden of [
    String(PRIMARY_ID),
    config.assistant.name,
    'A personal note',
    config.paths.home,
  ]) {
    assert.ok(
      !prompt.includes(forbidden),
      `the executor prompt must not contain "${forbidden}"`,
    )
  }
})

test('an executor loads the skills every agent works by and none of the assistant', () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const pluginsOf = (kind: 'assistant' | 'executor') =>
    buildOptions({
      config,
      session: store.createSession({ kind, cwd: '/w/blog' }),
      systemPrompt: '',
      mcpServers: {},
      canUseTool: () => Promise.resolve({ behavior: 'allow' }),
      abortController: new AbortController(),
      connectors: [],
    }).plugins?.map(plugin => plugin.path)
  const everyAgent = [
    join(config.rootDir, 'plugin-git'),
    join(config.rootDir, 'plugin-apple'),
  ]
  assert.deepEqual(pluginsOf('executor'), everyAgent)
  assert.deepEqual(pluginsOf('assistant'), [
    ...everyAgent,
    join(config.rootDir, 'plugin'),
  ])
})

test('no agent runs a hook or a subagent it did not get from the gateway', () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const optionsOf = (kind: 'assistant' | 'executor') =>
    buildOptions({
      config,
      session: store.createSession({ kind, cwd: '/w/blog' }),
      systemPrompt: '',
      mcpServers: {},
      canUseTool: () => Promise.resolve({ behavior: 'allow' }),
      abortController: new AbortController(),
      connectors: [],
    })
  for (const kind of ['assistant', 'executor'] as const) {
    const options = optionsOf(kind)
    // Hooks run outside the sandbox, and a skill or a subagent written by an agent can carry them.
    assert.deepEqual(
      options.managedSettings?.strictPluginOnlyCustomization,
      ['agents', 'hooks'],
      kind,
    )
    assert.equal(options.strictMcpConfig, true, kind)
  }
  // The settings, servers and skills of a project come from an empty folder of the instance.
  const executor = optionsOf('executor')
  assert.equal(executor.projectConfigRoot, projectSettingsRoot(config))
  assert.ok(executor.settingSources?.includes('project'), 'CLAUDE.md is read')
  assert.equal(optionsOf('assistant').projectConfigRoot, undefined)
})

test('the assistant cannot start an executor with a command of Claude Code', () => {
  // A built-in command runs before the gateway can tell which folder the process started in.
  for (const text of ['/compact', '  /context', '/git:commit', '/cost\nthen'])
    assert.throws(() => toExecutor(text), /must not start with a slash/, text)
  for (const text of ['Fix the /about page', '/srv/app holds the site'])
    assert.equal(toExecutor(text), text)
})

test('an executor sends no prompt from a folder other than the one the gateway checked', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const optionsOf = (kind: 'assistant' | 'executor', seen: string[]) =>
    buildOptions({
      config,
      session: store.createSession({ kind, cwd: '/w/blog' }),
      systemPrompt: '',
      mcpServers: {},
      canUseTool: () => Promise.resolve({ behavior: 'allow' }),
      abortController: new AbortController(),
      connectors: [],
      inFolder: folderCheck(
        '/w/blog',
        // The realm may give an executor its worktrees, and nothing of another realm.
        cwd => (cwd.startsWith('/w/blog/.claude/worktrees/') ? cwd : undefined),
        () => {
          seen.push('elsewhere')
        },
      ),
    })
  const prompt = async (
    options: ReturnType<typeof optionsOf>,
    cwd: string,
  ): Promise<unknown> => {
    const hook = options.hooks?.UserPromptSubmit?.[0]?.hooks[0]
    assert.ok(hook)
    return hook(
      {
        hook_event_name: 'UserPromptSubmit',
        prompt: 'go',
        session_id: 's',
        transcript_path: '/t',
        cwd,
      },
      undefined,
      { signal: new AbortController().signal },
    )
  }
  const seen: string[] = []
  const right = optionsOf('executor', seen)
  assert.deepEqual(await prompt(right, '/w/blog'), {})
  // Claude Code may `cd` later; the first prompt decides for the whole process.
  assert.deepEqual(await prompt(right, '/w/blog/src'), {})
  const wrong = optionsOf('executor', seen)
  for (const cwd of ['/srv/realms/3/workspace/blog', '/w/blog']) {
    // oxlint-disable-next-line no-await-in-loop -- the prompts of one process come in turn
    const answer = (await prompt(wrong, cwd)) as { decision?: string }
    assert.equal(answer.decision, 'block', cwd)
  }
  assert.deepEqual(seen, ['elsewhere'])
  // A resumed conversation takes Claude Code back into the worktree it left it in.
  const worktree = optionsOf('executor', seen)
  assert.deepEqual(
    await prompt(worktree, '/w/blog/.claude/worktrees/feature'),
    {},
  )
  assert.deepEqual(seen, ['elsewhere'])
  assert.equal(optionsOf('assistant', []).hooks?.UserPromptSubmit, undefined)
  // Claude Code reads the git status of the folder by its path, outside the sandbox.
  assert.equal(right.env?.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS, '1')
  assert.equal(
    optionsOf('assistant', []).env?.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS,
    undefined,
  )
})

test('the folder of project settings of executors holds nothing Claude Code reads', () => {
  // Claude Code itself leaves `.claude/.cc-writes` there when its user may write the folder.
  const root = projectSettingsRoot(testConfig())
  for (const name of [
    '.mcp.json',
    'CLAUDE.md',
    'CLAUDE.local.md',
    '.claude/settings.json',
    '.claude/settings.local.json',
    '.claude/skills',
    '.claude/agents',
    '.claude/commands',
    '.claude/hooks',
  ])
    assert.equal(existsSync(join(root, name)), false, name)
  const inner = join(root, '.claude')
  if (existsSync(inner))
    assert.deepEqual(
      readdirSync(inner).filter(name => name !== '.cc-writes'),
      [],
    )
})

test('an agent process inherits no gateway secrets from the environment', () => {
  const config = testConfig()
  process.env.TELEGRAM_BOT_TOKEN = 'leak-me'
  process.env.LINEAR_CLIENT_SECRET = 'leak-me-too'
  try {
    const env = baseEnvironment(config)
    assert.equal(env.TELEGRAM_BOT_TOKEN, undefined)
    assert.equal(env.LINEAR_CLIENT_SECRET, undefined)
    assert.equal(env.TZ, 'Europe/Berlin')
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, config.claude.oauthToken)
  } finally {
    delete process.env.TELEGRAM_BOT_TOKEN
    delete process.env.LINEAR_CLIENT_SECRET
  }
})

test('the launcher header round-trips values with spaces, equals signs and newlines', () => {
  const header = encodeEnvironment({
    A: 'one two',
    B: 'x=y',
    C: 'line1\nline2',
    SKIP: undefined,
  })
  const pairs = Buffer.from(header, 'base64')
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
  assert.deepEqual(pairs, ['A=one two', 'B=x=y', 'C=line1\nline2'])
})

test('the assistant asks before outward or irreversible actions', () => {
  assert.equal(classifyAssistantCall('mcp__assistant__journal_add'), 'allow')
  assert.equal(classifyAssistantCall('mcp__assistant__executor_start'), 'allow')
  assert.equal(classifyAssistantCall('mcp__assistant__project_deploy'), 'ask')
  assert.equal(classifyAssistantCall('mcp__calendar__create_event'), 'allow')
  assert.equal(classifyAssistantCall('mcp__calendar__delete_event'), 'ask')
  assert.equal(classifyAssistantCall('mcp__mail__send_message'), 'ask')
  // An edit reaches the policy only for a path outside the assistant's folders.
  assert.equal(
    classifyAssistantCall('Edit', { file_path: '/etc/hosts' }),
    'ask',
  )
  assert.equal(classifyAssistantCall('WebFetch'), 'allow')
  // A sandboxed command held back by a built-in safety check still runs inside the sandbox.
  assert.equal(
    classifyAssistantCall('Bash', {
      command: 'git -c user.name=x commit -m x',
    }),
    'allow',
  )
  assert.equal(
    classifyAssistantCall('Bash', {
      command: 'rm -rf ~',
      dangerouslyDisableSandbox: true,
    }),
    'ask',
  )
})

test('an executor may use the bridge and nothing personal', () => {
  assert.equal(classifyExecutorCall('mcp__bridge__task_report'), 'allow')
  assert.equal(classifyExecutorCall('mcp__calendar__list_events'), 'ask')
  assert.equal(classifyExecutorCall('Workflow'), 'allow')
  assert.equal(
    classifyExecutorCall('Edit', {
      file_path: '/srv/workspace/other-project/a.ts',
    }),
    'ask',
  )
})

test('a command of an executor outside the sandbox always waits for the owner, git included', () => {
  for (const command of [
    'git init',
    'git clone https://github.com/example/site.git',
    'git remote add origin https://github.com/example/site.git',
    'git push -u origin dev',
    'npm install',
  ]) {
    assert.equal(
      classifyExecutorCall('Bash', {
        command,
        dangerouslyDisableSandbox: true,
      }),
      'ask',
      command,
    )
    assert.equal(classifyExecutorCall('Bash', { command }), 'allow', command)
  }
  // With the sandbox switched off the unix user is the only guard.
  assert.equal(
    classifyExecutorCall(
      'Bash',
      { command: 'git init', dangerouslyDisableSandbox: true },
      false,
    ),
    'allow',
  )
})

interface SandboxShape {
  sandbox: {
    enabled: boolean
    filesystem: { allowWrite: string[]; denyRead: string[] }
    network: { allowedDomains: string[]; strictAllowlist: boolean }
    credentials: { envVars: { name: string; mode: string }[] }
  }
  permissions: { deny: string[] }
}

test('sandboxed commands never get the subscription token or the gateway secrets', () => {
  const config = testConfig({ SANDBOX_EXTRA_DOMAINS: 'cdn.playwright.dev' })
  for (const settings of [
    assistantSettings(config),
    executorSettings(config),
  ] as unknown as SandboxShape[]) {
    assert.equal(settings.sandbox.enabled, true)
    assert.deepEqual(settings.sandbox.credentials.envVars, [
      { name: 'CLAUDE_CODE_OAUTH_TOKEN', mode: 'deny' },
    ])
    assert.ok(
      settings.sandbox.filesystem.denyRead.includes(`${config.rootDir}/.env`),
    )
    assert.ok(settings.sandbox.filesystem.denyRead.includes(config.paths.state))
    assert.equal(settings.sandbox.network.strictAllowlist, true)
    assert.ok(
      settings.sandbox.network.allowedDomains.includes('cdn.playwright.dev'),
    )
    assert.ok(
      settings.permissions.deny.includes(`Read(/${config.rootDir}/.env)`),
    )
    // The environment of every process of the unix user, those of other realms included.
    assert.ok(settings.permissions.deny.includes('Read(//proc/**)'))
  }
})

test('an executor cannot read the assistant notes and writes only where the session works', () => {
  const config = testConfig()
  const executor = executorSettings(config) as unknown as SandboxShape
  assert.ok(executor.sandbox.filesystem.denyRead.includes(config.paths.home))
  // An `Edit` rule closes a path to the sandbox of shell commands as well.
  for (const rule of ['Read', 'Edit'])
    assert.ok(
      executor.permissions.deny.includes(`${rule}(/${config.paths.home}/**)`),
      rule,
    )
  assert.deepEqual(
    executor.sandbox.filesystem.allowWrite,
    [],
    'the working directory is writable by default, nothing else',
  )
  const assistant = assistantSettings(config) as unknown as SandboxShape
  assert.deepEqual(assistant.sandbox.filesystem.allowWrite, [
    config.paths.home,
    config.paths.workspace,
    config.paths.inbox,
  ])
  // The gateway runs git in the home repository outside the sandbox: the assistant never
  // writes the `.git` that git would follow.
  for (const path of ['.git', '.git/**'])
    assert.ok(
      assistant.permissions.deny.includes(
        `Edit(/${config.paths.home}/${path})`,
      ),
      path,
    )
})

test('an agent of one realm gets no tool, token or folder of another', () => {
  const [main, realm] = testConfigs(
    [
      {
        TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID),
        CLOUDFLARE_API_TOKEN: 'realm-cloudflare-token',
        LINEAR_CLIENT_ID: 'realm-linear-id',
        LINEAR_CLIENT_SECRET: 'realm-linear-secret',
        LINEAR_WEBHOOK_SECRET: 'realm-webhook-secret',
      },
    ],
    {
      GITHUB_TOKEN: 'main-github-token',
      GIT_USER_NAME: 'Main Author',
      GIT_USER_EMAIL: 'main@example.com',
      ICLOUD_USERNAME: 'main@icloud.com',
      ICLOUD_APP_PASSWORD: 'main-app-password',
      LINEAR_CLIENT_ID: 'main-linear-id',
      LINEAR_CLIENT_SECRET: 'main-linear-secret',
      LINEAR_WEBHOOK_SECRET: 'main-webhook-secret',
    },
  )
  assert.ok(realm)
  const store = new Store(':memory:')
  const optionsOf = (kind: 'assistant' | 'executor') =>
    buildOptions({
      config: realm,
      session: store.createSession({
        kind,
        realm: realm.realm,
        cwd:
          kind === 'assistant'
            ? realm.paths.home
            : join(realm.paths.workspace, 'site'),
      }),
      systemPrompt: '',
      mcpServers: {},
      canUseTool: () => Promise.resolve({ behavior: 'allow' }),
      abortController: new AbortController(),
      connectors: enabledConnectors(realm),
    })

  for (const kind of ['assistant', 'executor'] as const) {
    const options = optionsOf(kind)
    const everything = JSON.stringify(options)
    for (const forbidden of [
      'main-github-token',
      'Main Author',
      'main@example.com',
      'main@icloud.com',
      'main-app-password',
      // The trackers of both realms belong to the gateway: no agent gets their keys.
      'main-linear-secret',
      'main-webhook-secret',
      'realm-linear-secret',
      'realm-webhook-secret',
      String(PRIMARY_ID),
      String(SECOND_ID),
      String(OTHER_REALM_ID),
    ]) {
      assert.ok(
        !everything.includes(forbidden),
        `the ${kind} of a realm must not get "${forbidden}"`,
      )
    }
    assert.equal(options.env?.GH_TOKEN, undefined)
    assert.equal(options.env?.GIT_AUTHOR_NAME, undefined)
    assert.ok(realm.paths.temp && main.paths.temp)
    assert.equal(options.env?.CLAUDE_CODE_TMPDIR, realm.paths.temp[kind])

    const settings = options.settings as unknown as SandboxShape
    for (const closed of [
      main.paths.home,
      main.paths.assistantConfig,
      main.paths.workspace,
      main.paths.executorConfig,
      main.paths.temp.assistant,
      main.paths.temp.executor,
      `${main.rootDir}/.env`,
      `${main.rootDir}/.env.2`,
    ]) {
      assert.ok(settings.sandbox.filesystem.denyRead.includes(closed), closed)
      assert.ok(settings.permissions.deny.includes(`Read(/${closed}/**)`))
    }
  }

  const assistant = optionsOf('assistant')
  assert.equal(assistant.env?.CLAUDE_CONFIG_DIR, realm.paths.assistantConfig)
  assert.deepEqual(assistant.additionalDirectories, [
    realm.paths.workspace,
    realm.paths.inbox,
  ])
  const own = assistant.settings as unknown as SandboxShape
  assert.deepEqual(own.sandbox.filesystem.allowWrite, [
    realm.paths.home,
    realm.paths.workspace,
    realm.paths.inbox,
  ])
  const executor = optionsOf('executor')
  assert.equal(executor.env?.CLAUDE_CONFIG_DIR, realm.paths.executorConfig)
  // Claude Code keeps the logs of tool servers in the cache of its unix user, which every realm
  // shares: the cache stays where tools look for it and is closed to every agent.
  assert.equal(executor.env.XDG_CACHE_HOME, undefined)
  assert.equal(assistant.env.XDG_CACHE_HOME, undefined)
  for (const options of [assistant, executor])
    assert.ok(
      (
        options.settings as unknown as SandboxShape
      ).sandbox.filesystem.denyRead.some(path =>
        path.endsWith('claude-cli-nodejs'),
      ),
    )
  assert.ok(
    (
      executor.settings as unknown as SandboxShape
    ).sandbox.filesystem.denyRead.includes(realm.paths.temp?.assistant ?? ''),
    'an executor does not read the temporary files of the assistant of its realm',
  )

  // The other way round: the main realm is closed to everything of the additional ones.
  const mainSettings = assistantSettings(main) as unknown as SandboxShape
  assert.ok(
    mainSettings.sandbox.filesystem.denyRead.includes(
      join(main.paths.data, 'realms'),
    ),
  )
  assert.ok(
    mainSettings.sandbox.filesystem.denyRead.includes(`${main.rootDir}/.env.2`),
  )
})

test('a skill cannot lift a confirmation: the hook of the gateway holds back what waits for the owner', async () => {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), 'assistant-hold-')),
  )
  const cwd = join(root, 'home')
  const outside = join(root, 'outside')
  mkdirSync(cwd)
  mkdirSync(outside)
  symlinkSync(outside, join(cwd, 'out'))
  // A folder of Claude Code itself counts as written, even where the gateway cannot look.
  const plans = join(root, 'closed', 'plans')
  const memories = join(root, 'closed', 'projects', '*', 'memory')
  const dirs = { working: [cwd], own: [plans, memories] }
  const held = (
    kind: 'assistant' | 'executor',
    tool: string,
    input: Record<string, unknown> = {},
    sandbox = true,
  ) => holdsBack(kind, tool, input, dirs, sandbox)
  // What the policy keeps for the owner, and nothing else.
  assert.equal(held('assistant', 'mcp__mail__trash'), true)
  assert.equal(held('assistant', 'mcp__mail__search'), false)
  assert.equal(held('assistant', 'mcp__assistant__project_deploy'), true)
  assert.equal(held('assistant', 'mcp__assistant__executor_start'), false)
  assert.equal(held('assistant', 'Bash', { command: 'ls' }), false)
  const unsandboxed = { command: 'ls', dangerouslyDisableSandbox: true }
  assert.equal(held('assistant', 'Bash', unsandboxed), true)
  assert.equal(held('executor', 'Bash', unsandboxed), true)
  assert.equal(held('executor', 'Bash', unsandboxed, false), false)
  assert.equal(held('executor', 'mcp__bridge__thread_rename'), false)
  assert.equal(held('executor', 'mcp__calendar__list'), true)
  // A file tool by where its path leads: a new folder inside is inside, a link out is out.
  const write = (path: string) =>
    held('assistant', 'Write', { file_path: path })
  assert.equal(write(join(cwd, 'new', 'note.md')), false)
  assert.equal(write(join(outside, 'note.md')), true)
  assert.equal(write(join(cwd, 'out', 'note.md')), true)
  assert.equal(write(`${cwd}/../outside/note.md`), true)
  assert.equal(write('note.md'), true)
  assert.equal(write(join(plans, 'plan.md')), false)
  assert.equal(write(`${plans}/../escape.md`), true)
  // The memory of any project of the session's settings, as Claude Code names its folders.
  const projectsDir = join(root, 'closed', 'projects')
  assert.equal(write(join(projectsDir, '-srv-mono', 'memory', 'a.md')), false)
  assert.equal(write(join(projectsDir, 'a', 'b', 'memory', 'a.md')), true)
  assert.equal(write(join(projectsDir, '-srv-mono', 'notes.md')), true)
  assert.equal(write(`${projectsDir}/x/memory/../../escape.md`), true)
  assert.equal(held('assistant', 'Write'), true)
  assert.equal(
    held('executor', 'NotebookEdit', {
      notebook_path: join(outside, 'a.ipynb'),
    }),
    true,
  )

  // Every agent process carries the hook, and a hook that fails blocks its call.
  const config = testConfig()
  const store = new Store(':memory:')
  const kinds = ['assistant', 'executor'] as const
  const check = async (kind: (typeof kinds)[number]) => {
    const options = buildOptions({
      config,
      session: store.createSession({ kind, cwd }),
      systemPrompt: '',
      mcpServers: {},
      canUseTool: () => Promise.resolve({ behavior: 'allow' }),
      abortController: new AbortController(),
      connectors: [],
    })
    const [matcher] = options.hooks?.PreToolUse ?? []
    assert.ok(matcher, kind)
    assert.equal(matcher.onFailure, 'block', kind)
    const [hook] = matcher.hooks
    assert.ok(hook, kind)
    const answer = (tool_name: string, tool_input: Record<string, unknown>) =>
      hook(
        {
          hook_event_name: 'PreToolUse',
          session_id: 's',
          transcript_path: '',
          cwd,
          tool_name,
          tool_input,
          tool_use_id: 't',
        },
        't',
        { signal: new AbortController().signal },
      )
    assert.deepEqual(
      await answer('Write', { file_path: join(outside, 'x') }),
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'ask',
          permissionDecisionReason: 'The gateway asks the owner.',
        },
      },
      kind,
    )
    assert.deepEqual(await answer('Write', { file_path: join(cwd, 'x') }), {})
    // Claude Code writes plans and the executor's memory itself, without the owner.
    const configDir =
      kind === 'assistant'
        ? config.paths.assistantConfig
        : config.paths.executorConfig
    assert.deepEqual(
      await answer('Write', { file_path: join(configDir, 'plans', 'p.md') }),
      {},
      kind,
    )
    // Named after the root of the git repository when the project folder lies deeper in one.
    const memory = join(
      configDir,
      'projects',
      '-srv-mono',
      'memory',
      'MEMORY.md',
    )
    assert.deepEqual(
      Object.keys(await answer('Write', { file_path: memory })),
      kind === 'executor' ? [] : ['hookSpecificOutput'],
      kind,
    )
  }
  await Promise.all(kinds.map(check))
})

test('no agent writes the code of the instance, while a data folder inside it stays open', () => {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), 'assistant-code-')),
  )
  for (const dir of ['src', 'plugin-git', '.data/workspace'])
    mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, '.env'), '')
  writeFileSync(join(root, 'package.json'), '{}')
  const [config] = parseConfigs(
    { ...BASE_ENV, DATA_DIR: '.data' },
    [],
    root,
    [],
    join(root, '.env'),
  )
  assert.deepEqual(config.paths.code.toSorted(), [
    join(root, 'package.json'),
    join(root, 'plugin-git'),
    join(root, 'src'),
  ])
  for (const settings of [
    assistantSettings(config),
    executorSettings(config),
  ] as unknown as SandboxShape[]) {
    const { deny } = settings.permissions
    assert.ok(deny.includes(`Edit(/${join(root, 'plugin-git')}/**)`))
    assert.ok(!deny.includes(`Read(/${join(root, 'plugin-git')}/**)`))
    assert.ok(!deny.some(rule => rule.includes('.data/workspace')))
  }
  // A folder an agent writes must not hold the instance at all.
  assert.throws(
    () =>
      parseConfigs(
        { ...BASE_ENV, DATA_DIR: '.data', WORKSPACE_DIR: root },
        [],
        root,
        [],
        join(root, '.env'),
      ),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.message.includes('holds the folder of the instance'),
  )
})
