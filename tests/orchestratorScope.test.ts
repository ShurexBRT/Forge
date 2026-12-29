import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TicketScope, assertIndexCase, loadTicketScope, scopedDiff, scopedStatus } from '../orchestrator/runner/scope'
import { runProcess } from '../orchestrator/runner/process'
import { assertNoGitHooks, fetchVerifiedBase } from '../orchestrator/runner/worker'
import { readConfig } from '../orchestrator/runner/preflight'

const directories: string[] = []
const signal = new AbortController().signal
const id = '11111111-1111-4111-8111-111111111111'
const ticketId = '22222222-2222-4222-8222-222222222222'
const key = 'FOR-123'
const value = { projectKey: 'FOR', projectId: id, ticketKey: key, ticketId, role: 'Builder', repository: 'ShurexBRT/Forge', paths: ['src/old.ts', 'src/new.ts'] }
const config = readConfig({ FORGE_PROJECT_KEY: 'FOR' }, process.cwd())
const parse = (overrides: Record<string, unknown> = {}) => TicketScope.parse({ ...value, ...overrides }, config, key)
const git = (cwd: string, args: string[]) => runProcess('git', args, cwd, signal, undefined, 10000, 'raw')
const rawArgs = ['diff', '--raw', '-z', '--no-renames', '--no-abbrev', '--no-ext-diff', '--no-textconv']
async function root() {
  const dir = await mkdtemp(join(tmpdir(), 'forge scope '))
  directories.push(dir)
  return dir
}
async function repository() {
  const cwd = await root()
  await git(cwd, ['init', '-q'])
  await git(cwd, ['config', 'user.name', 'Fixture'])
  await git(cwd, ['config', 'user.email', 'fixture@example.invalid'])
  await mkdir(join(cwd, 'src'))
  await writeFile(join(cwd, 'src/old.ts'), 'original\n')
  await git(cwd, ['add', '--', 'src/old.ts'])
  await git(cwd, ['commit', '-qm', 'base'])
  return cwd
}
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }) })

describe('operator publication scope', () => {
  it.each([
    { paths: [] }, { paths: null }, { paths: ['../outside'] }, { paths: ['/outside'] },
    { paths: ['C:/outside'] }, { paths: ['src\\old.ts'] }, { paths: ['src/*'] },
    { paths: ['src/a', 'SRC/b'] }, { paths: ['a', 'a/b'] }, { paths: ['a', 'A'] },
    { paths: ['src/.git/config'] }, { paths: ['src/.env.local'] }, { paths: ['src/NUL.txt'] },
    { paths: ['src/credentials.json'] }, { paths: ['src/old.ts.'] }, { paths: ['src/old.ts', 'src/old.ts'] },
    { role: 'QA' }, { projectKey: 'MAY' }, { repository: 'other/repo' }, { ticketKey: 'FOR-124' },
    { ticketId: 'not-an-id' }, { extra: true },
  ])('denies invalid approval %# without disclosing paths', overrides => {
    expect(() => parse(overrides)).toThrow('scope missing, invalid or exceeded')
  })
  it('requires a real operator scope file and rejects duplicate JSON keys', async () => {
    const cwd = await root()
    const local = { ...config, repoPath: cwd }
    await expect(loadTicketScope(local, key)).rejects.toThrow('scope')
    await mkdir(join(cwd, '.forge-runner/scopes'), { recursive: true })
    const file = join(cwd, '.forge-runner/scopes', key + '.json')
    await writeFile(file, JSON.stringify(value))
    const scope = await loadTicketScope(local, key)
    expect(scope.paths).toEqual(value.paths)
    expect(Object.isFrozen(scope.paths)).toBe(true)
    await writeFile(file, JSON.stringify(value).replace('{', '{"role":"QA",'))
    await expect(loadTicketScope(local, key)).rejects.toThrow('scope')
    // A model changing the on-disk file cannot expand the captured object.
    expect(() => scope.assertAllowed('extra.ts')).toThrow('scope')
  })
  it('rejects case aliases even if Git and the filesystem fold case', async () => {
    const cwd = await root()
    await mkdir(join(cwd, 'SRC'))
    await writeFile(join(cwd, 'SRC', 'old.ts'), 'test')
    await expect(parse().assertFilesystem(cwd)).rejects.toThrow('scope')
    expect(() => assertIndexCase('SRC/old.ts\0', parse())).toThrow('scope')
  })
  it.skipIf(process.platform === 'win32')('rejects symbolic files and their tree modes', async () => {
    const cwd = await repository()
    await symlink('old.ts', join(cwd, 'src/new.ts'))
    await expect(parse().assertFilesystem(cwd)).rejects.toThrow('scope')
    await git(cwd, ['add', '--', 'src/new.ts'])
    expect(() => scopedDiff(':000000 120000 ' + '0'.repeat(40) + ' ' + 'a'.repeat(40) + ' A\0src/new.ts\0', parse())).toThrow('scope')
  })
  it('permits an exact rename only when both endpoints are approved, and compares real staged and committed trees', async () => {
    const cwd = await repository()
    const base = (await git(cwd, ['rev-parse', 'HEAD'])).trim()
    await rename(join(cwd, 'src/old.ts'), join(cwd, 'src/new.ts'))
    const status = await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'])
    const scope = parse()
    expect(scopedStatus(status, scope)).toEqual(['src/new.ts', 'src/old.ts'])
    expect(() => scopedStatus(status, parse({ paths: ['src/new.ts'] }))).toThrow('scope')
    await scope.assertFilesystem(cwd)
    await git(cwd, ['--literal-pathspecs', 'add', '--all', '--', ...scopedStatus(status, scope)])
    const staged = scopedDiff(await git(cwd, [...rawArgs, '--cached', base, '--']), scope)
    expect(staged).not.toBe('')
    await git(cwd, ['commit', '-qm', 'approved'])
    const commit = (await git(cwd, ['rev-parse', 'HEAD'])).trim()
    expect(scopedDiff(await git(cwd, [...rawArgs, base, commit, '--']), scope)).toBe(staged)
    await writeFile(join(cwd, 'src/other.ts'), 'unauthorized')
    const drift = await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'])
    expect(() => scopedStatus(drift, scope)).toThrow('scope')
  })
  it('rejects unapproved adds, edits, deletes, malformed or truncated reports', () => {
    const scope = parse()
    for (const raw of ['?? src/extra.ts\0', ' M src/extra.ts\0', ' D src/extra.ts\0', 'M  src/old.ts', 'A  .forge-worker-result.json\0', 'R  src/old.ts\0src/new.ts\0']) {
      expect(() => scopedStatus(raw, scope)).toThrow('scope')
    }
    expect(scopedStatus(' M src/old.ts\0?? .forge-worker-result.json\0', scope)).toEqual(['src/old.ts'])
  })
  it('fails closed on actual replace refs and compares actual objects, not substituted trees', async () => {
    const cwd = await repository()
    const base = (await git(cwd, ['rev-parse', 'HEAD'])).trim()
    await writeFile(join(cwd, 'src/extra.ts'), 'unapproved fixture')
    await git(cwd, ['add', '--', 'src/extra.ts'])
    await git(cwd, ['commit', '-qm', 'alternate tree'])
    const alternate = (await git(cwd, ['rev-parse', 'HEAD'])).trim()
    await git(cwd, ['replace', base, alternate])
    // Demonstrate the old failure mode with an intentionally unprotected fixture command.
    const env = { ...process.env }
    delete env.GIT_NO_REPLACE_OBJECTS
    const unsafeGit = (args: string[], dir = cwd) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    expect(unsafeGit([...rawArgs, base, alternate, '--'])).toBe('')
    const linked = await root()
    await rm(linked, { recursive: true, force: true })
    unsafeGit(['worktree', 'add', '--detach', linked, base])
    await writeFile(join(linked, 'src/old.ts'), 'approved change')
    unsafeGit(['add', '--', 'src/old.ts'], linked)
    const hiddenStaged = unsafeGit([...rawArgs, '--cached', base, '--'], linked)
    expect(scopedDiff(hiddenStaged, parse())).not.toBe('')
    unsafeGit(['commit', '-qm', 'apparently approved'], linked)
    const candidate = unsafeGit(['rev-parse', 'HEAD'], linked).trim()
    expect(scopedDiff(unsafeGit([...rawArgs, base, candidate, '--'], linked), parse())).toBe(hiddenStaged)
    await git(cwd, ['pack-refs', '--all'])
    await expect(assertNoGitHooks('git', linked, cwd, signal)).rejects.toThrow('replacement')
    const guarded = await git(linked, [...rawArgs, base, candidate, '--'])
    expect(() => scopedDiff(guarded, parse())).toThrow('scope')
  })
  it('rejects graft files including shared linked-worktree history', async () => {
    const cwd = await repository()
    const base = (await git(cwd, ['rev-parse', 'HEAD'])).trim()
    const linked = join(cwd, 'linked')
    await git(cwd, ['worktree', 'add', '--detach', linked, base])
    const grafts = (await git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'info/grafts'])).trim()
    await writeFile(grafts, base + '\n')
    await expect(assertNoGitHooks('git', linked, cwd, signal)).rejects.toThrow('graft')
  })
  it('pins the actual remote base even when the local tracking ref diverges and is excluded from normal fetch', async () => {
    const cwd = await repository()
    const remote = await root()
    await git(remote, ['init', '--bare', '-q'])
    const base = (await git(cwd, ['rev-parse', 'HEAD'])).trim()
    await git(cwd, ['remote', 'add', 'origin', remote])
    await git(cwd, ['push', 'origin', 'HEAD:refs/heads/main'])
    await git(cwd, ['push', 'origin', 'HEAD:refs/heads/other'])
    await writeFile(join(cwd, 'src/extra.ts'), 'unapproved fixture')
    await git(cwd, ['add', '--', 'src/extra.ts'])
    await git(cwd, ['commit', '-qm', 'divergent local tracking commit'])
    const divergent = (await git(cwd, ['rev-parse', 'HEAD'])).trim()
    await git(cwd, ['reset', '--hard', base])
    await git(cwd, ['update-ref', 'refs/remotes/origin/main', divergent])
    await git(cwd, ['config', 'remote.origin.fetch', '+refs/heads/other:refs/remotes/origin/other'])
    await git(cwd, ['fetch', 'origin'])
    expect((await git(cwd, ['rev-parse', 'refs/remotes/origin/main'])).trim()).toBe(divergent)
    const remoteResult = (await git(cwd, ['ls-remote', '--exit-code', 'origin', 'refs/heads/main'])).trim()
    expect(remoteResult).toBe(base + '\trefs/heads/main')
    const call = async (args: string[]) => (await git(cwd, args)).trim()
    const verified = await fetchVerifiedBase('refs/heads/main', base, call, call)
    expect(verified).toBe(base)
    expect((await git(cwd, ['rev-parse', 'refs/remotes/origin/main'])).trim()).toBe(divergent)
    await expect(fetchVerifiedBase('refs/heads/main', divergent, call, call)).rejects.toThrow('base')
    const linked = await root()
    await rm(linked, { recursive: true, force: true })
    await git(cwd, ['worktree', 'add', '--detach', linked, verified])
    await writeFile(join(linked, 'src/old.ts'), 'approved change')
    await git(linked, ['add', '--', 'src/old.ts'])
    const staged = scopedDiff(await git(linked, [...rawArgs, '--cached', base, '--']), parse())
    await git(linked, ['commit', '-qm', 'approved'])
    const candidate = (await git(linked, ['rev-parse', 'HEAD'])).trim()
    expect(scopedDiff(await git(linked, [...rawArgs, base, candidate, '--']), parse())).toBe(staged)
  })
  it('does not truncate or trim security-critical command results', async () => {
    expect(await runProcess(process.execPath, ['-e', 'process.stdout.write(" M file\\0")'], process.cwd(), signal, undefined, 10000, 'raw')).toBe(' M file\0')
    await expect(runProcess(process.execPath, ['-e', 'process.stdout.write("x".repeat(1100000))'], process.cwd(), signal, undefined, 10000, 'raw')).rejects.toThrow('safety limit')
  })
})
