import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { assistantSettings, executorSettings } from '../src/agent/settings.ts'
import { ROOT_DIR } from '../src/config.ts'
import { testConfig } from './helpers.ts'

const PLUGIN = join(ROOT_DIR, 'plugin-git')

/** Ids of the plugin's skills as a session lists them: `<plugin name>:<skill folder>`. */
function skillIds(): string[] {
  const manifest = JSON.parse(
    readFileSync(join(PLUGIN, '.claude-plugin', 'plugin.json'), 'utf8'),
  ) as { name: string }
  return readdirSync(join(PLUGIN, 'skills'), { withFileTypes: true })
    .filter(
      entry =>
        entry.isDirectory() &&
        existsSync(join(PLUGIN, 'skills', entry.name, 'SKILL.md')),
    )
    .map(entry => `${manifest.name}:${entry.name}`)
}

test('both prompts send every commit through a skill that exists', () => {
  assert.ok(skillIds().includes('git:commit'), skillIds().join(', '))
  for (const name of ['assistant', 'executor']) {
    const prompt = readFileSync(join(ROOT_DIR, 'prompts', `${name}.md`), 'utf8')
    assert.ok(
      prompt.includes('`git:commit`'),
      `prompts/${name}.md must name the commit skill`,
    )
  }
})

test('the files the commit skill points to are there', () => {
  const skill = join(PLUGIN, 'skills', 'commit')
  const links = [
    ...readFileSync(join(skill, 'SKILL.md'), 'utf8').matchAll(
      /\]\((references\/[^)#]+)\)/g,
    ),
  ].map(match => match[1] ?? '')
  assert.ok(links.length > 0, 'the skill keeps its recipes in references/')
  for (const link of links) {
    assert.ok(existsSync(join(skill, link)), `${link} is missing`)
  }
})

test('no profile signs its commits', () => {
  const config = testConfig()
  for (const settings of [
    assistantSettings(config),
    executorSettings(config),
  ]) {
    assert.deepEqual(settings.attribution, { commit: '' })
  }
})
