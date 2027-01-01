import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isRecord, isUuid, type TicketBundle } from './gateway.ts'
import { PreflightError, type Config } from './preflight.ts'

const denied = () => new PreflightError('Owner file scope missing, invalid or exceeded; reconcile locally. No publication authorized.')
const safeComponent = (part: string) => /^[A-Za-z0-9._ -]+$/.test(part)
  && part !== '.' && part !== '..' && !part.startsWith(' ') && !/[. ]$/.test(part)
  && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part)
  && !/^(?:\.git|\.forge-runner|\.forge-worker-.*|\.env(?:\..*)?|auth\.json|credentials.*|.*\.(?:pem|key))$/i.test(part)

function validatePath(path: unknown): asserts path is string {
  if (typeof path !== 'string' || path.length > 240 || !path.split('/').every(safeComponent)) throw denied()
}

export class TicketScope {
  readonly projectKey: string
  readonly projectId: string
  readonly ticketKey: string
  readonly ticketId: string
  readonly repository: string
  readonly paths: readonly string[]
  private constructor(
    projectKey: string, projectId: string, ticketKey: string,
    ticketId: string, repository: string, paths: string[],
  ) {
    this.projectKey = projectKey
    this.projectId = projectId
    this.ticketKey = ticketKey
    this.ticketId = ticketId
    this.repository = repository
    this.paths = Object.freeze([...paths])
    Object.freeze(this)
  }

  static parse(value: unknown, config: Pick<Config, 'project' | 'repository'>, ticketKey: string): TicketScope {
    if (!isRecord(value) || Object.keys(value).sort().join(',') !== 'paths,projectId,projectKey,repository,role,ticketId,ticketKey'
      || value.role !== 'Builder' || value.projectKey !== config.project || value.repository !== config.repository
      || value.ticketKey !== ticketKey || !ticketKey.startsWith(config.project + '-') || !/^[0-9]+$/.test(ticketKey.slice(config.project.length + 1))
      || !isUuid(value.projectId) || !isUuid(value.ticketId) || !Array.isArray(value.paths)
      || !value.paths.length || value.paths.length > 256) throw denied()
    const prefixes = new Map<string, string>()
    const exact = new Set<string>()
    for (const path of value.paths) {
      validatePath(path)
      if (exact.has(path.toLowerCase())) throw denied()
      exact.add(path.toLowerCase())
      const components = path.split('/')
      for (let count = 1; count <= components.length; count++) {
        const prefix = components.slice(0, count).join('/')
        const key = prefix.toLowerCase()
        if (prefixes.has(key) && prefixes.get(key) !== prefix) throw denied()
        prefixes.set(key, prefix)
      }
    }
    for (const path of exact) {
      const components = path.split('/')
      for (let count = 1; count < components.length; count++) {
        if (exact.has(components.slice(0, count).join('/'))) throw denied()
      }
    }
    if ([...exact].reduce((size, path) => size + path.length + 3, 0) > 12000) throw denied()
    return new TicketScope(config.project, value.projectId, ticketKey, value.ticketId, config.repository, value.paths)
  }

  assertBundle(bundle: TicketBundle, ticketKey: string) {
    if (bundle.project.key !== this.projectKey || bundle.project.id !== this.projectId
      || bundle.ticket.project_id !== this.projectId || bundle.ticket.id !== this.ticketId
      || bundle.agent.role !== 'Builder' || bundle.ticket.assigned_agent !== 'Builder'
      || ticketKey !== this.ticketKey || `${bundle.project.key}-${bundle.ticket.ticket_number}` !== this.ticketKey) throw denied()
  }

  assertAllowed(path: string) {
    validatePath(path)
    if (!this.paths.includes(path)) throw denied()
  }

  async assertFilesystem(root: string) {
    for (const path of this.paths) {
      await assertExactFile(root, path, true)
    }
  }
}

// Exact spelling, not filesystem case folding. No symlinks, junctions,
// non-regular files, hardlinks, or ambiguous ancestor aliases.
async function assertExactFile(root: string, path: string, missingAllowed: boolean) {
  try {
    const rootInfo = await lstat(root)
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw denied()
    const parts = path.split('/')
    let directory = root
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]
      const aliases = (await readdir(directory)).filter(name => name.toLowerCase() === part.toLowerCase())
      if (!aliases.length && missingAllowed) return
      if (aliases.length !== 1 || aliases[0] !== part) throw denied()
      directory = join(directory, part)
      const info = await lstat(directory)
      if (info.isSymbolicLink() || (i === parts.length - 1 ? !info.isFile() || info.nlink !== 1 : !info.isDirectory())) throw denied()
    }
  } catch { throw denied() }
}

// This is operator-authored state in the ignored trusted checkout, not a
// repository instruction, model result, ticket comment or worker artifact.
export async function loadTicketScope(config: Config, ticketKey: string) {
  if (!/^[A-Z][A-Z0-9]*-[0-9]+$/.test(ticketKey)) throw denied()
  const relative = `.forge-runner/scopes/${ticketKey}.json`
  try {
    await assertExactFile(config.repoPath, relative, false)
    const file = join(config.repoPath, relative)
    if ((await lstat(file)).size > 65536) throw denied()
    const raw = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '')
    // The accepted format has seven unique ASCII property names and no
    // escapes. Reject duplicate JSON keys before JSON.parse can discard them.
    if (raw.includes('\\') || (raw.match(/"[^"\r\n]*"\s*:/g) ?? []).length !== 7) throw denied()
    return TicketScope.parse(JSON.parse(raw), config, ticketKey)
  } catch { throw denied() }
}

function records(raw: string): string[] {
  if (!raw) return []
  if (!raw.endsWith('\0')) throw denied()
  const parts = raw.slice(0, -1).split('\0')
  if (parts.some(part => !part)) throw denied()
  return parts
}
const internalArtifacts = new Set(['.forge-worker-schema.json', '.forge-worker-result.json'])

// --no-renames means both endpoints of a rename appear independently.
// Only the two runner artifacts may be untracked; never let them be staged.
export function scopedStatus(raw: string, scope: TicketScope): string[] {
  const paths = new Set<string>()
  for (const row of records(raw)) {
    const match = /^(\?\?|[ MAD][ MAD]) (.+)$/s.exec(row)
    if (!match || match[1] === '  ' || match[1] === 'DD' || match[1] === 'AA') throw denied()
    const [, status, path] = match
    if (status === '??' && internalArtifacts.has(path)) continue
    scope.assertAllowed(path)
    paths.add(path)
  }
  return [...paths].sort()
}

// Git raw diff includes both tree modes. Reject nonregular files even if
// deleted from the worktree, and reject copies/renames unless split A/D.
export function scopedDiff(raw: string, scope: TicketScope): string {
  const parts = records(raw)
  if (parts.length % 2) throw denied()
  for (let i = 0; i < parts.length; i += 2) {
    const match = /^:(000000|100644|100755) (000000|100644|100755) [a-f0-9]{40,64} [a-f0-9]{40,64} ([AMD])$/.exec(parts[i])
    if (!match) throw denied()
    const [, oldMode, newMode, status] = match
    if ((status === 'A' && (oldMode !== '000000' || newMode === '000000'))
      || (status === 'D' && (oldMode === '000000' || newMode !== '000000'))
      || (status === 'M' && (oldMode === '000000' || newMode === '000000'))) throw denied()
    scope.assertAllowed(parts[i + 1])
  }
  return raw
}

export function assertIndexCase(raw: string, scope: TicketScope) {
  const approved = new Map<string, string>()
  for (const path of scope.paths) {
    const components = path.split('/')
    for (let i = 1; i <= components.length; i++) {
      const prefix = components.slice(0, i).join('/')
      approved.set(prefix.toLowerCase(), prefix)
    }
  }
  for (const path of records(raw)) {
    const components = path.split('/')
    for (let i = 1; i <= components.length; i++) {
      const prefix = components.slice(0, i).join('/')
      const exact = approved.get(prefix.toLowerCase())
      if (exact && exact !== prefix) throw denied()
    }
  }
}
