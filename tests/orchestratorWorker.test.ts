import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareWorker } from '../orchestrator/runner/worker'
import { runProcess } from '../orchestrator/runner/process'
import type { TicketBundle } from '../orchestrator/runner/gateway'
import { readConfig } from '../orchestrator/runner/preflight'

vi.mock('../orchestrator/runner/process', async importOriginal => {
  const original = await importOriginal<typeof import('../orchestrator/runner/process')>()
  return { ...original, runProcess: vi.fn(original.runProcess) }
})
const actualRun = (await vi.importActual<typeof import('../orchestrator/runner/process')>('../orchestrator/runner/process')).runProcess
const run = vi.mocked(runProcess)
const directories: string[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  run.mockReset()
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})
const commit = 'a'.repeat(40)
const id = '11111111-1111-4111-8111-111111111111'
const executionId = '22222222-2222-4222-8222-222222222222'

async function fixture(status = 'Logged in using ChatGPT', mode = 0o700) {
  const directory = await mkdtemp(join(tmpdir(), 'forge worker '))
  directories.push(directory)
  await mkdir(join(directory, '.forge'))
  await writeFile(join(directory, '.forge', 'runner.json'), JSON.stringify({ baseRef: 'origin/main', checks: ['test'], workerTimeoutMinutes: 1 }))
  const codex = join(directory, 'codex native')
  await writeFile(codex, '#!/bin/sh\nif [ "$1" = login ]; then\n  printf "%s\\n" "' + status + '" >&2\n  exit 0\nfi\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = --output-last-message ]; then\n    shift\n    printf \'%s\\n\' \'{"result":"PASS","summary":"fixture","risks":"none"}\' > "$1"\n    exit 0\n  fi\n  shift\ndone\nexit 1\n', { mode })
  const npm = join(directory, 'npm-cli.js')
  await writeFile(npm, '')
  vi.stubEnv('npm_execpath', npm)
  run.mockImplementation(async (...call) => {
    const [command, args] = call
    if (command === 'which') return codex
    // Delegate actual executable launch, not an imitation of stdout/status.
    // The old Node-wrapper path deliberately fails for this non-JS executable.
    if (command === codex || args[0] === codex) return actualRun(...call)
    if (command === 'git') {
      if (args[0] === 'worktree') {
        await mkdir(args[4], { recursive: true })
        await writeFile(join(args[4], 'AGENTS.md'), 'fixture')
      }
      if (args[0] === 'rev-parse') return commit
      if (args[0] === 'symbolic-ref') return 'codex/for-49-22222222'
      if (args[0] === 'remote') return 'https://github.com/ShurexBRT/Forge.git'
      if (args[0] === 'diff' && args.includes('--name-only')) return 'changed.ts'
      return ''
    }
    if (command === 'gh') return args[0] === 'pr' ? 'https://github.com/ShurexBRT/Forge/pull/999' : ''
    if (command === process.execPath && args[0] === npm) return ''
    throw new Error('Unexpected fixture command')
  })
  return { directory, codex, config: readConfig({ FORGE_PROJECT_KEY: 'FOR' }, directory) }
}
function bundle(): TicketBundle {
  return {
    ticket: { id, project_id: id, ticket_number: 49, title: 'Native launch', description: 'Fixture', assigned_agent: 'Builder', status: 'In Progress' },
    project: { id, key: 'FOR' }, agent: { id, role: 'Builder' }, criteria: [], comments: [], agent_runs: [], dependencies: [],
    project_direction: { status: 'defined' }, open_decisions: [], active_runtime_blocker: null, guard: { blockers: [], warnings: [], direction_status: 'defined' },
    active_lease: { execution_id: executionId, agent_id: id, agent_role: 'Builder', status: 'active', lease_until: new Date(Date.now() + 1800000).toISOString() },
  }
}

describe.skipIf(process.platform === 'win32')('native Codex worker executable', () => {
  it('runs the actual non-JS executable directly for login (stderr) and work, using argument arrays', async () => {
    const { directory, codex, config } = await fixture()
    const signal = new AbortController().signal
    const work = await prepareWorker(config, join(directory, 'runner'), signal)
    expect(run.mock.calls.some(([command, args]) => command === codex && args.join(' ') === 'login status')).toBe(true)
    await expect(work(bundle(), signal, vi.fn().mockResolvedValue(undefined))).resolves.toMatchObject({ pullRequest: 'https://github.com/ShurexBRT/Forge/pull/999' })
    expect(run.mock.calls.some(([command, args]) => command === codex && args[0] === '-a' && args.includes('exec') && args.includes('--output-last-message'))).toBe(true)
    expect(run.mock.calls.some(([command, args]) => command === process.execPath && args[0] === codex)).toBe(false)
  })
  it('rejects unrecognized login status even when the CLI exits zero, before fetching or preparing work', async () => {
    const { directory, config } = await fixture('Not logged in')
    await expect(prepareWorker(config, join(directory, 'runner'), new AbortController().signal)).rejects.toThrow('Codex authentication')
    expect(run.mock.calls.some(([command, args]) => command === 'git' && args[0] === 'fetch')).toBe(false)
  })
  it('rejects a non-executable path before even trying login or fetching', async () => {
    const { directory, codex, config } = await fixture('Logged in using ChatGPT', 0o600)
    await expect(prepareWorker(config, join(directory, 'runner'), new AbortController().signal)).rejects.toThrow('Codex executable')
    expect(run.mock.calls.some(([command, args]) => command === codex || args[0] === codex)).toBe(false)
    expect(run.mock.calls.some(([command, args]) => command === 'git' && args[0] === 'fetch')).toBe(false)
  })
})
