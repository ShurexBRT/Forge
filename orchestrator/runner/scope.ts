import { lstat, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

export type ApprovedScope = Readonly<{
  project: string; repository: string; role: 'Builder'; ticketKey: string
  ticketId: string; projectId: string; allowedFiles: readonly string[]
}>
type Identity = Pick<ApprovedScope, 'project' | 'repository'>
type ScopeBundle = { project: { key: string; id: string }; ticket: { id: string; project_id: string; ticket_number: number }; agent: { role: string } }

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const deny = () => { throw new Error('Approved file scope missing, invalid or violated; stop and reconcile before publication.') }
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
function safePath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length > 240 || !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(path)) return false
  return path.split('/').every(p => p !== '.' && p !== '..' && !p.endsWith('.') && !/^\.git$/i.test(p)
    && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p)
    && !/^(?:\.env(?:\.|$)|auth\.json$|credentials|\.forge-runner$|\.forge-worker-)/i.test(p)
    && !/\.(?:pem|key)$/i.test(p))
}

export function parseScope(v: unknown, expected: Identity, ticketKey: string): ApprovedScope {
  if (!plain(v) || Object.keys(v).sort().join(',') !== 'allowedFiles,project,projectId,repository,role,ticketId,ticketKey'
    || v.project !== expected.project || v.repository !== expected.repository || v.role !== 'Builder'
    || v.ticketKey !== ticketKey || !ticketKey.startsWith(expected.project + '-')
    || typeof v.ticketId !== 'string' || !uuid.test(v.ticketId) || typeof v.projectId !== 'string' || !uuid.test(v.projectId)
    || !Array.isArray(v.allowedFiles) || !v.allowedFiles.length || v.allowedFiles.length > 200) return deny() as never
  const files: string[] = []
  const folded = new Set<string>()
  const components = new Map<string, string>()
  for (const path of v.allowedFiles) {
    if (!safePath(path) || folded.has(path.toLowerCase())) return deny() as never
    const segments = path.split('/')
    for (let n=1;n<=segments.length;n++) {
      const prefix=segments.slice(0,n).join('/')
      const canonical=prefix.toLowerCase()
      if (components.has(canonical) && components.get(canonical) !== prefix) return deny() as never
      components.set(canonical,prefix)
    }
    folded.add(path.toLowerCase()); files.push(path)
  }
  if (files.some(path => files.some(other => other !== path && other.startsWith(path + '/')))) return deny() as never
  return Object.freeze({project:expected.project,repository:expected.repository,role:'Builder',ticketKey,ticketId:v.ticketId,projectId:v.projectId,allowedFiles:Object.freeze(files)})
}

export async function loadApprovedScope(path: string | undefined, repoPath: string, expected: Identity, key: string): Promise<ApprovedScope> {
  try {
    if (!path || !isAbsolute(path)) return deny() as never
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024) return deny() as never
    const file = await realpath(path)
    const root = await realpath(repoPath)
    const rel = relative(root, file)
    if (!rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))) return deny() as never
    const data = await readFile(file)
    if (data.length > 64 * 1024) return deny() as never
    return parseScope(JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(data)), expected, key)
  } catch { return deny() as never }
}

export function assertScopeBundle(s: ApprovedScope, b: ScopeBundle) {
  if (b.project.key !== s.project || b.project.id !== s.projectId || b.ticket.project_id !== s.projectId
    || b.ticket.id !== s.ticketId || s.ticketKey !== b.project.key + '-' + b.ticket.ticket_number || b.agent.role !== s.role) deny()
}

export function assertWorktreeStatus(s: ApprovedScope, raw: string) {
  if (!raw) return deny()
  if (!raw.endsWith('\0')) return deny()
  let changed=0
  for (const entry of raw.slice(0,-1).split('\0')) {
    const code=entry.slice(0,2), path=entry.slice(3)
    // Only runner-owned untracked output files are exempt. Staged/tracked versions are rejected.
    if (code === '??' && (path === '.forge-worker-schema.json' || path === '.forge-worker-result.json')) continue
    if (entry[2] !== ' ' || !/^(?:\?\?|[ AMD]{2})$/.test(code) || code === '  '
      || !safePath(path) || !s.allowedFiles.includes(path)) return deny()
    changed++
  }
  if (!changed) deny()
}

export function assertDiffScope(s: ApprovedScope, raw: string) {
  // Git raw -z --no-renames --no-abbrev: a NUL-terminated metadata/path pair per change.
  // Disabling rename detection means both source deletion and destination addition are inspected.
  if (!raw || !raw.endsWith('\0')) return deny()
  const parts = raw.slice(0, -1).split('\0')
  if (parts.length % 2 !== 0) return deny()
  const seen = new Set<string>()
  for (let n = 0; n < parts.length; n += 2) {
    const match = /^:(000000|100644|100755) (000000|100644|100755) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) ([AMD])$/.exec(parts[n])
    const path = parts[n + 1]
    if (!match || !safePath(path) || !s.allowedFiles.includes(path) || seen.has(path.toLowerCase())) return deny()
    const [,oldMode,newMode,oldHash,newHash,kind] = match
    if (oldHash.length !== newHash.length || (kind === 'A' && (oldMode !== '000000' || newMode === '000000'))
      || (kind === 'D' && (newMode !== '000000' || oldMode === '000000'))
      || (kind === 'M' && (oldMode === '000000' || newMode === '000000'))) return deny()
    seen.add(path.toLowerCase())
  }
}

export async function assertSafeWorktreePaths(s: ApprovedScope, worktree: string) {
  const root = await realpath(worktree)
  for (const path of s.allowedFiles) {
    let current = root
    const parts = path.split('/')
    for (let n=0;n<parts.length;n++) {
      current = join(current,parts[n])
      try {
        const info = await lstat(current)
        if (info.isSymbolicLink() || (n === parts.length-1 ? !info.isFile() : !info.isDirectory())) return deny()
        const canonical = await realpath(current)
        const rel = relative(root,canonical)
        if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..'+sep)) return deny()
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') break
        return deny()
      }
    }
  }
}
