import { spawn } from 'node:child_process'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { workerEnvironment, type ProcessPurpose } from './environment.ts'
export { workerEnvironment } from './environment.ts'
import { PreflightError } from './preflight.ts'

const execute = promisify(execFile)
export async function runProcess(command: string, args: string[], cwd: string, signal: AbortSignal, input?: string, timeoutMs = 30 * 60_000, outputMode: 'stdout' | 'combined' | 'raw' = 'stdout', purpose: ProcessPurpose = 'worker'): Promise<string> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: workerEnvironment(process.env, purpose), windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'], shell: false })
    let output = '', stderr = '', stopped = false, stopFailure = false
    const raw: Buffer[] = []
    let rawBytes = 0, overflow = false
    let killing: Promise<void> = Promise.resolve()
    const stop = () => {
      if (stopped) return
      stopped = true
      killing = (async () => {
        if (!child.pid) return
        try {
          if (process.platform === 'win32') await execute('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, env: workerEnvironment(process.env) })
          else process.kill(-child.pid, 'SIGKILL')
        } catch {
          // Do not release ownership if termination cannot be confirmed.
          if (child.exitCode === null && child.signalCode === null) stopFailure = true
        }
      })()
    }
    const timeout = setTimeout(stop, timeoutMs)
    signal.addEventListener('abort', stop, { once: true })
    const clean = () => { clearTimeout(timeout); signal.removeEventListener('abort', stop) }
    // Keep bounded output for command results, never stream raw worker logs/secrets.
    child.stdout.on('data', (chunk: Buffer) => {
      if (outputMode === 'raw') {
        rawBytes += chunk.length
        if (rawBytes > 1024 * 1024) overflow = true
        else raw.push(chunk)
      } else output = (output + chunk.toString()).slice(-1024 * 1024)
    })
    child.stderr.on('data', chunk => {
      if (outputMode === 'combined') stderr = (stderr + chunk.toString()).slice(-1024 * 1024)
    })
    child.stdin.on('error', () => undefined)
    child.on('error', () => { clean(); reject(new PreflightError('Local process could not start. Check the configured executable.')) })
    child.on('close', async code => {
      clean(); await killing
      if (stopFailure || stopped || signal.aborted) reject(new PreflightError('Local process stopped or timed out; reconcile the execution before retrying.'))
      else if (code !== 0) reject(new PreflightError(`Local process failed (exit ${code ?? 'unknown'}). Review the worktree and verification results.`))
      else if (outputMode === 'raw') {
        if (overflow) reject(new PreflightError('Git scope inspection output exceeded its safety limit.'))
        else resolve(Buffer.concat(raw).toString('utf8'))
      } else resolve((outputMode === 'combined' ? `${output}\n${stderr}` : output).trim())
    })
    child.stdin.end(input)
    if (signal.aborted) stop()
  })
}
