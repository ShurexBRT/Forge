export type ProcessPurpose = 'worker' | 'github' | 'npm'

export function workerEnvironment(env: NodeJS.ProcessEnv, purpose: ProcessPurpose = 'worker'): NodeJS.ProcessEnv {
  const allowed = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'CODEX_HOME', 'LANG', 'LC_ALL'])
  if (purpose === 'github') allowed.add('GH_CONFIG_DIR')
  if (purpose === 'npm') allowed.add('NPM_CONFIG_CACHE')
  const result = Object.fromEntries(Object.entries(env).filter(([key]) => allowed.has(key.toUpperCase())))
  // Never interpret replacement objects, even if the operator or child
  // repository enables them. This is a fixed runner value, not inherited.
  result.GIT_NO_REPLACE_OBJECTS = '1'
  if (purpose === 'github') {
    result.GH_PROMPT_DISABLED = '1'
    result.GIT_TERMINAL_PROMPT = '0'
  }
  return result
}
