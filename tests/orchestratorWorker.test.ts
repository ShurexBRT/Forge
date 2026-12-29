import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { TicketScope } from '../orchestrator/runner/scope'
import { prepareWorker, resolveCodexCommand } from '../orchestrator/runner/worker'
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
const nextCommit = 'b'.repeat(40)
const raw = ':000000 100644 ' + '0'.repeat(40) + 'c'.repeat(40).padStart(41, ' ') + ' A\0changed.ts\0'
const id = '11111111-1111-4111-8111-111111111111'
const executionId = '22222222-2222-4222-8222-222222222222'

async function fixture(status = 'Logged in using ChatGPT', mode = 0o700, addHookAfterNpm = false, driftAfterNpm = false, replacement: 'none' | 'preflight' | 'post-check' = 'none', baseFault: 'none' | 'fetch-mismatch' | 'remote-moved' = 'none') {
  const directory = await mkdtemp(join(tmpdir(), 'forge worker '))
  directories.push(directory)
  await mkdir(join(directory, '.forge'))
  await writeFile(join(directory, '.forge', 'runner.json'), JSON.stringify({ baseRef: 'origin/main', checks: ['test'], workerTimeoutMinutes: 1 }))
  const toolsDirectory = await mkdtemp(join(tmpdir(),'forge trusted tools '))
  directories.push(toolsDirectory)
  const git = join(toolsDirectory,'git'), gh = join(toolsDirectory,'gh')
  for (const executable of [git, gh]) await writeFile(executable,'#!/bin/sh\nexit 0\n',{mode:0o700})
  let codex = join(directory, 'codex native')
  await writeFile(codex, '#!/bin/sh\nif [ "$1" = login ]; then\n  printf "%s\\n" "' + status + '" >&2\n  exit 0\nfi\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = --skip-git-repo-check ]; then\n    printf ORC_RUNTIME_OK > marker.txt\n    exit 0\n  fi\n  if [ "$1" = --output-last-message ]; then\n    shift\n    printf \'%s\\n\' \'{"result":"PASS","summary":"fixture","risks":"none"}\' > "$1"\n    exit 0\n  fi\n  shift\ndone\nexit 1\n', { mode })
  codex = await realpath(codex)
  const npm = join(directory, 'npm-cli.js')
  await writeFile(npm, '')
  vi.stubEnv('npm_execpath', npm)
  let modeled = false, staged = false, committed = false, npmRan = false
  run.mockImplementation(async (...call) => {
    const [command, originalArgs] = call
    const args = originalArgs[0] === '-C' ? originalArgs.slice(2) : originalArgs
    if (command === 'which') return args[0] === 'git' ? git : args[0] === 'gh' ? gh : codex
    // Delegate actual executable launch, not an imitation of stdout/status.
    // The old Node-wrapper path deliberately fails for this non-JS executable.
    if (command === codex || args[0] === codex) {
      const response = await actualRun(...call)
      if (args.includes('--output-last-message')) {
        await writeFile(join(call[2], 'changed.ts'), 'approved change')
        modeled = true
      }
      return response
    }
    if (command === git) {
      if (args[0] === 'worktree') {
        await mkdir(args[4], { recursive: true })
        await writeFile(join(args[4], 'AGENTS.md'), 'fixture')
      }
      if (args.includes('ls-remote')) return args.includes('refs/heads/main') ? (baseFault === 'remote-moved' && npmRan ? nextCommit : commit) + '\trefs/heads/main' : nextCommit + '\trefs/heads/codex/for-49-22222222'
      if (args.includes('--git-path')) return join(directory, args.includes('info/grafts') ? 'missing-graft' : 'missing-hook')
      if (args[0] === 'rev-parse') return args.includes('--verify') && baseFault === 'fetch-mismatch' ? nextCommit : committed ? nextCommit : commit
      if (args[0] === 'cat-file') return 'tree ' + 'd'.repeat(40) + '\nparent ' + commit + '\n\nfixture'
      if (args[0] === 'for-each-ref') return replacement === 'preflight' || (replacement === 'post-check' && npmRan) ? 'refs/replace/' + commit + '\n' : ''
      if (args[0] === 'status' && args.includes('-z')) return committed || !modeled ? '' : driftAfterNpm && npmRan ? '?? secret.txt\0?? changed.ts\0' : staged ? 'A  changed.ts\0' : '?? changed.ts\0'
      if (args[0] === 'ls-files') return staged ? 'changed.ts\0' : ''
      if (args[0] === '--literal-pathspecs') { staged = true; return '' }
      if (args[0] === 'commit') { committed = true; return '' }
      if (args[0] === 'diff' && args.includes('--raw')) return args.includes(nextCommit) || (staged && !committed && (args.includes('--cached') || args.includes('HEAD'))) ? raw : ''
      if (args[0] === 'symbolic-ref') return 'codex/for-49-22222222'
      if (args[0] === 'remote') return 'https://github.com/ShurexBRT/Forge.git'
      if (args[0] === 'diff' && args.includes('--name-only')) return 'changed.ts'
      return ''
    }
    if (command === gh) return args[0] === 'pr' ? 'https://github.com/ShurexBRT/Forge/pull/999' : ''
    if (command === process.execPath && args[0] === npm) {
      if (args[1] === 'run') npmRan = true
      if (addHookAfterNpm && args[1] === 'run') await writeFile(join(directory, 'missing-hook'), 'untrusted hook')
      return ''
    }
    throw new Error('Unexpected fixture command')
  })
  return { directory, codex, git, gh, config: readConfig({ FORGE_PROJECT_KEY: 'FOR' }, directory) }
}
function scope(config: ReturnType<typeof readConfig>) {
  return TicketScope.parse({ projectKey: 'FOR', projectId: id, ticketKey: 'FOR-49', ticketId: id, repository: config.repository, role: 'Builder', paths: ['changed.ts'] }, config, 'FOR-49')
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
    const { directory, codex, git, gh, config } = await fixture()
    const signal = new AbortController().signal
    const work = await prepareWorker(config, join(directory, 'runner'), signal, scope(config))
    expect(run.mock.calls.some(([command, args]) => command === codex && args.join(' ') === 'login status')).toBe(true)
    await expect(work(bundle(), signal, vi.fn().mockResolvedValue(undefined))).resolves.toMatchObject({ pullRequest: 'https://github.com/ShurexBRT/Forge/pull/999' })
    expect(run.mock.calls.some(([command, args]) => command === codex && args[0] === '-a' && args.includes('exec') && args.includes('--output-last-message'))).toBe(true)
    expect(run.mock.calls.some(([command, args]) => command === process.execPath && args[0] === codex)).toBe(false)
    const fetch = run.mock.calls.find(([,args]) => args.includes('fetch'))!
    expect(fetch[1]).toContain('--refmap=')
    expect(fetch[1]).toContain('refs/heads/main')
    expect(run.mock.calls.some(([,args]) => args.includes('FETCH_HEAD^{commit}'))).toBe(true)
    const push = run.mock.calls.find(([,args]) => args.includes('push'))!
    expect(push[0]).toBe(git)
    expect(push[2]).toBe(directory)
    expect(push[1][0]).toBe('-C')
    expect(push[1]).toContain(nextCommit + ':refs/heads/codex/for-49-22222222')
    const pr = run.mock.calls.find(([,args]) => args[0] === 'pr')!
    expect(pr[0]).toBe(gh)
    expect(pr[2]).toBe(directory)
    expect(pr[7]).toBe('github')
  })
  it('does not push or open a PR if a repo npm check introduces a hook', async () => {
    const { directory, config } = await fixture('Logged in using ChatGPT', 0o700, true)
    const signal = new AbortController().signal
    const work = await prepareWorker(config, join(directory, 'runner'), signal, scope(config))
    await expect(work(bundle(), signal, vi.fn().mockResolvedValue(undefined))).rejects.toThrow('Git hook')
    expect(run.mock.calls.some(([,args]) => args.includes('push') || args[0] === 'pr')).toBe(false)
  })
  it('rejects post-check out-of-scope drift without push or PR', async () => {
    const { directory, config } = await fixture('Logged in using ChatGPT', 0o700, false, true)
    const signal = new AbortController().signal
    const save = vi.fn().mockResolvedValue(undefined)
    const work = await prepareWorker(config, join(directory, 'runner'), signal, scope(config))
    await expect(work(bundle(), signal, save)).rejects.toThrow('scope')
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ worktree: expect.any(String) }))
    expect(run.mock.calls.some(([,args]) => args.includes('push') || args[0] === 'pr')).toBe(false)
  })
  it('rejects replacement refs in preflight before claim, model or fetch', async () => {
    const { directory, config, codex } = await fixture('Logged in using ChatGPT', 0o700, false, false, 'preflight')
    await expect(prepareWorker(config, join(directory, 'runner'), new AbortController().signal, scope(config))).rejects.toThrow('replacement')
    expect(run.mock.calls.some(([command, args]) => command === codex || args.includes('fetch') || args.includes('push'))).toBe(false)
  })
  it('rejects replacement refs appearing after checks without commit, push or PR', async () => {
    const { directory, config } = await fixture('Logged in using ChatGPT', 0o700, false, false, 'post-check')
    const signal = new AbortController().signal
    const save = vi.fn().mockResolvedValue(undefined)
    const work = await prepareWorker(config, join(directory, 'runner'), signal, scope(config))
    await expect(work(bundle(), signal, save)).rejects.toThrow('replacement')
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ worktree: expect.any(String) }))
    expect(run.mock.calls.some(([,args]) => args.includes('commit') || args.includes('push') || args[0] === 'pr')).toBe(false)
  })
  it('refuses a fetched commit that differs from the verified remote base before claim', async () => {
    const { directory, config } = await fixture('Logged in using ChatGPT', 0o700, false, false, 'none', 'fetch-mismatch')
    await expect(prepareWorker(config, join(directory, 'runner'), new AbortController().signal, scope(config))).rejects.toThrow('base')
    expect(run.mock.calls.some(([,args]) => args.includes('worktree') || args.includes('push'))).toBe(false)
  })
  it('refuses publication if the remote base moves after checks', async () => {
    const { directory, config } = await fixture('Logged in using ChatGPT', 0o700, false, false, 'none', 'remote-moved')
    const signal = new AbortController().signal
    const work = await prepareWorker(config, join(directory, 'runner'), signal, scope(config))
    await expect(work(bundle(), signal, vi.fn().mockResolvedValue(undefined))).rejects.toThrow('base')
    expect(run.mock.calls.some(([,args]) => args.includes('push') || args[0] === 'pr')).toBe(false)
  })
  it('rejects unrecognized login status even when the CLI exits zero, before fetching or preparing work', async () => {
    const { directory, config } = await fixture('Not logged in')
    await expect(prepareWorker(config, join(directory, 'runner'), new AbortController().signal, scope(config))).rejects.toThrow('Codex authentication')
    expect(run.mock.calls.some(([, args]) => args.includes('fetch'))).toBe(false)
  })
  it('rejects a non-executable path before even trying login or fetching', async () => {
    const { directory, codex, config } = await fixture('Logged in using ChatGPT', 0o600)
    await expect(prepareWorker(config, join(directory, 'runner'), new AbortController().signal, scope(config))).rejects.toThrow('Codex executable')
    expect(run.mock.calls.some(([command, args]) => command === codex || args[0] === codex)).toBe(false)
    expect(run.mock.calls.some(([, args]) => args.includes('fetch'))).toBe(false)
  })
})

describe('Codex discovery and platform boundary', () => {
  it('retains the Windows Node shim descriptor, including spaces in the discovered path', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'forge windows shim '))
    directories.push(directory)
    const shim = join(directory, 'codex.cmd')
    const entry = join(directory, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
    await mkdir(dirname(entry), { recursive: true })
    await writeFile(shim, '@echo off')
    await writeFile(entry, 'console.error("Logged in using ChatGPT")')
    run.mockResolvedValue(shim)
    const signal = new AbortController().signal
    const command = await resolveCodexCommand(directory, signal, 'win32')
    expect(command).toEqual({ executable: process.execPath, prefixArgs: [await realpath(entry)] })
    expect(run).toHaveBeenCalledWith('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-Command codex.cmd -ErrorAction Stop).Source'], directory, signal)
    await expect(actualRun(command.executable, [...command.prefixArgs, 'login', 'status'], directory, signal, undefined, 15_000, 'combined')).resolves.toBe('Logged in using ChatGPT')
  })
  it('rejects unavailable discovery without leaking lookup errors', async () => {
    run.mockRejectedValue(new Error('fixture-secret-from-command'))
    const failure = resolveCodexCommand(process.cwd(), new AbortController().signal, 'linux')
    await expect(failure).rejects.toThrow('Codex executable is missing, unsupported, or inaccessible')
    await expect(failure).rejects.not.toThrow('fixture-secret-from-command')
  })
  it('rejects a directory or missing file instead of attempting to launch it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'forge invalid tool '))
    directories.push(directory)
    for (const path of [directory, join(directory, 'missing')]) {
      run.mockResolvedValue(path)
      await expect(resolveCodexCommand(directory, new AbortController().signal, 'linux')).rejects.toThrow('Codex executable')
    }
  })
  it('keeps stderr private by default and reports only the fixed error for a failed process', async () => {
    const signal = new AbortController().signal
    await expect(actualRun(process.execPath, ['-e', 'console.log("stdout"); console.error("fixture-secret")'], process.cwd(), signal)).resolves.toBe('stdout')
    const failure = actualRun(process.execPath, ['-e', 'console.error("fixture-secret"); process.exit(1)'], process.cwd(), signal, undefined, 15_000, 'combined')
    await expect(failure).rejects.toThrow('Local process failed (exit 1)')
    await expect(failure).rejects.not.toThrow('fixture-secret')
  })
})
