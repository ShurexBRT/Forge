import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { workerEnvironment } from '../orchestrator/runner/process'

it('loads the complete runner CLI with native Node type stripping and no transform flags', async () => {
  const cli = fileURLToPath(new URL('../orchestrator/runner/cli.ts', import.meta.url))
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [cli, 'help'], {
    // The runner's restricted worker environment excludes NODE_OPTIONS,
    // transpiler hooks and tokens. Help performs no remote or local mutations.
    env: workerEnvironment(process.env),
    timeout: 15_000,
    windowsHide: true,
  })
  expect(stdout).toContain('Forge runner')
  expect(stdout).toContain('authorize QA|Builder')
  expect(stderr).not.toContain('ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX')
}, 20_000)
