import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname, isAbsolute, resolve } from 'node:path'

const exec = promisify(execFile)
const root = 'HKCU\\Software\\Classes\\'
const fileAssociations = ['SystemFileAssociations\\.heic', 'SystemFileAssociations\\.heif']
const win11ClassicKey = `${root}CLSID\\{86ca1aa0-34aa-4e8b-a509-50c905bae2a2}`
const win11InprocKey = `${win11ClassicKey}\\InprocServer32`
const explorerKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer'

interface VerbConfig {
  key: string
  title: string
  command: (exe: string) => string
  multiSelect?: boolean
}

const verbConfigs: VerbConfig[] = [
  ...fileAssociations.flatMap(ext => [
    { key: `${root}${ext}\\shell\\HEIC2JPG`, title: 'Convert to JPG', command: (exe: string) => `"${exe}" --convert "%1"`, multiSelect: true },
    { key: `${root}${ext}\\shell\\HEIC2JPG.Folder`, title: 'Convert all HEIC in this folder', command: (exe: string) => `"${exe}" --convert-folder-of "%1"` }
  ]),
  { key: `${root}Directory\\shell\\HEIC2JPG`, title: 'Convert all HEIC in this folder', command: (exe: string) => `"${exe}" --convert-folder "%V"` },
  { key: `${root}Directory\\Background\\shell\\HEIC2JPG`, title: 'Convert all HEIC in this folder', command: (exe: string) => `"${exe}" --convert-folder "%V"` },
  { key: `${root}Folder\\shell\\HEIC2JPG`, title: 'Convert all HEIC in this folder', command: (exe: string) => `"${exe}" --convert-folder "%1"` }
]

const reg = (args: string[]) => exec('reg.exe', args, { windowsHide: true, timeout: 10000 })

export async function contextMenuRegistered(): Promise<boolean> {
  if (process.platform !== 'win32') return false
  try { await reg(['query', `${verbConfigs[0].key}\\command`]); return true } catch { return false }
}

export async function setContextMenu(enabled: boolean, executable: string): Promise<boolean> {
  if (process.platform !== 'win32') throw new Error('Explorer integration is available on Windows.')
  if (!enabled) {
    for (const { key } of verbConfigs) {
      try { await reg(['delete', key, '/f']) }
      catch { try { await reg(['query', key]); throw new Error('Could not remove the Explorer menu.') } catch (error) { if ((error as Error).message === 'Could not remove the Explorer menu.') throw error } }
    }
    try { await reg(['delete', win11ClassicKey, '/f']) } catch { /* ignore if already absent */ }
    return false
  }
  for (const { key, title, command, multiSelect } of verbConfigs) {
    await reg(['add', key, '/ve', '/t', 'REG_SZ', '/d', title, '/f'])
    await reg(['add', key, '/v', 'Icon', '/t', 'REG_SZ', '/d', `"${executable}",0`, '/f'])
    if (multiSelect) {
      await reg(['add', key, '/v', 'MultiSelectModel', '/t', 'REG_SZ', '/d', 'Player', '/f'])
    } else {
      try { await reg(['delete', key, '/v', 'MultiSelectModel', '/f']) } catch { /* ignore if absent */ }
    }
    await reg(['add', `${key}\\command`, '/ve', '/t', 'REG_SZ', '/d', command(executable), '/f'])
  }
  // Enable direct classic context menu on Windows 11 (bypasses "Show more options")
  try {
    await reg(['add', win11InprocKey, '/f', '/ve'])
    await reg(['add', explorerKey, '/v', 'MultipleInvokePromptMinimum', '/t', 'REG_DWORD', '/d', '500', '/f'])
  } catch {
    // Non-fatal if policy prevents modifying explorer settings
  }
  return true
}

function normalizeComparablePath(target: string): string {
  const normalized = isAbsolute(target) ? resolve(target) : target
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/** Parses Explorer verb flags or bare drag-and-drop/Open-with paths from argv. */
export function parsePaths(args: string[], cwdOrOptions?: string | { cwd?: string; ignorePath?: string }): string[] {
  const options = typeof cwdOrOptions === 'string' ? { cwd: cwdOrOptions } : cwdOrOptions
  const rest = args.slice(1)
  const index = rest.findIndex(a => a === '--convert' || a === '--convert-folder' || a === '--convert-folder-of')
  const flag = index >= 0 ? rest[index] : undefined
  const candidates = (index >= 0 ? rest.slice(index + 1) : rest).filter(p => p.length > 0 && !p.startsWith('--'))
  const ignoreComparable = options?.ignorePath ? normalizeComparablePath(options.ignorePath) : undefined
  const resolved = candidates
    .map(p => (options?.cwd && !isAbsolute(p) ? resolve(options.cwd, p) : p))
    .filter(p => !ignoreComparable || normalizeComparablePath(p) !== ignoreComparable)
  if (flag === '--convert-folder-of') {
    return resolved.map(p => dirname(p))
  }
  return resolved
}
