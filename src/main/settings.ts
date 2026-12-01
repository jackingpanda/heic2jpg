import { readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { validateSettings } from '../shared/validation'
import type { Settings } from '../shared/types'

const CONVERSION_SETTING_KEYS = [
  'quality',
  'outputMode',
  'outputPath',
  'conflict',
  'recursive',
  'preserveMetadata',
  'preserveTimestamps',
  'recycleOriginals',
  'prefix',
  'suffix',
  'concurrency',
] as const satisfies readonly (keyof Settings)[]

/** Validates a settings update and rejects conversion-affecting edits while scanning or converting. */
export function resolveSettingsUpdate(current: Settings, incoming: unknown, locked: boolean): Settings {
  const candidate = validateSettings(incoming)
  if (!locked) return candidate
  if (CONVERSION_SETTING_KEYS.some(key => candidate[key] !== current[key])) {
    throw new Error('Conversion settings are locked during conversion.')
  }
  return {
    ...current,
    theme: candidate.theme,
    silentMode: candidate.silentMode,
    autoCheckUpdates: candidate.autoCheckUpdates,
  }
}

export async function loadSettings(directory: string): Promise<Settings> {
  try { return validateSettings(JSON.parse(await readFile(join(directory, 'settings.json'), 'utf8'))) }
  catch { return validateSettings({}) }
}
export async function storeSettings(directory: string, settings: Settings): Promise<void> {
  await mkdir(directory, { recursive: true })
  const file = join(directory, 'settings.json')
  await writeFile(`${file}.tmp`, JSON.stringify(settings, null, 2), 'utf8')
  await rename(`${file}.tmp`, file)
}
