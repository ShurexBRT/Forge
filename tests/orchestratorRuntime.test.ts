import { afterEach, describe, expect, it, vi } from 'vitest'
import { runProcess, workerEnvironment } from '../orchestrator/runner/process'
import { TicketScope } from '../orchestrator/runner/scope'
import { codexWorkspaceArgs, githubGitArgs, verifyRuntime, prepareWorker, assertNoGitHooks } from '../orchestrator/runner/worker'
import { readConfig } from '../orchestrator/runner/preflight'
import { mkdir, mkdtemp, rm, writeFile, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

vi.mock('../orchestrator/runner/process', async original => {
  const module = await original<typeof import('../orchestrator/runner/process')>()
  return { ...module, runProcess: vi.fn(module.runProcess) }
})
const actual = (await vi.importActual<typeof import('../orchestrator/runner/process')>('../orchestrator/runner/process')).runProcess
const run = vi.mocked(runProcess)
const env = { PATH: 'bin', CODEX_HOME: 'model-config', GH_CONFIG_DIR: 'gh-config', npm_config_cache: 'cache', FORGE_AGENT_TOKEN: 'forge-secret', GH_TOKEN: 'gh-secret', GITHUB_TOKEN: 'github-secret', OPENAI_API_KEY: 'openai-secret', GIT_NO_REPLACE_OBJECTS: '0', GIT_REPLACE_REF_BASE: 'refs/other/' }
const dirs: string[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  run.mockReset()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})
describe('runner purpose boundaries', () => {
  it('allows only GH config to runner-owned network commands, only npm cache to npm, no tokens to any subprocess', () => {
    expect(workerEnvironment(env)).toEqual({ PATH: 'bin', CODEX_HOME: 'model-config', GIT_NO_REPLACE_OBJECTS: '1' })
    expect(workerEnvironment(env, 'github')).toEqual({ PATH: 'bin', CODEX_HOME: 'model-config', GH_CONFIG_DIR: 'gh-config', GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' })
    expect(workerEnvironment(env, 'npm')).toEqual({ PATH: 'bin', CODEX_HOME: 'model-config', npm_config_cache: 'cache', GIT_NO_REPLACE_OBJECTS: '1' })
  })
  it('passes the correct environment to a real child process', async () => {
    for (const [key, value] of Object.entries(env)) if (key !== 'PATH') vi.stubEnv(key, value)
    const command = ['-e', 'console.log(JSON.stringify([!!process.env.GH_CONFIG_DIR,!!process.env.npm_config_cache,!!process.env.GH_TOKEN,!!process.env.FORGE_AGENT_TOKEN,process.env.GIT_NO_REPLACE_OBJECTS,!!process.env.GIT_REPLACE_REF_BASE]))']
    const signal = new AbortController().signal
    expect(await actual(process.execPath, command, process.cwd(), signal)).toBe('[false,false,false,false,"1",false]')
    expect(await actual(process.execPath, command, process.cwd(), signal, undefined, 15000, 'stdout', 'github')).toBe('[true,false,false,false,"1",false]')
    expect(await actual(process.execPath, command, process.cwd(), signal, undefined, 15000, 'stdout', 'npm')).toBe('[false,true,false,false,"1",false]')
  })
  it('uses only the exact explicit Windows sandbox mode, preserves POSIX, and rejects other modes', () => {
    const base = ['-a','never','exec','--sandbox','workspace-write','--ephemeral']
    expect(codexWorkspaceArgs({}, 'linux')).toEqual(base)
    expect(codexWorkspaceArgs({ FORGE_WINDOWS_SANDBOX: 'mxc' }, 'win32')).toEqual(['-c','windows.sandbox=mxc',...base])
    expect(() => codexWorkspaceArgs({ FORGE_WINDOWS_SANDBOX: 'mxc' }, 'linux')).toThrow()
    expect(() => codexWorkspaceArgs({ FORGE_WINDOWS_SANDBOX: 'unsafe' }, 'win32')).toThrow()
    expect(() => codexWorkspaceArgs({}, 'win32')).toThrow()
  })
  it('pins the scoped credential helper instead of resolving gh from the worker cwd', () => {
    expect(githubGitArgs('https://github.com/ShurexBRT/Forge.git','ShurexBRT/Forge',['fetch','origin'],'/trusted path/gh')).toContain("credential.https://github.com.helper=!'/trusted path/gh' auth git-credential")
  })
  it('scopes the fixed helper to verified GitHub HTTPS and preserves SSH args', () => {
    expect(githubGitArgs('https://github.com/ShurexBRT/Forge.git','ShurexBRT/Forge',['fetch','origin'],'/trusted/gh')).toEqual(['-c','credential.helper=','-c',"credential.https://github.com.helper=!'/trusted/gh' auth git-credential",'-c','http.followRedirects=false','fetch','origin'])
    expect(githubGitArgs('git@github.com:ShurexBRT/Forge.git','ShurexBRT/Forge',['fetch','origin'],'/trusted/gh')).toEqual(['fetch','origin'])
    expect(() => githubGitArgs('https://example.org/ShurexBRT/Forge.git','ShurexBRT/Forge',['fetch','origin'],'/trusted/gh')).toThrow()
  })
})

describe.skipIf(process.platform === 'win32')('read-only readiness gate', () => {
  async function fixture(writeMarker: boolean, remote = 'https://github.com/ShurexBRT/Forge.git') {
    const directory = await mkdtemp(join(tmpdir(),'forge runtime test '))
    dirs.push(directory)
    const tools = await mkdtemp(join(tmpdir(),'forge tools '))
    dirs.push(tools)
    const git = join(tools,'git'), gh = join(tools,'gh')
    for (const executable of [git, gh]) await writeFile(executable,'#!/bin/sh\nexit 0\n',{mode:0o700})
    const codex = join(directory,'codex')
    await writeFile(codex,'#!/bin/sh\nexit 0\n',{mode:0o700})
    await mkdir(join(directory,'.forge'))
    await writeFile(join(directory,'.forge','runner.json'), JSON.stringify({baseRef:'origin/main',checks:['test'],workerTimeoutMinutes:1}))
    const npm = join(directory,'npm','npm-cli.js')
    await mkdir(dirname(npm),{recursive:true})
    await writeFile(npm,'')
    vi.stubEnv('npm_execpath',npm)
    run.mockImplementation(async (command,args,cwd) => {
      if (command === 'which') return realpath(args[0] === 'git' ? git : args[0] === 'gh' ? gh : codex)
      if (command === git) {
        if (args.includes('--git-path')) return join(directory,'missing-hook')
        if (args[0] === 'remote') return remote
        if (args.includes('ls-remote')) return 'a'.repeat(40)+'\trefs/heads/main'
        if (args.includes('fetch')) throw new Error('Readiness must not fetch')
        return ''
      }
      if (command === gh) return ''
      if (command === codex && args[0] === 'login') return 'Logged in using ChatGPT'
      if (command === codex && args.includes('exec')) {
        if (writeMarker) await writeFile(join(cwd,'marker.txt'),'ORC_RUNTIME_OK')
        return ''
      }
      throw new Error('unexpected command')
    })
    return { directory, config:readConfig({FORGE_PROJECT_KEY:'FOR'},directory) }
  }
  it('verifies actual marker in disposable cwd without fetching or publishing',async()=>{
    const {directory,config}=await fixture(true)
    await verifyRuntime(config,new AbortController().signal)
    const ls = run.mock.calls.find(([,args])=>args.includes('ls-remote'))!
    expect(ls[7]).toBe('github')
    expect(ls[0]).not.toBe('git')
    expect(ls[1].join(' ')).toContain("helper=!'")
    const smoke=run.mock.calls.find(([,args])=>args.includes('exec'))!
    expect(smoke[2]).not.toBe(directory)
    expect(smoke[1]).toContain('--skip-git-repo-check')
    expect(run.mock.calls.some(([,args])=>args.includes('fetch')||args.includes('push')||args.includes('create'))).toBe(false)
  })
  it('fails closed if model exits zero without a marker',async()=>{
    const {config}=await fixture(false)
    await expect(prepareWorker(config,join(config.repoPath,'runner'),new AbortController().signal,TicketScope.parse({projectKey:config.project,projectId:'11111111-1111-4111-8111-111111111111',ticketKey:config.project+'-1',ticketId:'22222222-2222-4222-8222-222222222222',repository:config.repository,role:'Builder',paths:['changed.ts']},config,config.project+'-1'))).rejects.toThrow('workspace-write')
    expect(run.mock.calls.some(([,args])=>args.includes('fetch')||args.includes('push'))).toBe(false)
  })
  it('rejects an unapproved origin before network or model operations',async()=>{
    const {config}=await fixture(true,'https://example.org/ShurexBRT/Forge.git')
    await expect(verifyRuntime(config,new AbortController().signal)).rejects.toThrow()
    expect(run.mock.calls.some(([,args])=>args.includes('ls-remote')||args.includes('exec'))).toBe(false)
  })
})

describe.skipIf(process.platform === 'win32')('real Git hook boundary', () => {
  it('blocks a reference-transaction hook even if pre-push is absent', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'forge-real-hooks-'))
    dirs.push(directory)
    const signal = new AbortController().signal
    const git = await actual('which', ['git'], directory, signal)
    await actual(git, ['init'], directory, signal)
    const hooks = join(directory, 'custom hooks')
    await mkdir(hooks)
    await actual(git, ['config', 'core.hooksPath', hooks], directory, signal)
    await writeFile(join(hooks, 'reference-transaction'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    run.mockImplementation(actual)
    await expect(assertNoGitHooks(git, directory, directory, signal)).rejects.toThrow('hook')
  })
})
