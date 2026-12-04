import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

vi.mock('node:child_process', () => ({
  execFile: () => {
    throw new Error('Unexpected real reg.exe invocation during unit test')
  },
}))

import {
  contextMenuRegistered,
  defaultShellExecutable,
  dropTargetClsid,
  dropTargetClsidKey,
  dropTargetLocalServerKey,
  expectedRegistryEntries,
  setContextMenu,
} from '../src/main/context-menu'

const exePath = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\HEIC2JPG\\HEIC2JPG.exe'
const shellExePath = defaultShellExecutable(exePath)
const expectedKeys = [
  'HKCU\\Software\\Classes\\SystemFileAssociations\\.heic\\shell\\HEIC2JPG',
  'HKCU\\Software\\Classes\\SystemFileAssociations\\.heic\\shell\\HEIC2JPG.Folder',
  'HKCU\\Software\\Classes\\SystemFileAssociations\\.heif\\shell\\HEIC2JPG',
  'HKCU\\Software\\Classes\\SystemFileAssociations\\.heif\\shell\\HEIC2JPG.Folder',
  'HKCU\\Software\\Classes\\Directory\\shell\\HEIC2JPG',
  'HKCU\\Software\\Classes\\Directory\\Background\\shell\\HEIC2JPG',
  'HKCU\\Software\\Classes\\Folder\\shell\\HEIC2JPG',
]
const fileVerbKeys = new Set([
  'HKCU\\Software\\Classes\\SystemFileAssociations\\.heic\\shell\\HEIC2JPG',
  'HKCU\\Software\\Classes\\SystemFileAssociations\\.heif\\shell\\HEIC2JPG',
])

type FakeRegistry = Map<string, Map<string, { type: string; value: string }>>

function buildCompleteRegistry(executable = exePath, shellExecutable = defaultShellExecutable(executable)): FakeRegistry {
  const reg: FakeRegistry = new Map()
  const entries = [
    { key: expectedKeys[0], command: `"${executable}" --convert "%1"`, multiSelect: true },
    { key: expectedKeys[1], command: `"${executable}" --convert-folder-of "%1"`, multiSelect: false },
    { key: expectedKeys[2], command: `"${executable}" --convert "%1"`, multiSelect: true },
    { key: expectedKeys[3], command: `"${executable}" --convert-folder-of "%1"`, multiSelect: false },
    { key: expectedKeys[4], command: `"${executable}" --convert-folder "%V"`, multiSelect: false },
    { key: expectedKeys[5], command: `"${executable}" --convert-folder "%V"`, multiSelect: false },
    { key: expectedKeys[6], command: `"${executable}" --convert-folder "%1"`, multiSelect: false },
  ]
  for (const entry of entries) {
    const values = new Map<string, { type: string; value: string }>()
    if (entry.multiSelect) values.set('MultiSelectModel', { type: 'REG_SZ', value: 'Player' })
    reg.set(entry.key, values)
    reg.set(`${entry.key}\\command`, new Map([['', { type: 'REG_SZ', value: entry.command }]]))
    if (entry.multiSelect) {
      reg.set(`${entry.key}\\DropTarget`, new Map([['Clsid', { type: 'REG_SZ', value: dropTargetClsid }]]))
    }
  }
  reg.set(dropTargetClsidKey, new Map([['', { type: 'REG_SZ', value: 'HEIC2JPG DropTarget' }]]))
  reg.set(dropTargetLocalServerKey, new Map([['', { type: 'REG_SZ', value: `"${shellExecutable}"` }]]))
  return reg
}

function createFakeRegRunner(store: FakeRegistry) {
  const calls: string[][] = []
  const runner = async (args: string[]): Promise<{ stdout: string; stderr: string }> => {
    calls.push(args)
    const [op, key, ...rest] = args
    if (op === 'query') {
      const keyMap = store.get(key)
      if (!keyMap) throw new Error(`ERROR: The system was unable to find the specified registry key or value. (${key})`)
      const veIndex = rest.indexOf('/ve')
      const vIndex = rest.indexOf('/v')
      const valueName = veIndex >= 0 ? '' : vIndex >= 0 ? rest[vIndex + 1] : undefined
      if (valueName !== undefined) {
        const entry = keyMap.get(valueName)
        if (!entry) throw new Error(`ERROR: The system was unable to find the specified registry key or value. (${key} ${valueName})`)
        const label = valueName === '' ? '(Default)' : valueName
        return { stdout: `\r\n${key}\r\n    ${label}    ${entry.type}    ${entry.value}\r\n\r\n`, stderr: '' }
      }
      return { stdout: `\r\n${key}\r\n`, stderr: '' }
    }
    if (op === 'add') {
      let keyMap = store.get(key)
      if (!keyMap) {
        keyMap = new Map()
        store.set(key, keyMap)
      }
      const ve = rest.includes('/ve')
      const vIdx = rest.indexOf('/v')
      const tIdx = rest.indexOf('/t')
      const dIdx = rest.indexOf('/d')
      const name = ve ? '' : vIdx >= 0 ? rest[vIdx + 1] : ''
      const type = tIdx >= 0 ? rest[tIdx + 1] : 'REG_SZ'
      const value = dIdx >= 0 ? rest[dIdx + 1] : ''
      keyMap.set(name, { type, value })
      return { stdout: 'The operation completed successfully.\r\n', stderr: '' }
    }
    if (op === 'delete') {
      const vIdx = rest.indexOf('/v')
      if (vIdx >= 0) {
        const name = rest[vIdx + 1]
        const keyMap = store.get(key)
        if (!keyMap || !keyMap.has(name)) throw new Error('Value not found')
        keyMap.delete(name)
        return { stdout: 'The operation completed successfully.\r\n', stderr: '' }
      }
      let deleted = false
      for (const existingKey of [...store.keys()]) {
        if (existingKey === key || existingKey.startsWith(`${key}\\`)) {
          store.delete(existingKey)
          deleted = true
        }
      }
      if (!deleted) throw new Error('Key not found')
      return { stdout: 'The operation completed successfully.\r\n', stderr: '' }
    }
    throw new Error(`Unsupported reg op: ${op}`)
  }
  return { runner, calls }
}

describe('expectedRegistryEntries', () => {
  it('returns all 7 verb entries with MultiSelectModel="Player" only on the two file verbs', () => {
    const entries = expectedRegistryEntries(exePath)
    expect(entries).toHaveLength(7)
    expect(entries.map(entry => entry.key)).toEqual(expectedKeys)

    for (const entry of entries) {
      if (fileVerbKeys.has(entry.key)) {
        expect(entry.multiSelect).toBe(true)
        expect(entry.multiSelectModel).toBe('Player')
        expect(entry.dropTargetKey).toBe(`${entry.key}\\DropTarget`)
        expect(entry.dropTargetClsid).toBe(dropTargetClsid)
      } else {
        expect(entry.multiSelect).toBe(false)
        expect(entry.multiSelectModel).toBeUndefined()
        expect(entry.dropTargetKey).toBeUndefined()
        expect(entry.dropTargetClsid).toBeUndefined()
      }
      expect(entry.key).not.toContain('86ca1aa0-34aa-4e8b-a509-50c905bae2a2')
      expect(entry.key).not.toContain('MultipleInvokePromptMinimum')
    }
  })
})

describe('contextMenuRegistered', () => {
  it('returns true when all 7 command entries and MultiSelectModel rules match (case-insensitively)', async () => {
    const store = buildCompleteRegistry(exePath)
    const { runner } = createFakeRegRunner(store)
    const registered = await contextMenuRegistered(exePath.toLowerCase(), runner)
    expect(registered).toBe(true)
  })

  it('returns true when executable is omitted and all 7 entries are valid', async () => {
    const store = buildCompleteRegistry(exePath)
    const { runner } = createFakeRegRunner(store)
    const registered = await contextMenuRegistered(undefined, runner)
    expect(registered).toBe(true)
  })

  it.each(expectedKeys)('returns false when %s command entry is missing', async missingKey => {
    const store = buildCompleteRegistry(exePath)
    store.delete(`${missingKey}\\command`)
    const { runner } = createFakeRegRunner(store)
    const registered = await contextMenuRegistered(exePath, runner)
    expect(registered).toBe(false)
  })

  it('returns false when a verb points to a stale executable path', async () => {
    const store = buildCompleteRegistry(exePath)
    store.set(`${expectedKeys[4]}\\command`, new Map([['', { type: 'REG_SZ', value: '"C:\\Old\\HEIC2JPG.exe" --convert-folder "%V"' }]]))
    const { runner } = createFakeRegRunner(store)
    const registered = await contextMenuRegistered(exePath, runner)
    expect(registered).toBe(false)
  })

  it('returns false when a verb command only shares an executable path prefix', async () => {
    const store = buildCompleteRegistry(exePath)
    store.set(`${expectedKeys[0]}\\command`, new Map([['', { type: 'REG_SZ', value: `"${exePath}.bak" --convert "%1"` }]]))
    const { runner } = createFakeRegRunner(store)
    const registered = await contextMenuRegistered(exePath, runner)
    expect(registered).toBe(false)
  })

  it('returns false when a file verb is missing MultiSelectModel="Player"', async () => {
    const store = buildCompleteRegistry(exePath)
    store.get(expectedKeys[2])?.delete('MultiSelectModel')
    const { runner } = createFakeRegRunner(store)
    const registered = await contextMenuRegistered(exePath, runner)
    expect(registered).toBe(false)
  })

  it('returns false when a folder/background verb has a stray MultiSelectModel', async () => {
    const store = buildCompleteRegistry(exePath)
    store.get(expectedKeys[5])?.set('MultiSelectModel', { type: 'REG_SZ', value: 'Player' })
    const { runner } = createFakeRegRunner(store)
    const registered = await contextMenuRegistered(exePath, runner)
    expect(registered).toBe(false)
  })

  it('returns false when a file verb DropTarget Clsid or LocalServer32 is missing or stale', async () => {
    const missingDropTarget = buildCompleteRegistry(exePath)
    missingDropTarget.delete(`${expectedKeys[0]}\\DropTarget`)
    expect(await contextMenuRegistered(exePath, createFakeRegRunner(missingDropTarget).runner)).toBe(false)

    const wrongClsid = buildCompleteRegistry(exePath)
    wrongClsid.set(`${expectedKeys[2]}\\DropTarget`, new Map([['Clsid', { type: 'REG_SZ', value: '{00000000-0000-0000-0000-000000000000}' }]]))
    expect(await contextMenuRegistered(exePath, createFakeRegRunner(wrongClsid).runner)).toBe(false)

    const missingServer = buildCompleteRegistry(exePath)
    missingServer.delete(dropTargetLocalServerKey)
    expect(await contextMenuRegistered(exePath, createFakeRegRunner(missingServer).runner)).toBe(false)

    const staleServer = buildCompleteRegistry(exePath, 'C:\\Old\\resources\\HEIC2JPG-Shell.exe')
    expect(await contextMenuRegistered(exePath, createFakeRegRunner(staleServer).runner)).toBe(false)

    const prefixServer = buildCompleteRegistry(exePath, `${shellExePath}.bak`)
    expect(await contextMenuRegistered(exePath, createFakeRegRunner(prefixServer).runner)).toBe(false)
  })
})

describe('setContextMenu', () => {
  it('registers all 7 verbs plus DropTarget and LocalServer32, clears ContextMenuDisabled, and never touches Windows 11 classic-menu overrides', async () => {
    const store: FakeRegistry = new Map([
      ['HKCU\\Software\\HEIC2JPG', new Map([['ContextMenuDisabled', { type: 'REG_DWORD', value: '1' }]])],
      ['HKCU\\Software\\Classes\\CLSID\\{86ca1aa0-34aa-4e8b-a509-50c905bae2a2}\\InprocServer32', new Map([['', { type: 'REG_SZ', value: '' }]])],
    ])
    const { runner, calls } = createFakeRegRunner(store)
    const enabled = await setContextMenu(true, exePath, runner)
    expect(enabled).toBe(true)
    expect(store.get('HKCU\\Software\\HEIC2JPG')?.has('ContextMenuDisabled')).toBe(false)
    expect(store.get(dropTargetLocalServerKey)?.get('')?.value).toBe(`"${shellExePath}"`)
    expect(await contextMenuRegistered(exePath, runner)).toBe(true)
    const flatArgs = calls.flat().join(' ')
    expect(flatArgs).not.toContain('86ca1aa0-34aa-4e8b-a509-50c905bae2a2')
    expect(flatArgs).not.toContain('MultipleInvokePromptMinimum')
  })

  it('removes all 7 verbs and DropTarget CLSID, records ContextMenuDisabled=1, and preserves any pre-existing win11 classic key', async () => {
    const store = buildCompleteRegistry(exePath)
    const classicKey = 'HKCU\\Software\\Classes\\CLSID\\{86ca1aa0-34aa-4e8b-a509-50c905bae2a2}\\InprocServer32'
    store.set(classicKey, new Map([['', { type: 'REG_SZ', value: '' }]]))
    const { runner, calls } = createFakeRegRunner(store)
    const enabled = await setContextMenu(false, exePath, runner)
    expect(enabled).toBe(false)
    for (const key of expectedKeys) expect(store.has(key)).toBe(false)
    expect(store.has(dropTargetClsidKey)).toBe(false)
    expect(store.get('HKCU\\Software\\HEIC2JPG')?.get('ContextMenuDisabled')).toEqual({ type: 'REG_DWORD', value: '1' })
    expect(store.has(classicKey)).toBe(true)
    expect(calls.flat().join(' ')).not.toContain('86ca1aa0-34aa-4e8b-a509-50c905bae2a2')
  })
})

describe('installer/hooks.nsh', () => {
  const hooks = readFileSync(resolve('installer/hooks.nsh'), 'utf8')

  it('does not touch Windows 11 classic-menu override or MultipleInvokePromptMinimum', () => {
    expect(hooks).not.toContain('86ca1aa0-34aa-4e8b-a509-50c905bae2a2')
    expect(hooks).not.toContain('MultipleInvokePromptMinimum')
  })

  it('registers by default on fresh install, wires DropTarget + LocalServer32, and preserves opt-out', () => {
    expect(hooks).toContain('ContextMenuDisabled')
    expect(hooks).toContain('$INSTDIR\\HEIC2JPG.exe')
    expect(hooks).toContain('$INSTDIR\\resources\\HEIC2JPG-Shell.exe')
    expect(hooks).toContain(dropTargetClsid)
    expect(hooks).not.toContain('ReadRegDWORD $0 HKCU "Software\\HEIC2JPG" "RestoreContextMenu"')
    expect(hooks).toContain('DeleteRegKey HKCU "Software\\HEIC2JPG"')
    expect(hooks).toContain('DeleteRegKey HKCU "Software\\Classes\\CLSID\\${HEIC2JPG_DROP_TARGET_CLSID}"')
  })
})
