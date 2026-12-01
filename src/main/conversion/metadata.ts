import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import exiftoolPath from 'exiftool-vendored.exe'

const DEFAULT_TIMEOUT_MS = 30_000
const verifyTags = ['Make', 'Model', 'DateTimeOriginal', 'GPSLatitude', 'GPSLongitude']

export interface ExifToolSessionOptions {
  executable?: string
  timeoutMs?: number
  spawnProcess?: (executable: string, args: string[]) => ChildProcessWithoutNullStreams
}

export interface ImageTraits {
  orientation: number
  rotation: number
  colorRepresentation: string
  colorPrimaries: string
  transferCharacteristics: string
  hasIccProfile: boolean
}

export interface TransferMetadataOptions {
  stripThumbnail?: boolean
  fallbackP3IccPath?: string
}

interface ActiveCommand {
  proc: ChildProcessWithoutNullStreams
  seq: number
  stdoutText: string
  stderrText: string
  stdoutDecoder: StringDecoder
  stderrDecoder: StringDecoder
  stdoutReady: boolean
  stderrReady: boolean
  timer: ReturnType<typeof setTimeout>
  resolve: (output: string) => void
  reject: (error: Error) => void
  settled: boolean
}

function stripReadyToken(text: string, seq: number): string {
  return text.replace(new RegExp(`\\{ready${seq}\\}(?:\\r?\\n)?`, 'g'), '')
}

function resolveExiftoolPath(): string {
  return exiftoolPath
    .replace('app.asar\\', 'app.asar.unpacked\\')
    .replace('app.asar/', 'app.asar.unpacked/')
}

function defaultSpawnProcess(executable: string, args: string[]): ChildProcessWithoutNullStreams {
  return spawn(executable, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
}

function isFiniteNumericValue(value: unknown): value is number | string {
  return (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value))
}

/**
 * Persistent `-stay_open True` ExifTool client that serializes queued commands
 * over a single reusable child process and recovers from timeouts or crashes.
 */
export class ExifToolSession {
  private readonly executable: string
  private readonly timeoutMs: number
  private readonly spawnProcess: (executable: string, args: string[]) => ChildProcessWithoutNullStreams
  private child?: ChildProcessWithoutNullStreams
  private queue: Promise<void> = Promise.resolve()
  private seq = 0
  private closed = false
  private closePromise?: Promise<void>
  private active?: ActiveCommand

  constructor(options: ExifToolSessionOptions = {}) {
    this.executable = options.executable ?? resolveExiftoolPath()
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.spawnProcess = options.spawnProcess ?? defaultSpawnProcess
  }

  /** Queues an ExifTool command on the persistent process and resolves with stdout. */
  run(args: string[]): Promise<string> {
    if (this.closed) {
      return Promise.reject(new Error('ExifTool session is closed.'))
    }
    const next = this.queue.then(() => this.execute(args))
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  /** Gracefully stops the persistent ExifTool process and waits for stdio pipes to close. */
  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closed = true
    this.closePromise = (async () => {
      const proc = this.child
      const active = this.active
      if (active && !active.settled) {
        active.settled = true
        clearTimeout(active.timer)
        this.active = undefined
        active.reject(new Error('ExifTool session closed.'))
      }
      if (!proc) return
      this.child = undefined
      await new Promise<void>(resolve => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(killTimer)
          proc.off('close', finish)
          proc.off('error', finish)
          resolve()
        }
        const killTimer = setTimeout(() => {
          try { proc.kill() } catch {}
          finish()
        }, 2000)
        killTimer.unref?.()
        proc.once('close', finish)
        proc.once('error', finish)
        if (active) {
          try { proc.kill() } catch {}
          return
        }
        try {
          proc.stdin.write('-stay_open\nFalse\n')
          proc.stdin.end()
        } catch {
          try { proc.kill() } catch {}
          finish()
        }
      })
    })()
    return this.closePromise
  }

  private ensureProcess(): ChildProcessWithoutNullStreams {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child
    }
    const proc = this.spawnProcess(this.executable, ['-stay_open', 'True', '-@', '-'])
    this.child = proc

    proc.stdin.on('error', error => {
      if (this.child === proc) this.child = undefined
      this.failActiveForProcess(proc, error)
    })

    proc.stdout.on('data', (chunk: Buffer | string) => {
      const active = this.active
      if (this.child !== proc || !active || active.settled) return
      active.stdoutText += typeof chunk === 'string' ? chunk : active.stdoutDecoder.write(chunk)
      if (!active.stdoutReady && new RegExp(`\\{ready${active.seq}\\}\\r?\\n`).test(active.stdoutText)) {
        active.stdoutReady = true
        this.trySettleActive(active)
      }
    })

    proc.stderr.on('data', (chunk: Buffer | string) => {
      const active = this.active
      if (this.child !== proc || !active || active.settled) return
      active.stderrText += typeof chunk === 'string' ? chunk : active.stderrDecoder.write(chunk)
      if (!active.stderrReady && new RegExp(`\\{ready${active.seq}\\}(?:\\r?\\n)?`).test(active.stderrText)) {
        active.stderrReady = true
        this.trySettleActive(active)
      }
    })

    const handleExit = (reason: Error) => {
      if (this.child === proc) this.child = undefined
      this.failActiveForProcess(proc, reason)
    }
    proc.once('error', error => handleExit(error))
    proc.once('exit', (code, signal) => {
      handleExit(new Error(`ExifTool exited unexpectedly (${code ?? signal ?? 'unknown'}).`))
    })
    proc.once('close', (code, signal) => {
      handleExit(new Error(`ExifTool exited unexpectedly (${code ?? signal ?? 'unknown'}).`))
    })

    return proc
  }

  private trySettleActive(active: ActiveCommand): void {
    if (active.settled || !active.stdoutReady || !active.stderrReady) return
    active.settled = true
    clearTimeout(active.timer)
    if (this.active === active) this.active = undefined

    const fullStdout = active.stdoutText + active.stdoutDecoder.end()
    const readyMatch = fullStdout.match(new RegExp(`\\{ready${active.seq}\\}\\r?\\n`))
    const output = readyMatch && readyMatch.index !== undefined
      ? fullStdout.slice(0, readyMatch.index)
      : stripReadyToken(fullStdout, active.seq)
    const stderr = stripReadyToken(active.stderrText + active.stderrDecoder.end(), active.seq).trim()
    if (/^Error:/m.test(stderr)) {
      active.reject(new Error(stderr))
      return
    }
    if (/^Error:/m.test(output)) {
      active.reject(new Error(output.trim()))
      return
    }
    active.resolve(output)
  }

  private failActiveForProcess(proc: ChildProcessWithoutNullStreams, reason: Error): void {
    const active = this.active
    if (!active || active.proc !== proc || active.settled) return
    active.settled = true
    clearTimeout(active.timer)
    this.active = undefined
    const stderr = stripReadyToken(active.stderrText + active.stderrDecoder.end(), active.seq).trim()
    active.reject(/^Error:/m.test(stderr) ? new Error(stderr) : reason)
  }

  private execute(args: string[]): Promise<string> {
    if (this.closed) {
      return Promise.reject(new Error('ExifTool session is closed.'))
    }
    const proc = this.ensureProcess()
    const seq = ++this.seq
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.active || this.active.seq !== seq || this.active.settled) return
        const active = this.active
        active.settled = true
        this.active = undefined
        if (this.child === proc) this.child = undefined
        try { proc.kill() } catch {}
        active.reject(new Error(`ExifTool command timed out after ${this.timeoutMs}ms.`))
      }, this.timeoutMs)

      this.active = {
        proc,
        seq,
        stdoutText: '',
        stderrText: '',
        stdoutDecoder: new StringDecoder('utf8'),
        stderrDecoder: new StringDecoder('utf8'),
        stdoutReady: false,
        stderrReady: false,
        timer,
        resolve,
        reject,
        settled: false,
      }

      const payload = ['-charset', 'filename=UTF8', ...args, '-echo4', `{ready${seq}}`, `-execute${seq}`].join('\n') + '\n'
      try {
        proc.stdin.write(payload)
      } catch (error) {
        if (this.child === proc) this.child = undefined
        try { proc.kill() } catch {}
        this.failActiveForProcess(proc, error as Error)
      }
    })
  }
}

let defaultSession: ExifToolSession | undefined

/** Executes an ExifTool command via the shared lazy persistent session. */
export async function exiftool(args: string[]): Promise<string> {
  if (!defaultSession) {
    defaultSession = new ExifToolSession()
  }
  return defaultSession.run(args)
}

/** Closes the shared ExifTool session so Node/worker processes exit cleanly. */
export async function closeExifTool(): Promise<void> {
  const session = defaultSession
  defaultSession = undefined
  await session?.close()
}

/** Compares metadata tag values while tolerating rational rounding on GPS coordinates. */
export function areTagValuesEquivalent(key: string, before: unknown, after: unknown): boolean {
  if ((key === 'GPSLatitude' || key === 'GPSLongitude') && isFiniteNumericValue(before) && isFiniteNumericValue(after)) {
    return Math.abs(Number(before) - Number(after)) < 1e-6
  }
  return JSON.stringify(before) === JSON.stringify(after)
}

function readTrimmedTag(value: unknown): string {
  return value !== undefined && value !== null ? String(value).trim() : ''
}

/** Normalizes ExifTool tag JSON into typed orientation and color-space traits. */
export function parseImageTraits(tags: Record<string, unknown>): ImageTraits {
  const orientation = Number(tags.Orientation) || 1
  const rotation = Number(tags.Rotation) || 0
  const colorRepresentation = readTrimmedTag(tags.ColorRepresentation)

  const nclxMatch = colorRepresentation.match(/\bncl[cx]\s+(\d+)(?:\s+(\d+))?/i)
  let colorPrimaries = readTrimmedTag(tags.ColorPrimaries)
  if (!colorPrimaries && colorRepresentation) {
    if (nclxMatch) {
      colorPrimaries = nclxMatch[1]
    } else if (!/^\d+$/.test(colorRepresentation)) {
      colorPrimaries = colorRepresentation
    }
  }

  const transferCharacteristics = readTrimmedTag(tags.TransferCharacteristics) || nclxMatch?.[2] || ''
  const profileDescription = readTrimmedTag(tags.ProfileDescription ?? tags['ICC_Profile:ProfileDescription'])

  return {
    orientation,
    rotation,
    colorRepresentation,
    colorPrimaries,
    transferCharacteristics,
    hasIccProfile: profileDescription !== '',
  }
}

/** Reads orientation, rotation, color-space traits, and ICC presence in a single ExifTool call. */
export async function readImageTraits(input: string): Promise<ImageTraits> {
  const raw = await exiftool([
    '-j',
    '-n',
    '-Orientation',
    '-Rotation',
    '-ColorRepresentation',
    '-ColorPrimaries',
    '-TransferCharacteristics',
    '-ICC_Profile:ProfileDescription',
    input,
  ])
  const [tags = {}] = JSON.parse(raw) as Record<string, unknown>[]
  return parseImageTraits(tags)
}

/** Backwards-compatible orientation/rotation helper used until converter switches to readImageTraits. */
export async function readOrientation(input: string): Promise<{ orientation: number; rotation: number }> {
  const { orientation, rotation } = await readImageTraits(input)
  return { orientation, rotation }
}

/** Transfers EXIF/IPTC/XMP/ICC metadata, strips rotated stale thumbnails when requested, and verifies key tags. */
export async function transferMetadata(
  input: string,
  output: string,
  width: number,
  height: number,
  options?: TransferMetadataOptions
): Promise<string | undefined> {
  try {
    const args = [
      '-overwrite_original',
      '-TagsFromFile',
      input,
      '-EXIF:all',
      ...(options?.stripThumbnail ? ['-ThumbnailImage='] : []),
      '-IPTC:all',
      '-XMP:all',
      '-ICC_Profile',
      ...(options?.fallbackP3IccPath ? [`-ICC_Profile<=${options.fallbackP3IccPath}`] : []),
      '-Orientation#=1',
      '-XMP-tiff:Orientation#=1',
      `-ExifImageWidth=${width}`,
      `-ExifImageHeight=${height}`,
      output,
    ]
    await exiftool(args)
    const raw = await exiftool(['-j', '-n', ...verifyTags.map(t => `-${t}`), input, output])
    const [before = {}, after = {}] = JSON.parse(raw) as Record<string, unknown>[]
    const missing = verifyTags.filter(key => before[key] !== undefined && !areTagValuesEquivalent(key, before[key], after[key]))
    if (missing.length) return `Some metadata could not be preserved: ${missing.join(', ')}. Original kept.`
  } catch (error) {
    return `Photo converted, but metadata could not be fully verified. Original kept. ${(error as Error).message.slice(0, 200)}`
  }
}
