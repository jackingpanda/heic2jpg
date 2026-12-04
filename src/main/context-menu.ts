import { execFile } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const root = 'HKCU\\Software\\Classes\\'
const appRegistryKey = 'HKCU\\Software\\HEIC2JPG'
const disabledValueName = 'ContextMenuDisabled'
const fileAssociations = ['SystemFileAssociations\\.heic', 'SystemFileAssociations\\.heif']
export const dropTargetClsid = '{8D7E4A62-5F3C-4B9E-9A1D-3C8F7E2B6104}'
export const dropTargetClsidKey = `${root}CLSID\\${dropTargetClsid}`
export const dropTargetLocalServerKey = `${dropTargetClsidKey}\\LocalServer32`
const maxConvertListBytes = 20 * 1024 * 1024
const tempBatchFilenamePattern = /^heic2jpg-batch-[a-f0-9-]+\.txt$/i

export type RegRunner = (args: string[]) => Promise<{ stdout: string; stderr: string }>

export interface RegistryEntrySpec {
  key: string
  commandKey: string
  title: string
  icon: string
  command: string
  multiSelect: boolean
  multiSelectModel?: 'Player'
  dropTargetKey?: string
  dropTargetClsid?: string
}

export function defaultShellExecutable(executable: string): string {
  return executable ? join(dirname(executable), 'resources', 'HEIC2JPG-Shell.exe') : ''
}

interface VerbConfig {
  key: string
  title: string
  command: (exe: string) => string
  multiSelect: boolean
}

const verbConfigs: VerbConfig[] = [
  ...fileAssociations.flatMap(ext => [
    { key: `${root}${ext}\\shell\\HEIC2JPG`, title: 'Convert to JPG', command: (exe: string) => `"${exe}" --convert "%1"`, multiSelect: true },
    { key: `${root}${ext}\\shell\\HEIC2JPG.Folder`, title: 'Convert all HEIC in this folder', command: (exe: string) => `"${exe}" --convert-folder-of "%1"`, multiSelect: false }
  ]),
  { key: `${root}Directory\\shell\\HEIC2JPG`, title: 'Convert all HEIC in this folder', command: (exe: string) => `"${exe}" --convert-folder "%V"`, multiSelect: false },
  { key: `${root}Directory\\Background\\shell\\HEIC2JPG`, title: 'Convert all HEIC in this folder', command: (exe: string) => `"${exe}" --convert-folder "%V"`, multiSelect: false },
  { key: `${root}Folder\\shell\\HEIC2JPG`, title: 'Convert all HEIC in this folder', command: (exe: string) => `"${exe}" --convert-folder "%1"`, multiSelect: false }
]

const defaultReg: RegRunner = args => exec('reg.exe', args, { windowsHide: true, timeout: 10000 })

/** Returns the 7 HKCU Explorer context-menu verb entries for the given executable. */
export function expectedRegistryEntries(executable: string): RegistryEntrySpec[] {
  return verbConfigs.map(({ key, title, command, multiSelect }) => ({
    key,
    commandKey: `${key}\\command`,
    title,
    icon: `"${executable}",0`,
    command: command(executable),
    multiSelect,
    ...(multiSelect
      ? {
          multiSelectModel: 'Player' as const,
          dropTargetKey: `${key}\\DropTarget`,
          dropTargetClsid,
        }
      : {}),
  }))
}

function parseRegValue(stdout: string, valueName?: string): string | undefined {
  const pattern = valueName
    ? new RegExp(`^\\s*${valueName}\\s+REG_\\w+\\s+(.+)$`, 'im')
    : /^\s+.+?\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/m
  const match = stdout.match(pattern)
  if (!match) return undefined
  const value = match[1].trim()
  return value && value !== '(value not set)' ? value : undefined
}

function extractCommandExecutable(commandValue: string): string {
  const trimmed = commandValue.trim()
  if (trimmed.startsWith('"')) {
    const closing = trimmed.indexOf('"', 1)
    return closing > 1 ? trimmed.slice(1, closing) : ''
  }
  return trimmed.split(/\s+/)[0] ?? ''
}

export async function contextMenuRegistered(
  executable?: string,
  runner: RegRunner = defaultReg,
  shellExecutable?: string
): Promise<boolean> {
  if (runner === defaultReg && process.platform !== 'win32') return false
  const expectedShellExecutable = shellExecutable ?? (executable !== undefined ? defaultShellExecutable(executable) : undefined)
  for (const entry of expectedRegistryEntries(executable ?? '')) {
    let commandValue: string | undefined
    try {
      const { stdout } = await runner(['query', entry.commandKey, '/ve'])
      commandValue = parseRegValue(stdout)
    } catch {
      return false
    }
    if (!commandValue) return false
    if (executable !== undefined && extractCommandExecutable(commandValue).toLowerCase() !== executable.toLowerCase()) {
      return false
    }
    if (entry.multiSelectModel) {
      try {
        const { stdout } = await runner(['query', entry.key, '/v', 'MultiSelectModel'])
        if (parseRegValue(stdout, 'MultiSelectModel') !== entry.multiSelectModel) return false
      } catch {
        return false
      }
    } else {
      let hasMultiSelect = false
      try {
        const { stdout } = await runner(['query', entry.key, '/v', 'MultiSelectModel'])
        hasMultiSelect = parseRegValue(stdout, 'MultiSelectModel') !== undefined
      } catch {
        hasMultiSelect = false
      }
      if (hasMultiSelect) return false
    }
    if (entry.dropTargetKey && entry.dropTargetClsid) {
      try {
        const { stdout } = await runner(['query', entry.dropTargetKey, '/v', 'Clsid'])
        if (parseRegValue(stdout, 'Clsid')?.toLowerCase() !== entry.dropTargetClsid.toLowerCase()) return false
      } catch {
        return false
      }
    }
  }
  try {
    const { stdout } = await runner(['query', dropTargetLocalServerKey, '/ve'])
    const localServerValue = parseRegValue(stdout)
    if (!localServerValue) return false
    if (
      expectedShellExecutable !== undefined &&
      extractCommandExecutable(localServerValue).toLowerCase() !== expectedShellExecutable.toLowerCase()
    ) {
      return false
    }
  } catch {
    return false
  }
  return true
}

export async function setContextMenu(
  enabled: boolean,
  executable: string,
  runner: RegRunner = defaultReg,
  shellExecutable?: string
): Promise<boolean> {
  if (runner === defaultReg && process.platform !== 'win32') throw new Error('Explorer integration is available on Windows.')
  if (!enabled) {
    for (const key of [...verbConfigs.map(v => v.key), dropTargetClsidKey]) {
      try { await runner(['delete', key, '/f']) }
      catch { try { await runner(['query', key]); throw new Error('Could not remove the Explorer menu.') } catch (error) { if ((error as Error).message === 'Could not remove the Explorer menu.') throw error } }
    }
    await runner(['add', appRegistryKey, '/v', disabledValueName, '/t', 'REG_DWORD', '/d', '1', '/f'])
    return false
  }
  try { await runner(['delete', appRegistryKey, '/v', disabledValueName, '/f']) } catch { /* ignore if already absent */ }
  const targetShellExecutable = shellExecutable ?? defaultShellExecutable(executable)
  for (const entry of expectedRegistryEntries(executable)) {
    await runner(['add', entry.key, '/ve', '/t', 'REG_SZ', '/d', entry.title, '/f'])
    await runner(['add', entry.key, '/v', 'Icon', '/t', 'REG_SZ', '/d', entry.icon, '/f'])
    if (entry.multiSelectModel) {
      await runner(['add', entry.key, '/v', 'MultiSelectModel', '/t', 'REG_SZ', '/d', entry.multiSelectModel, '/f'])
    } else {
      try { await runner(['delete', entry.key, '/v', 'MultiSelectModel', '/f']) } catch { /* ignore if absent */ }
    }
    await runner(['add', entry.commandKey, '/ve', '/t', 'REG_SZ', '/d', entry.command, '/f'])
    if (entry.dropTargetKey && entry.dropTargetClsid) {
      await runner(['add', entry.dropTargetKey, '/v', 'Clsid', '/t', 'REG_SZ', '/d', entry.dropTargetClsid, '/f'])
    }
  }
  await runner(['add', dropTargetClsidKey, '/ve', '/t', 'REG_SZ', '/d', 'HEIC2JPG DropTarget', '/f'])
  await runner(['add', dropTargetLocalServerKey, '/ve', '/t', 'REG_SZ', '/d', `"${targetShellExecutable}"`, '/f'])
  return true
}

function normalizeComparablePath(target: string): string {
  const normalized = isAbsolute(target) ? resolve(target) : target
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function canonicalExistingDir(dirPath: string): string {
  const resolved = resolve(dirPath)
  try {
    return normalizeComparablePath(realpathSync.native(resolved))
  } catch {
    return normalizeComparablePath(resolved)
  }
}

export interface CliPathOptions {
  cwd?: string
  ignorePath?: string
  tempDir?: string
}

function parseCliTokens(
  args: string[],
  cwdOrOptions?: string | CliPathOptions
): { flag?: string; resolved: string[]; cwd?: string; tempDir?: string } {
  const options = typeof cwdOrOptions === 'string' ? { cwd: cwdOrOptions } : cwdOrOptions
  const rest = args.slice(1)
  const index = rest.findIndex(
    a => a === '--convert' || a === '--convert-folder' || a === '--convert-folder-of' || a === '--convert-list'
  )
  const flag = index >= 0 ? rest[index] : undefined
  const candidates = (index >= 0 ? rest.slice(index + 1) : rest).filter(p => p.length > 0 && !p.startsWith('--'))
  const ignoreComparable = options?.ignorePath ? normalizeComparablePath(options.ignorePath) : undefined
  const resolved = candidates
    .map(p => (options?.cwd && !isAbsolute(p) ? resolve(options.cwd, p) : p))
    .filter(p => !ignoreComparable || normalizeComparablePath(p) !== ignoreComparable)
  return { flag, resolved, cwd: options?.cwd, tempDir: options?.tempDir }
}

/** Parses Explorer verb flags or bare drag-and-drop/Open-with paths from argv. */
export function parsePaths(args: string[], cwdOrOptions?: string | CliPathOptions): string[] {
  const { flag, resolved } = parseCliTokens(args, cwdOrOptions)
  if (flag === '--convert-folder-of') {
    return resolved.map(p => dirname(p))
  }
  return resolved
}

/**
 * Resolves CLI paths synchronously, expanding `--convert-list <file>` batch lists
 * and cleaning up generated temporary batch files created by HEIC2JPG-Shell.exe.
 */
export function resolveCliPaths(args: string[], cwdOrOptions?: string | CliPathOptions): string[] {
  const { flag, resolved, cwd, tempDir } = parseCliTokens(args, cwdOrOptions)
  if (flag === '--convert-folder-of') {
    return resolved.map(p => dirname(p))
  }
  if (flag !== '--convert-list') {
    return resolved
  }

  const expectedTempDir = canonicalExistingDir(tempDir ?? tmpdir())
  const collected: string[] = []
  for (const listFile of resolved) {
    if (!listFile || listFile.includes('\0')) continue
    try {
      const stats = lstatSync(listFile)
      if (!stats.isFile() || stats.size > maxConvertListBytes) continue
      const content = readFileSync(listFile, 'utf8').replace(/^\uFEFF/, '')
      for (const rawLine of content.split(/\r?\n/)) {
        const entry = rawLine.trim()
        if (!entry || entry.includes('\0')) continue
        collected.push(cwd && !isAbsolute(entry) ? resolve(cwd, entry) : entry)
      }
      if (
        tempBatchFilenamePattern.test(basename(listFile)) &&
        canonicalExistingDir(dirname(listFile)) === expectedTempDir
      ) {
        try {
          unlinkSync(listFile)
        } catch {
          // Best-effort cleanup of temp batch list files.
        }
      }
    } catch {
      // Ignore unreadable/missing list files so malformed launches never crash startup.
    }
  }
  return collected
}
