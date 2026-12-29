import { spawn } from 'node:child_process'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { workerEnvironment, type ProcessPurpose } from './environment.ts'
export { workerEnvironment } from './environment.ts'
import { PreflightError } from './preflight.ts'

const execute = promisify(execFile)
export async function runProcess(command: string, args: string[], cwd: string, signal: AbortSignal, input?: string, timeoutMs = 30 * 60_000, outputMode: 'stdout' | 'combined' | 'exact' = 'stdout', purpose: ProcessPurpose = 'worker'): Promise<string> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: workerEnvironment(process.env, purpose), windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'], shell: false })
    let output = '', stderr = '', stopped = false, stopFailure = false
    const exact: Buffer[] = []
    let exactBytes = 0, overflow = false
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
      if (outputMode !== 'exact') { output = (output + chunk.toString()).slice(-1024 * 1024); return }
      exactBytes += chunk.length
      if (exactBytes > 1024 * 1024) { overflow = true; stop(); return }
      exact.push(chunk)
    })
    child.stderr.on('data', chunk => {
      if (outputMode === 'combined') stderr = (stderr + chunk.toString()).slice(-1024 * 1024)
    })
    child.stdin.on('error', () => undefined)
    child.on('error', () => { clean(); reject(new PreflightError('Local process could not start. Check the configured executable.')) })
    child.on('close', async code => {
      clean(); await killing
      if (overflow) reject(new PreflightError('Exact process output exceeded the safety limit. Publication blocked.'))
      else if (stopFailure || stopped || signal.aborted) reject(new PreflightError('Local process stopped or timed out; reconcile the execution before retrying.'))
      else if (code !== 0) reject(new PreflightError(`Local process failed (exit ${code ?? 'unknown'}). Review the worktree and verification results.`))
      else if (outputMode === 'exact') {
        try { resolve(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(exact))) }
        catch { reject(new PreflightError('Exact process output was invalid UTF-8. Publication blocked.')) }
      }
      else resolve((outputMode === 'combined' ? `${output}\n${stderr}` : output).trim())
    })
    child.stdin.end(input)
    if (signal.aborted) stop()
  })
}
