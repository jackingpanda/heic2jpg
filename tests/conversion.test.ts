import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, writeFile, copyFile, stat, readdir } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { resolve, join } from 'node:path'
import { createHash } from 'node:crypto'
import sharp from 'sharp'

const { renameMock, actualRenameRef } = vi.hoisted(() => ({
  renameMock: vi.fn(),
  actualRenameRef: {} as { rename?: (...args: any[]) => any },
}))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  actualRenameRef.rename = actual.rename
  renameMock.mockImplementation((...args: any[]) => (actual.rename as any)(...args))
  return { ...actual, rename: renameMock }
})

import { inspectPhoto, scanPhotos, isHeicHeader } from '../src/main/conversion/scanner'
import { convertPhoto, commitOutput, isDisplayP3Nclx, isHdrTransfer } from '../src/main/conversion/converter'
import { decodePrimaryHeif } from '../src/main/conversion/heif-decoder'
import {
  ExifToolSession,
  areTagValuesEquivalent,
  closeExifTool,
  exiftool,
  parseImageTraits,
  readImageTraits,
  transferMetadata,
} from '../src/main/conversion/metadata'
import { validateSettings } from '../src/shared/validation'
import { defaults, type Settings, type Photo } from '../src/shared/types'
import { parsePaths, resolveCliPaths } from '../src/main/context-menu'

const root = resolve('.test-output')
const fixture = resolve('tests/fixtures/example.heic')
let directory: string
let photo: Photo
let originalHash: string
let metadataPhoto: Photo
let metadataSettings: Settings
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

beforeAll(async () => {
  await mkdir(root, { recursive: true })
  directory = await mkdtemp(join(root, 'run-'))
  const input = join(directory, 'A photo with spaces & symbols.heic')
  await copyFile(fixture, input)
  photo = await inspectPhoto(input)
  originalHash = hash(await readFile(input))
  metadataPhoto = await inspectPhoto(input)
  metadataSettings = { ...defaults, outputMode: 'custom', outputPath: join(directory, 'output') }
}, 60000)

afterAll(async () => {
  await closeExifTool()
})

function createMockExifToolProcess(
  handler: (
    payload: string,
    proc: EventEmitter & {
      stdin: PassThrough
      stdout: PassThrough
      stderr: PassThrough
      kill: ReturnType<typeof vi.fn>
      exitCode: number | null
      killed: boolean
    }
  ) => void,
  options: { autoStderrReady?: boolean } = {}
) {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough
    stdout: PassThrough
    stderr: PassThrough
    kill: ReturnType<typeof vi.fn>
    exitCode: number | null
    killed: boolean
  }
  proc.stdin = new PassThrough()
  proc.stdout = new PassThrough()
  proc.stderr = new PassThrough()
  proc.exitCode = null
  proc.killed = false
  proc.kill = vi.fn(() => {
    proc.killed = true
    proc.exitCode = 1
    queueMicrotask(() => {
      proc.emit('exit', 1, 'SIGTERM')
      proc.emit('close', 1, 'SIGTERM')
    })
    return true
  })
  if (options.autoStderrReady !== false) {
    let stdoutSeen = ''
    const emittedStderrReady = new Set<string>()
    proc.stdout.on('data', (chunk: Buffer | string) => {
      stdoutSeen += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk
      for (const m of stdoutSeen.matchAll(/\{ready(\d+)\}\r?\n/g)) {
        const seq = m[1]
        if (!emittedStderrReady.has(seq)) {
          emittedStderrReady.add(seq)
          queueMicrotask(() => {
            if (!proc.killed) proc.stderr.write(`{ready${seq}}\r\n`)
          })
        }
      }
    })
  }
  let buffer = ''
  proc.stdin.on('data', chunk => {
    buffer += chunk.toString('utf8')
    const match = buffer.match(/-execute(\d+)\r?\n/)
    if (match && match.index !== undefined) {
      const end = match.index + match[0].length
      const command = buffer.slice(0, end)
      buffer = buffer.slice(end)
      handler(command, proc)
    } else if (buffer.includes('-stay_open\nFalse\n')) {
      proc.exitCode = 0
      queueMicrotask(() => {
        proc.emit('exit', 0, null)
        proc.emit('close', 0, null)
      })
    }
  })
  return proc
}

describe('input and settings validation', () => {
  it('accepts a JPEG-named HEIC for unchanged copying and rejects an empty HEIC', async () => {
    const disguised = join(directory, 'fake.heic')
    await sharp({ create: { width: 10, height: 10, channels: 3, background: '#f00' } }).jpeg().toFile(disguised)
    await expect(inspectPhoto(disguised)).resolves.toMatchObject({ status: 'queued', inputDiagnostic: { detectedFormat: 'JPEG' } })
    const empty = join(directory, 'empty.heic'); await writeFile(empty, '')
    await expect(inspectPhoto(empty)).rejects.toThrow('empty')
    expect(isHeicHeader(Buffer.alloc(4))).toBe(false)
  })
  it('scans one level by default, recurses only on request and ignores unrelated files', async () => {
    const scan = join(directory, 'scan'); await mkdir(join(scan, 'nested'), { recursive: true })
    await copyFile(fixture, join(scan, 'one.HEIC')); await copyFile(fixture, join(scan, 'nested', 'two.heif'))
    await writeFile(join(scan, 'notes.txt'), 'leave this alone')
    const shallow: Photo[] = []; const deep: Photo[] = []
    await scanPhotos([scan], false, p => shallow.push(p), () => {})
    await scanPhotos([scan], true, p => deep.push(p), () => {})
    expect(shallow).toHaveLength(1); expect(deep).toHaveLength(2)
  })
  it('bounds untrusted settings and removes unsafe output-name characters', () => {
    const settings = validateSettings({ quality: 500, concurrency: -8, prefix: '../x/', suffix: ':?', conflict: 'evil' })
    expect(settings.quality).toBe(100); expect(settings.concurrency).toBe(1)
    expect(settings.prefix).not.toMatch(/[\\/:]/); expect(settings.conflict).toBe('skip')
    expect(validateSettings({ quality: NaN }).quality).toBe(95)
  })
  it('parses Explorer arguments with spaces without treating flags as paths', () => {
    expect(parsePaths(['app.exe', '--convert', 'C:\\My photos\\a.heic', '--qa'])).toEqual(['C:\\My photos\\a.heic'])
    expect(parsePaths(['app.exe', '--convert-folder-of', 'C:\\My photos\\a.heic'])).toEqual(['C:\\My photos'])
    expect(parsePaths(['app.exe'])).toEqual([])
  })
  it('parses bare file/folder paths, skips ignorePath, and resolves relative paths against cwd', () => {
    expect(parsePaths(['app.exe', 'C:\\Photos\\IMG_1.heic'])).toEqual(['C:\\Photos\\IMG_1.heic'])
    expect(parsePaths(['app.exe', 'C:\\Photos', '--allow-file-access-from-files'])).toEqual(['C:\\Photos'])
    expect(parsePaths(['electron.exe', 'C:\\Repo\\app', 'C:\\Photos\\IMG_1.heic'], { ignorePath: 'C:\\Repo\\app' })).toEqual(['C:\\Photos\\IMG_1.heic'])
    expect(parsePaths(['electron.exe', '.', 'relative.heic'], { cwd: 'D:\\Photos', ignorePath: 'D:\\Photos' })).toEqual(['D:\\Photos\\relative.heic'])
    expect(parsePaths(['app.exe', '--convert', 'relative.heic'], 'D:\\Photos')).toEqual(['D:\\Photos\\relative.heic'])
    expect(parsePaths(['app.exe', '--convert-folder-of', 'sub\\IMG_1.heic'], 'D:\\Photos')).toEqual(['D:\\Photos\\sub'])
    expect(parsePaths(['app.exe', '--convert', 'relative.heic'], { cwd: 'D:\\Photos' })).toEqual(['D:\\Photos\\relative.heic'])
    expect(parsePaths(['app.exe', '--convert-folder-of', 'sub\\IMG_1.heic'], { cwd: 'D:\\Photos' })).toEqual(['D:\\Photos\\sub'])
  })
  it('expands --convert-list batch files with >100 paths and safely deletes only matching temp batch files', async () => {
    const tempScope = await mkdtemp(join(directory, 'batch-tmp-'))
    const batchFile = join(tempScope, 'heic2jpg-batch-8d7e4a62-5f3c-4b9e-9a1d-3c8f7e2b6104.txt')
    const lines = Array.from({ length: 280 }, (_, idx) => `D:\\2026-11 NOVEMBER\\IMG_${1000 + idx}.HEIC`)
    await writeFile(batchFile, `\uFEFF${lines.join('\r\n')}\r\nrelative.heic\r\n`, 'utf8')

    const resolved = resolveCliPaths(['app.exe', '--convert-list', batchFile], { cwd: 'D:\\Photos', tempDir: tempScope })
    expect(resolved).toHaveLength(281)
    expect(resolved[0]).toBe('D:\\2026-11 NOVEMBER\\IMG_1000.HEIC')
    expect(resolved[279]).toBe('D:\\2026-11 NOVEMBER\\IMG_1279.HEIC')
    expect(resolved[280]).toBe('D:\\Photos\\relative.heic')
    await expect(stat(batchFile)).rejects.toThrow()

    const userBatchFile = join(directory, 'heic2jpg-batch-8d7e4a62-5f3c-4b9e-9a1d-3c8f7e2b6104.txt')
    await writeFile(userBatchFile, 'D:\\Photos\\one.heic\n', 'utf8')
    expect(resolveCliPaths(['app.exe', '--convert-list', userBatchFile], { tempDir: tempScope })).toEqual(['D:\\Photos\\one.heic'])
    await expect(stat(userBatchFile)).resolves.toBeDefined()

    const customNameTempFile = join(tempScope, 'custom-user-list.txt')
    await writeFile(customNameTempFile, 'D:\\Photos\\two.heic\n', 'utf8')
    expect(resolveCliPaths(['app.exe', '--convert-list', customNameTempFile], { tempDir: tempScope })).toEqual(['D:\\Photos\\two.heic'])
    await expect(stat(customNameTempFile)).resolves.toBeDefined()

    expect(resolveCliPaths(['app.exe', '--convert-list', tempScope], { tempDir: tempScope })).toEqual([])
    expect(resolveCliPaths(['app.exe', '--convert-list', join(tempScope, 'missing.txt')], { tempDir: tempScope })).toEqual([])
  })
})

describe('real HEIC conversion', () => {
  it('creates a full-resolution readable 4:4:4 JPEG and preserves the original', async () => {
    const sourceTime = (await stat(photo.path)).mtimeMs
    const result = await convertPhoto({ photo, settings: { ...metadataSettings, preserveMetadata: false } })
    expect(result.status).toBe('done')
    const info = await sharp(result.outputPath).metadata()
    expect(info.format).toBe('jpeg'); expect(info.width).toBe(1280); expect(info.height).toBe(854)
    expect(info.chromaSubsampling).toBe('4:4:4')
    await expect(sharp(result.outputPath).stats()).resolves.toHaveProperty('channels')
    expect(hash(await readFile(photo.path))).toBe(originalHash)
    expect(Math.abs((await stat(result.outputPath)).mtimeMs - sourceTime)).toBeLessThan(10)
    expect((await readdir(metadataSettings.outputPath)).filter(p => p.startsWith('.heic2jpg-'))).toHaveLength(0)
  }, 60000)
  it('transfers and verifies camera, date, GPS, XMP and normalized orientation', async () => {
    const input = join(directory, 'metadata.heic'); await copyFile(fixture, input)
    await exiftool(['-overwrite_original', '-Make=Apple', '-Model=iPhone Test', '-DateTimeOriginal=2024:06:07 12:34:56', '-GPSLatitude=13.75', '-GPSLatitudeRef=N', '-GPSLongitude=100.5', '-GPSLongitudeRef=E', '-XMP-dc:Description=Metadata integration test', input])
    metadataPhoto = await inspectPhoto(input)
    const result = await convertPhoto({ photo: metadataPhoto, settings: metadataSettings })
    expect(result.status).toBe('done'); expect(result.warning).toBeUndefined()
    const [tags] = JSON.parse(await exiftool(['-j', '-n', '-Make', '-Model', '-DateTimeOriginal', '-GPSLatitude', '-GPSLongitude', '-Orientation', '-Description', result.outputPath]))
    expect(tags.Make).toBe('Apple'); expect(tags.Model).toBe('iPhone Test')
    expect(tags.DateTimeOriginal).toBe('2024:06:07 12:34:56')
    expect(tags.GPSLatitude).toBeCloseTo(13.75); expect(tags.GPSLongitude).toBeCloseTo(100.5)
    expect(tags.Orientation).toBe(1); expect(tags.Description).toBe('Metadata integration test')
  }, 60000)
  it('skips existing JPEGs and keeps both when rename is selected', async () => {
    const skipped = await convertPhoto({ photo, settings: { ...metadataSettings, preserveMetadata: false } })
    expect(skipped.status).toBe('skipped')
    const renamed = await convertPhoto({ photo, settings: { ...metadataSettings, preserveMetadata: false, conflict: 'rename' } })
    expect(renamed.outputPath).toContain('(1).jpg'); expect(renamed.status).toBe('done')
  }, 60000)
  it('rotates EXIF-only portrait photos even when metadata preservation is disabled', async () => {
    const input = join(directory, 'portrait.heic'); await copyFile(fixture, input)
    await exiftool(['-overwrite_original', '-Orientation#=6', input])
    const portrait = await inspectPhoto(input)
    const result = await convertPhoto({ photo: portrait, settings: { ...metadataSettings, preserveMetadata: false } })
    const info = await sharp(result.outputPath).metadata()
    expect(info.width).toBe(854); expect(info.height).toBe(1280)
  }, 60000)
  it('replaces an existing JPEG only in overwrite mode', async () => {
    const target = join(metadataSettings.outputPath, 'A photo with spaces & symbols.jpg')
    await writeFile(target, 'old file')
    const result = await convertPhoto({ photo, settings: { ...metadataSettings, preserveMetadata: false, conflict: 'overwrite' } })
    expect(result.status).toBe('done'); expect((await sharp(target).metadata()).format).toBe('jpeg')
  }, 60000)
  it('does not overwrite a competing file when two outputs race', async () => {
    const a = join(directory, 'temp-a.jpg'); const b = join(directory, 'temp-b.jpg'); const target = join(directory, 'race.jpg')
    await writeFile(a, 'A'); await writeFile(b, 'B')
    const results = await Promise.all([commitOutput(a, target, 'rename'), commitOutput(b, target, 'rename')])
    expect(new Set(results).size).toBe(2)
    expect(new Set(await Promise.all(results.map(file => readFile(file!, 'utf8'))))).toEqual(new Set(['A', 'B']))
  })
  it('rejects corrupt data without leaving a partial JPG', async () => {
    const input = join(directory, 'corrupt.heic'); const bytes = Buffer.alloc(32)
    bytes.writeUInt32BE(32); bytes.write('ftyp', 4); bytes.write('heic', 8); await writeFile(input, bytes)
    const corrupt = await inspectPhoto(input)
    await expect(convertPhoto({ photo: corrupt, settings: { ...defaults, preserveMetadata: false } })).rejects.toThrow()
    expect((await readdir(directory)).some(p => p === 'corrupt.jpg' || p.startsWith('.heic2jpg-'))).toBe(false)
  }, 60000)
  it('recognizes and converts compatible-brand HEIC files with mif2 and heis major brands', async () => {
    const standaloneMif2 = Buffer.alloc(24)
    standaloneMif2.writeUInt32BE(24, 0)
    standaloneMif2.write('ftyp', 4, 'ascii')
    standaloneMif2.write('mif2', 8, 'ascii')
    standaloneMif2.write('mif2', 16, 'ascii')
    expect(isHeicHeader(standaloneMif2)).toBe(true)

    const orig = await readFile(fixture)
    for (const brand of ['mif2', 'heis'] as const) {
      const patched = Buffer.from(orig)
      patched.write(brand, 8, 4, 'ascii')
      patched.write('heic', 16, 4, 'ascii')
      const input = join(directory, `brand-${brand}.heic`)
      await writeFile(input, patched)
      const parsed = await inspectPhoto(input)
      const result = await convertPhoto({ photo: parsed, settings: { ...metadataSettings, preserveMetadata: false, prefix: `${brand}_` } })
      expect(result.status).toBe('done')
      const info = await sharp(result.outputPath).metadata()
      expect(info.format).toBe('jpeg')
      expect(info.width).toBe(1280)
      expect(info.height).toBe(854)
    }
  }, 60000)
  it('decodes the primary image item rather than blindly taking index 0', async () => {
    const patched = Buffer.from(await readFile(fixture))
    // example.heic has top-level images 20004 (bright sky) and 20006 (dark foreground); point pitm to 20006.
    patched.writeUInt16BE(20006, 85)
    const input = join(directory, 'primary-second.heic')
    await writeFile(input, patched)
    const result = await convertPhoto({ photo: await inspectPhoto(input), settings: { ...metadataSettings, preserveMetadata: false, prefix: 'primary2_' } })
    expect(result.status).toBe('done')
    const raw = await sharp(result.outputPath).raw().toBuffer()
    expect(raw[0]).toBeLessThan(80)
    expect(raw[2]).toBeLessThan(50)
  }, 60000)
  it('attaches Sharp Display P3 ICC profile for nclx Display P3 HEIC without embedded ICC and warns on HDR transfers', async () => {
    const orig = await readFile(fixture)
    const buildWithColr = (primaries: number, transfer: number, matrix: number) => {
      const colr = Buffer.alloc(19)
      colr.writeUInt32BE(19, 0)
      colr.write('colr', 4, 4, 'ascii')
      colr.write('nclx', 8, 4, 'ascii')
      colr.writeUInt16BE(primaries, 12)
      colr.writeUInt16BE(transfer, 14)
      colr.writeUInt16BE(matrix, 16)
      colr.writeUInt8(0x80, 18)
      const out = Buffer.concat([orig.subarray(0, 913), colr, orig.subarray(913)])
      out.writeUInt32BE(orig.readUInt32BE(28) + 19, 28)
      out.writeUInt32BE(orig.readUInt32BE(355) + 19, 355)
      out.writeUInt32BE(orig.readUInt32BE(363) + 19, 363)
      for (let i = 0; i < 4; i++) {
        const off = 87 + 16 + i * 18 + 4
        out.writeUInt32BE(out.readUInt32BE(off) + 19, off)
      }
      return out
    }

    const p3Input = join(directory, 'nclx-p3.heic')
    await writeFile(p3Input, buildWithColr(12, 13, 6))
    const p3Result = await convertPhoto({ photo: await inspectPhoto(p3Input), settings: { ...metadataSettings, preserveMetadata: true } })
    expect(p3Result.status).toBe('done')
    expect(p3Result.warning).toBeUndefined()
    const expectedP3 = (await sharp(await sharp({ create: { width: 1, height: 1, channels: 3, background: '#000' } }).withIccProfile('p3').jpeg().toBuffer()).metadata()).icc!
    const actualMeta = await sharp(p3Result.outputPath).metadata()
    expect(actualMeta.icc).toBeDefined()
    expect(actualMeta.icc!.length).toBe(expectedP3.length)
    expect(actualMeta.icc).toEqual(expectedP3)

    const pqInput = join(directory, 'nclx-pq.heic')
    await writeFile(pqInput, buildWithColr(9, 16, 9))
    const pqHashBefore = hash(await readFile(pqInput))
    const pqResult = await convertPhoto({ photo: await inspectPhoto(pqInput), settings: { ...metadataSettings, preserveMetadata: true } })
    expect(pqResult.status).toBe('done')
    expect(pqResult.warning).toBe('HDR HEIC converted to standard dynamic range (SDR) JPEG.')
    expect(hash(await readFile(pqInput))).toBe(pqHashBefore)

    const hlgInput = join(directory, 'nclx-hlg.heic')
    await writeFile(hlgInput, buildWithColr(9, 18, 9))
    const hlgResult = await convertPhoto({ photo: await inspectPhoto(hlgInput), settings: { ...metadataSettings, preserveMetadata: true } })
    expect(hlgResult.status).toBe('done')
    expect(hlgResult.warning).toBe('HDR HEIC converted to standard dynamic range (SDR) JPEG.')
  }, 60000)
  it('enforces maxPixels and empty-buffer guards in decodePrimaryHeif and classifies Display P3 / HDR traits', async () => {
    await expect(decodePrimaryHeif(Buffer.alloc(0))).rejects.toThrow('empty')
    const bytes = await readFile(fixture)
    await expect(decodePrimaryHeif(bytes, 1000)).rejects.toThrow('1000 pixel safety limit')

    const decoded = await decodePrimaryHeif(bytes)
    expect(decoded.width).toBe(1280)
    expect(decoded.height).toBe(854)
    expect(decoded.data.length).toBe(1280 * 854 * 4)

    expect(isDisplayP3Nclx({ colorPrimaries: '12', colorRepresentation: '', hasIccProfile: false })).toBe(true)
    expect(isDisplayP3Nclx({ colorPrimaries: 'Display P3', colorRepresentation: '', hasIccProfile: false })).toBe(true)
    expect(isDisplayP3Nclx({ colorPrimaries: 'SMPTE EG 432-1', colorRepresentation: '', hasIccProfile: false })).toBe(true)
    expect(isDisplayP3Nclx({ colorPrimaries: '', colorRepresentation: 'nclx 12 13 6', hasIccProfile: false })).toBe(true)
    expect(isDisplayP3Nclx({ colorPrimaries: '', colorRepresentation: 'nclx 1 12 1', hasIccProfile: false })).toBe(false)
    expect(isDisplayP3Nclx({ colorPrimaries: '12', colorRepresentation: 'nclx 12 13 6', hasIccProfile: true })).toBe(false)

    expect(isHdrTransfer({ transferCharacteristics: '16', colorRepresentation: '' })).toBe(true)
    expect(isHdrTransfer({ transferCharacteristics: '18', colorRepresentation: '' })).toBe(true)
    expect(isHdrTransfer({ transferCharacteristics: 'SMPTE ST 2084, ITU BT.2100 PQ', colorRepresentation: '' })).toBe(true)
    expect(isHdrTransfer({ transferCharacteristics: 'BT.2100 HLG, ARIB STD-B67', colorRepresentation: '' })).toBe(true)
    expect(isHdrTransfer({ transferCharacteristics: '', colorRepresentation: 'nclx 9 16 9' })).toBe(true)
    expect(isHdrTransfer({ transferCharacteristics: '', colorRepresentation: 'nclx 9 18 9' })).toBe(true)
    expect(isHdrTransfer({ transferCharacteristics: '13', colorRepresentation: 'nclx 12 13 6' })).toBe(false)
  }, 60000)
  it('succeeds in overwrite commitOutput when rename fails transiently with EPERM, EBUSY, or EISDIR', async () => {
    const src = join(directory, 'overwrite-transient.jpg')
    const dst = join(directory, 'overwrite-target.jpg')
    await writeFile(src, 'new-bytes')
    await writeFile(dst, 'old-bytes')
    try {
      renameMock
        .mockRejectedValueOnce(Object.assign(new Error('Permission lock'), { code: 'EPERM' }))
        .mockRejectedValueOnce(Object.assign(new Error('Resource busy'), { code: 'EBUSY' }))
      expect(await commitOutput(src, dst, 'overwrite')).toBe(dst)
      expect(await readFile(dst, 'utf8')).toBe('new-bytes')

      const src2 = join(directory, 'overwrite-eisdir.jpg')
      await writeFile(src2, 'cloud-bytes')
      renameMock.mockRejectedValueOnce(Object.assign(new Error('Virtual drive EISDIR'), { code: 'EISDIR' }))
      expect(await commitOutput(src2, dst, 'overwrite')).toBe(dst)
      expect(await readFile(dst, 'utf8')).toBe('cloud-bytes')
    } finally {
      renameMock.mockReset()
      renameMock.mockImplementation((...args: any[]) => actualRenameRef.rename!(...args))
    }
  })
})

describe('persistent ExifTool and metadata accuracy', () => {
  it('handles GPS rational precision differences without false metadata warnings', () => {
    expect(areTagValuesEquivalent('GPSLatitude', 13.7500000001, 13.75)).toBe(true)
    expect(areTagValuesEquivalent('GPSLongitude', 100.5000000002, 100.5)).toBe(true)
    expect(areTagValuesEquivalent('GPSLatitude', 13.76, 13.75)).toBe(false)
    expect(areTagValuesEquivalent('GPSLatitude', 0, null)).toBe(false)
    expect(areTagValuesEquivalent('GPSLatitude', 13.75, undefined)).toBe(false)
    expect(areTagValuesEquivalent('Make', 'Apple', 'Apple')).toBe(true)
    expect(areTagValuesEquivalent('Make', 'Apple', 'Samsung')).toBe(false)
  })

  it('removes stale unrotated EXIF thumbnail when pixels are rotated', async () => {
    const input = join(directory, 'thumb-portrait.heic')
    const thumb = join(directory, 'thumb.jpg')
    const outStripped = join(directory, 'out-stripped.jpg')
    const outKept = join(directory, 'out-kept.jpg')
    await copyFile(fixture, input)
    await sharp({ create: { width: 160, height: 120, channels: 3, background: '#f00' } }).jpeg().toFile(thumb)
    await exiftool(['-overwrite_original', '-Orientation#=6', `-ThumbnailImage<=${thumb}`, input])
    await sharp({ create: { width: 854, height: 1280, channels: 3, background: '#0f0' } }).jpeg().toFile(outStripped)
    await copyFile(outStripped, outKept)

    const warningStripped = await transferMetadata(input, outStripped, 854, 1280, { stripThumbnail: true })
    expect(warningStripped).toBeUndefined()
    const [strippedTags] = JSON.parse(await exiftool(['-j', '-n', '-Orientation', '-ThumbnailImage', outStripped]))
    expect(strippedTags.Orientation).toBe(1)
    expect(strippedTags.ThumbnailImage).toBeUndefined()

    await transferMetadata(input, outKept, 854, 1280, { stripThumbnail: false })
    const [keptTags] = JSON.parse(await exiftool(['-j', '-n', '-ThumbnailImage', outKept]))
    expect(keptTags.ThumbnailImage).toBeDefined()
  }, 60000)

  it('attaches fallback P3 ICC profile when fallbackP3IccPath is provided', async () => {
    const p3Sample = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#f00' } }).withIccProfile('p3').jpeg().toBuffer()
    const p3Icc = (await sharp(p3Sample).metadata()).icc!
    const iccPath = join(directory, 'p3.icc')
    await writeFile(iccPath, p3Icc)
    const outJpg = join(directory, 'out-p3.jpg')
    await sharp({ create: { width: 1280, height: 854, channels: 3, background: '#0f0' } }).jpeg().toFile(outJpg)

    const warning = await transferMetadata(photo.path, outJpg, 1280, 854, { fallbackP3IccPath: iccPath })
    expect(warning).toBeUndefined()
    const meta = await sharp(outJpg).metadata()
    expect(meta.icc).toEqual(p3Icc)
  }, 60000)

  it('reads image traits in a single call and normalizes color primaries from ColorPrimaries or ColorRepresentation', async () => {
    const input = join(directory, 'traits.heic')
    await copyFile(fixture, input)
    await exiftool(['-overwrite_original', '-Orientation#=8', input])
    const traits = await readImageTraits(input)
    expect(traits).toEqual({
      orientation: 8,
      rotation: 0,
      colorRepresentation: '',
      colorPrimaries: '',
      transferCharacteristics: '',
      hasIccProfile: false,
    })

    const p3Jpg = join(directory, 'traits-p3.jpg')
    await sharp({ create: { width: 4, height: 4, channels: 3, background: '#f00' } }).withIccProfile('p3').jpeg().toFile(p3Jpg)
    const p3Traits = await readImageTraits(p3Jpg)
    expect(p3Traits.hasIccProfile).toBe(true)

    expect(parseImageTraits({ Orientation: 6, Rotation: 90, ColorRepresentation: 'nclx 12 13 6' })).toEqual({
      orientation: 6,
      rotation: 90,
      colorRepresentation: 'nclx 12 13 6',
      colorPrimaries: '12',
      transferCharacteristics: '13',
      hasIccProfile: false,
    })
    expect(parseImageTraits({ ColorPrimaries: 12, TransferCharacteristics: 16, ProfileDescription: 'Display P3' })).toEqual({
      orientation: 1,
      rotation: 0,
      colorRepresentation: '',
      colorPrimaries: '12',
      transferCharacteristics: '16',
      hasIccProfile: true,
    })
  }, 60000)

  it('handles partial stdout chunks splitting {ready<seq>} and UTF-8 sequences cleanly', async () => {
    let calls = 0
    const proc = createMockExifToolProcess((payload, p) => {
      calls++
      const seq = payload.match(/-execute(\d+)/)![1]
      if (calls === 1) {
        const text = '[{"Note":"café"}]\r\n{ready' + seq + '}\r\n'
        const raw = Buffer.from(text, 'utf8')
        const splitUtf8 = raw.indexOf(Buffer.from('é', 'utf8')) + 1
        const splitReady = raw.indexOf('{ready') + 4
        p.stdout.write(raw.subarray(0, splitUtf8))
        setTimeout(() => p.stdout.write(raw.subarray(splitUtf8, splitReady)), 5)
        setTimeout(() => p.stdout.write(raw.subarray(splitReady, raw.length - 2)), 10)
        setTimeout(() => p.stdout.write(raw.subarray(raw.length - 2)), 15)
      } else {
        p.stdout.write(`[{"ok":true}]\r\n{ready${seq}}\r\n`)
      }
    })
    const session = new ExifToolSession({
      spawnProcess: () => proc as unknown as ChildProcessWithoutNullStreams,
    })
    try {
      const first = await session.run(['-j', 'a.heic'])
      expect(JSON.parse(first)).toEqual([{ Note: 'café' }])
      const second = await session.run(['-j', 'b.heic'])
      expect(JSON.parse(second)).toEqual([{ ok: true }])
    } finally {
      await session.close()
    }
  })

  it('rejects on ^Error: in stderr without breaking subsequent commands on the session', async () => {
    const missing = join(directory, 'does-not-exist.heic')
    const session = new ExifToolSession()
    try {
      await expect(session.run(['-j', missing])).rejects.toThrow(/Error:/i)
      const ok = await session.run(['-j', '-FileType', photo.path])
      expect(JSON.parse(ok)[0].FileType).toBe('HEIF')
    } finally {
      await session.close()
    }
  }, 60000)

  it('synchronizes real exiftool.exe stdout and stderr via -echo4 across multi-file errors and subsequent commands', async () => {
    const missing1 = join(directory, 'missing-one.heic')
    const missing2 = join(directory, 'missing-two.heic')
    const session = new ExifToolSession()
    try {
      let err: Error | undefined
      try {
        await session.run(['-j', missing1, missing2])
      } catch (e) {
        err = e as Error
      }
      expect(err).toBeInstanceOf(Error)
      expect(err?.message).toContain('missing-one.heic')
      expect(err?.message).toContain('missing-two.heic')
      expect(err?.message).not.toContain('{ready')
      const ok = await session.run(['-j', '-FileType', photo.path])
      expect(JSON.parse(ok)[0].FileType).toBe('HEIF')
    } finally {
      await session.close()
    }
  }, 60000)

  it('waits for stderr {ready<seq>} before settling so late stderr errors reject command 1 without poisoning command 2', async () => {
    const seenPayloads: string[] = []
    const proc = createMockExifToolProcess((payload, p) => {
      seenPayloads.push(payload)
      const seq = payload.match(/-execute(\d+)/)![1]
      if (seq === '1') {
        p.stdout.write(`{ready${seq}}\r\n`)
        setTimeout(() => {
          p.stderr.write(`Error: failed\n{ready${seq}}`)
        }, 15)
      } else {
        p.stdout.write(`[{"ok":true}]\r\n{ready${seq}}\r\ntrailing-bytes`)
        p.stderr.write(`{ready${seq}}\r\ntrailing-stderr`)
      }
    }, { autoStderrReady: false })
    const session = new ExifToolSession({
      spawnProcess: () => proc as unknown as ChildProcessWithoutNullStreams,
    })
    try {
      await expect(session.run(['-j', 'late-error.heic'])).rejects.toThrow(/^Error: failed$/)
      const second = await session.run(['-j', 'clean-next.heic'])
      expect(JSON.parse(second)).toEqual([{ ok: true }])
      expect(seenPayloads[0]).toContain('-echo4\n{ready1}\n-execute1\n')
      expect(seenPayloads[1]).toContain('-echo4\n{ready2}\n-execute2\n')
    } finally {
      await session.close()
    }
  })

  it('kills and resets child process on command timeout and recovers on next call', async () => {
    let spawns = 0
    let firstProc: ReturnType<typeof createMockExifToolProcess> | undefined
    const session = new ExifToolSession({
      timeoutMs: 40,
      spawnProcess: () => {
        spawns++
        const proc = createMockExifToolProcess((payload, p) => {
          const seq = payload.match(/-execute(\d+)/)![1]
          if (spawns === 1) {
            return
          }
          p.stdout.write(`[{"recovered":true}]\r\n{ready${seq}}\r\n`)
        })
        if (spawns === 1) firstProc = proc
        return proc as unknown as ChildProcessWithoutNullStreams
      },
    })
    try {
      await expect(session.run(['-j', 'slow.heic'])).rejects.toThrow(/timed out/i)
      expect(firstProc?.kill).toHaveBeenCalledTimes(1)
      const result = await session.run(['-j', 'fast.heic'])
      expect(spawns).toBe(2)
      expect(JSON.parse(result)).toEqual([{ recovered: true }])
    } finally {
      await session.close()
    }
  })

  it('resets state on unexpected child exit and respawns on next call', async () => {
    let spawns = 0
    const session = new ExifToolSession({
      spawnProcess: () => {
        spawns++
        return createMockExifToolProcess((payload, p) => {
          const seq = payload.match(/-execute(\d+)/)![1]
          if (spawns === 1) {
            p.exitCode = 137
            p.emit('exit', 137, null)
            p.emit('close', 137, null)
            return
          }
          p.stdout.write(`[{"respawned":true}]\r\n{ready${seq}}\r\n`)
        }) as unknown as ChildProcessWithoutNullStreams
      },
    })
    try {
      await expect(session.run(['-j', 'crash.heic'])).rejects.toThrow(/exited/i)
      const result = await session.run(['-j', 'after-crash.heic'])
      expect(spawns).toBe(2)
      expect(JSON.parse(result)).toEqual([{ respawned: true }])
    } finally {
      await session.close()
    }
  })

  it('serializes concurrent calls safely on a single persistent ExifTool process', async () => {
    let spawns = 0
    let inFlight = 0
    let maxInFlight = 0
    const order: string[] = []
    const session = new ExifToolSession({
      spawnProcess: () => {
        spawns++
        return createMockExifToolProcess((payload, p) => {
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          const seq = payload.match(/-execute(\d+)/)![1]
          order.push(seq)
          setTimeout(() => {
            inFlight--
            if (seq === '2') {
              p.stderr.write('Error: simulated failure\r\n')
              p.stdout.write(`{ready${seq}}\r\n`)
            } else {
              p.stdout.write(`[{"seq":${seq}}]\r\n{ready${seq}}\r\n`)
            }
          }, 5)
        }) as unknown as ChildProcessWithoutNullStreams
      },
    })
    try {
      const settled = await Promise.allSettled([
        session.run(['-j', '1.heic']),
        session.run(['-j', '2.heic']),
        session.run(['-j', '3.heic']),
      ])
      expect(spawns).toBe(1)
      expect(maxInFlight).toBe(1)
      expect(order).toEqual(['1', '2', '3'])
      expect(settled[0].status).toBe('fulfilled')
      expect(settled[1].status).toBe('rejected')
      expect(settled[2].status).toBe('fulfilled')
    } finally {
      await session.close()
    }

    const results = await Promise.all([
      exiftool(['-j', '-FileName', photo.path]),
      exiftool(['-j', '-FileType', photo.path]),
      exiftool(['-j', '-ImageWidth', photo.path]),
    ])
    expect(JSON.parse(results[0])[0].FileName).toBe('A photo with spaces & symbols.heic')
    expect(JSON.parse(results[1])[0].FileType).toBe('HEIF')
    expect(JSON.parse(results[2])[0].ImageWidth).toBe(1280)
  }, 60000)
})
