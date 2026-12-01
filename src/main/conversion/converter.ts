import { readFile, writeFile, stat, mkdir, mkdtemp, rm, link, rename, utimes, copyFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join, parse } from 'node:path'
import sharp from 'sharp'
import type { WorkerJob, ConvertResult } from '../../shared/types'
import { inspectPhoto } from './scanner'
import { decodePrimaryHeif } from './heif-decoder'
import { transferMetadata, readImageTraits, type ImageTraits } from './metadata'

sharp.cache(false)
sharp.concurrency(1)

const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const RENAME_FALLBACK_CODES = new Set(['EISDIR', 'EXDEV', 'EPERM', 'EBUSY', 'EACCES'])
const RENAME_MAX_RETRIES = 3
const RENAME_RETRY_DELAY_MS = 150
const P3_ICC_CACHE_PATH = join(tmpdir(), 'heic2jpg-display-p3.icc')
let p3IccPromise: Promise<string | undefined> | undefined

export function outputName(input: string, prefix: string, suffix: string): string {
  return `${prefix}${parse(input).name}${suffix}.jpg`
}

async function exists(file: string): Promise<boolean> {
  try { await stat(file); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}

/**
 * Returns true when image traits indicate nclx Display P3 primaries without an embedded ICC profile.
 */
export function isDisplayP3Nclx(
  traits: Pick<ImageTraits, 'colorRepresentation' | 'colorPrimaries' | 'hasIccProfile'>
): boolean {
  if (traits.hasIccProfile) return false
  const primaries = traits.colorPrimaries.trim()
  if (primaries) {
    return /^(?:12)$/.test(primaries) || /\b(?:Display\s*P3|P3|SMPTE\s*EG\s*432-1)\b/i.test(primaries)
  }
  const nclxMatch = traits.colorRepresentation.trim().match(/\bncl[cx]\s+(\d+)/i)
  if (nclxMatch) return nclxMatch[1] === '12'
  return /\b(?:Display\s*P3|P3|SMPTE\s*EG\s*432-1)\b/i.test(traits.colorRepresentation)
}

/**
 * Returns true when image traits indicate 10-bit HDR transfer characteristics (PQ / HLG).
 */
export function isHdrTransfer(
  traits: Pick<ImageTraits, 'colorRepresentation' | 'transferCharacteristics'>
): boolean {
  const transfer = traits.transferCharacteristics.trim()
  if (transfer) {
    return /^(?:16|18)$/.test(transfer) || /\b(?:PQ|HLG|2084|ARIB\s*STD-B67)\b/i.test(transfer)
  }
  const nclxMatch = traits.colorRepresentation.trim().match(/\bncl[cx]\s+\d+\s+(\d+)/i)
  if (nclxMatch) return nclxMatch[1] === '16' || nclxMatch[1] === '18'
  return /\b(?:PQ|HLG|2084|ARIB\s*STD-B67)\b/i.test(traits.colorRepresentation)
}

async function createP3IccFile(): Promise<string | undefined> {
  const sample = await sharp({
    create: { width: 1, height: 1, channels: 3, background: '#000' },
  }).withIccProfile('p3').jpeg().toBuffer()
  const icc = (await sharp(sample).metadata()).icc
  if (!icc?.length) return undefined

  try {
    const existing = await readFile(P3_ICC_CACHE_PATH)
    if (existing.equals(icc)) return P3_ICC_CACHE_PATH
  } catch {}

  const staging = join(tmpdir(), `heic2jpg-display-p3-${process.pid}-${randomUUID()}.icc.tmp`)
  try {
    await writeFile(staging, icc, { flag: 'wx' })
    try {
      await rename(staging, P3_ICC_CACHE_PATH)
      return P3_ICC_CACHE_PATH
    } catch {
      try {
        const existing = await readFile(P3_ICC_CACHE_PATH)
        if (existing.equals(icc)) {
          await rm(staging, { force: true }).catch(() => {})
          return P3_ICC_CACHE_PATH
        }
      } catch {}
      // Keep staging file if another process locked the shared cache path during replacement.
      return staging
    }
  } catch {
    await rm(staging, { force: true }).catch(() => {})
    return undefined
  }
}

async function getP3IccPath(): Promise<string | undefined> {
  if (!p3IccPromise) {
    p3IccPromise = createP3IccFile().catch(() => {
      p3IccPromise = undefined
      return undefined
    })
  }
  const cached = await p3IccPromise
  if (cached && await exists(cached)) return cached
  p3IccPromise = createP3IccFile().catch(() => {
    p3IccPromise = undefined
    return undefined
  })
  return p3IccPromise
}

async function overwriteDestination(temp: string, destination: string): Promise<void> {
  for (let attempt = 0; attempt <= RENAME_MAX_RETRIES; attempt++) {
    try {
      await rename(temp, destination)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code || ''
      if (RENAME_RETRY_CODES.has(code) && attempt < RENAME_MAX_RETRIES) {
        await new Promise(resolve => setTimeout(resolve, RENAME_RETRY_DELAY_MS))
        continue
      }
      if (RENAME_FALLBACK_CODES.has(code)) {
        await copyFile(temp, destination)
        return
      }
      throw error
    }
  }
}

export async function commitOutput(temp: string, destination: string, conflict: WorkerJob['settings']['conflict']): Promise<string | null> {
  if (conflict === 'overwrite') {
    await overwriteDestination(temp, destination)
    return destination
  }
  const { name, ext, dir } = parse(destination)
  for (let i = 0; i < 10000; i++) {
    const target = i ? join(dir, `${name} (${i})${ext}`) : destination
    try {
      try { await link(temp, target) }
      catch (error) {
        // Hard links give an atomic commit on NTFS. Other volumes/sandboxes can
        // still guarantee no clobber using an exclusive filesystem copy.
        // Google Drive for desktop reports EISDIR for link() even when both
        // paths refer to regular files. Exclusive copy still prevents clobbering.
        if (!['EPERM', 'ENOTSUP', 'EXDEV', 'EOPNOTSUPP', 'EISDIR'].includes((error as NodeJS.ErrnoException).code || '')) throw error
        await copyFile(temp, target, constants.COPYFILE_EXCL)
      }
      return target
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (conflict === 'skip') return null
    }
  }
  throw new Error('Too many files with the same name. Choose another output folder.')
}

export async function convertPhoto(job: WorkerJob, stage: (text: string, scratch?: string) => void = () => {}): Promise<ConvertResult> {
  const { photo, settings } = job
  const inspected = await inspectPhoto(photo.path)
  const folder = settings.outputMode === 'custom' ? settings.outputPath : dirname(photo.path)
  if (!folder) throw new Error('Choose an output folder first.')
  await mkdir(folder, { recursive: true })
  const destination = join(folder, outputName(photo.path, settings.prefix, settings.suffix))
  if (settings.conflict === 'skip' && await exists(destination)) return { status: 'skipped', outputPath: destination }
  const directory = await mkdtemp(join(folder, '.heic2jpg-'))
  stage('Preparing output', directory)
  const temp = join(directory, 'photo.jpg')
  try {
    const original = await stat(photo.path)
    if (inspected.inputDiagnostic?.detectedFormat === 'JPEG') {
      stage('Copying existing JPEG without recompression')
      await copyFile(photo.path, temp, constants.COPYFILE_EXCL)
      stage('Verifying JPG copy')
      const image = sharp(temp, { failOn: 'warning', limitInputPixels: 100_000_000 })
      const info = await image.metadata()
      if (info.format !== 'jpeg' || !info.width || !info.height) throw new Error('The JPEG copy could not be verified. Original kept.')
      await image.stats()
      const outputSize = (await stat(temp)).size
      if (settings.preserveTimestamps) await utimes(temp, original.atime, original.mtime)
      stage('Saving JPG copy')
      const saved = await commitOutput(temp, destination, settings.conflict)
      if (saved && settings.preserveTimestamps) await utimes(saved, original.atime, original.mtime)
      return saved ? { status: 'done', outputPath: saved, outputSize, copiedUnchanged: true, keepOriginal: true,
        warning: settings.preserveMetadata ? undefined : 'JPEG copied unchanged, including existing metadata. Metadata removal applies only to HEIC/HEIF conversion. Original kept.' }
        : { status: 'skipped', outputPath: destination, keepOriginal: true }
    }
    stage('Reading orientation')
    let traits: ImageTraits = {
      orientation: 1,
      rotation: 0,
      colorRepresentation: '',
      colorPrimaries: '',
      transferCharacteristics: '',
      hasIccProfile: false,
    }
    let traitWarning: string | undefined
    try { traits = await readImageTraits(photo.path) }
    catch { traitWarning = 'JPEG saved, but photo orientation could not be verified. Original kept.' }
    stage('Decoding photo')
    const { width, height, data, isHdrTransfer: decodedHdr } = await decodePrimaryHeif(await readFile(photo.path))
    stage('Creating JPEG')
    let pipeline = sharp(Buffer.from(data.buffer, data.byteOffset, data.byteLength), { raw: { width, height, channels: 4 } }).flatten({ background: '#ffffff' })
    // libheif applies HEIF container rotation. Apply EXIF-only orientations only
    // when there is no container rotation, avoiding the common double rotation.
    const exif = traits.rotation % 360 === 0 ? traits.orientation : 1
    if (exif === 2 || exif === 7) pipeline = pipeline.flop()
    if (exif === 4 || exif === 5) pipeline = pipeline.flip()
    if (exif === 3) pipeline = pipeline.rotate(180)
    if ([5, 6, 7].includes(exif)) pipeline = pipeline.rotate(90)
    if (exif === 8) pipeline = pipeline.rotate(270)
    const outputWidth = [5, 6, 7, 8].includes(exif) ? height : width
    const outputHeight = [5, 6, 7, 8].includes(exif) ? width : height
    await pipeline.jpeg({ quality: settings.quality, chromaSubsampling: '4:4:4' }).toFile(temp)

    const warnings: string[] = []
    if (decodedHdr || isHdrTransfer(traits)) {
      warnings.push('HDR HEIC converted to standard dynamic range (SDR) JPEG.')
    }
    if (settings.preserveMetadata) {
      stage('Keeping metadata')
      const fallbackP3IccPath = isDisplayP3Nclx(traits) ? await getP3IccPath() : undefined
      const stripThumbnail = exif !== 1 || traits.rotation % 360 !== 0
      const metaWarning = await transferMetadata(photo.path, temp, outputWidth, outputHeight, {
        stripThumbnail,
        fallbackP3IccPath,
      })
      if (metaWarning) warnings.push(metaWarning)
    }
    if (traitWarning) warnings.push(traitWarning)
    const warning = warnings.length ? warnings.join(' ') : undefined

    const output = await sharp(temp).metadata()
    if (output.format !== 'jpeg' || output.width !== outputWidth || output.height !== outputHeight) throw new Error('The output photo could not be verified. Original kept.')
    // Decode once to verify the complete JPEG, rather than trusting just its header.
    await sharp(temp).stats()
    const outputSize = (await stat(temp)).size
    if (settings.preserveTimestamps) await utimes(temp, original.atime, original.mtime)
    stage('Saving JPEG')
    const saved = await commitOutput(temp, destination, settings.conflict)
    if (saved && settings.preserveTimestamps) await utimes(saved, original.atime, original.mtime)
    return saved ? { status: 'done', outputPath: saved, outputSize, warning } : { status: 'skipped', outputPath: destination }
  } catch (error) {
    const e = error as NodeJS.ErrnoException
    if (e.code === 'EACCES' || e.code === 'EPERM') throw new Error('Cannot write here. Choose a folder you can write to.')
    if (e.code === 'ENOSPC') throw new Error('Your disk is full. Free some space and retry.')
    throw new Error(`${basename(photo.path)}: ${e.message || 'This image could not be decoded.'}`)
  } finally { await rm(directory, { recursive: true, force: true }) }
}
