import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const { linkMock, renameMock, copyFileMock, actualFs } = vi.hoisted(() => ({
  linkMock: vi.fn(),
  renameMock: vi.fn(),
  copyFileMock: vi.fn(),
  actualFs: {} as { rename?: any; copyFile?: any },
}))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  actualFs.rename = actual.rename
  actualFs.copyFile = actual.copyFile
  return { ...actual, link: linkMock, rename: renameMock, copyFile: copyFileMock }
})
import { commitOutput } from '../src/main/conversion/converter'

async function fixture() {
  const root = resolve('.test-output'); await mkdir(root, { recursive: true })
  const folder = await mkdtemp(join(root, 'cloud-output-'))
  const source = join(folder, 'temporary.jpg'), destination = join(folder, 'saved.jpg')
  await writeFile(source, 'verified JPEG bytes')
  return { folder, source, destination }
}
beforeEach(() => {
  linkMock.mockReset()
  linkMock.mockRejectedValue(Object.assign(new Error('Cloud filesystem does not support link'), { code: 'EISDIR' }))
  renameMock.mockReset()
  renameMock.mockImplementation((...args: any[]) => actualFs.rename(...args))
  copyFileMock.mockReset()
  copyFileMock.mockImplementation((...args: any[]) => actualFs.copyFile(...args))
})
describe('cloud filesystem output', () => {
  it('falls back from EISDIR to an exclusive byte-preserving copy', async () => {
    const { source, destination } = await fixture()
    expect(await commitOutput(source, destination, 'skip')).toBe(destination)
    expect(await readFile(destination)).toEqual(await readFile(source))
  })
  it('preserves an existing destination when skip is selected', async () => {
    const { source, destination } = await fixture(); await writeFile(destination, 'existing photo')
    expect(await commitOutput(source, destination, 'skip')).toBeNull()
    expect(await readFile(destination, 'utf8')).toBe('existing photo')
    expect(await readFile(source, 'utf8')).toBe('verified JPEG bytes')
  })
  it('keeps competing copies separate when cloud rename mode races', async () => {
    const { folder, source, destination } = await fixture(); const second = join(folder, 'second.jpg'); await writeFile(second, 'second photo')
    const outputs = await Promise.all([commitOutput(source, destination, 'rename'), commitOutput(second, destination, 'rename')])
    expect(new Set(outputs).size).toBe(2)
    expect(new Set(await Promise.all(outputs.map(file => readFile(file!, 'utf8'))))).toEqual(new Set(['verified JPEG bytes', 'second photo']))
  })
  it('does not treat a permission failure as unsupported hard links', async () => {
    const { source, destination } = await fixture()
    linkMock.mockRejectedValueOnce(Object.assign(new Error('Access denied'), { code: 'EACCES' }))
    await expect(commitOutput(source, destination, 'skip')).rejects.toMatchObject({ code: 'EACCES' })
    await expect(readFile(destination)).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('retries transient EBUSY on overwrite rename and succeeds', async () => {
    const { source, destination } = await fixture()
    await writeFile(destination, 'existing photo')
    renameMock
      .mockRejectedValueOnce(Object.assign(new Error('File busy'), { code: 'EBUSY' }))
      .mockRejectedValueOnce(Object.assign(new Error('File busy'), { code: 'EBUSY' }))
    expect(await commitOutput(source, destination, 'overwrite')).toBe(destination)
    expect(renameMock).toHaveBeenCalledTimes(3)
    expect(copyFileMock).not.toHaveBeenCalled()
    expect(await readFile(destination, 'utf8')).toBe('verified JPEG bytes')
  })
  it('falls back from EISDIR overwrite rename to copyFile cleanly', async () => {
    const { source, destination } = await fixture()
    await writeFile(destination, 'existing photo')
    renameMock.mockRejectedValueOnce(Object.assign(new Error('Cloud filesystem EISDIR'), { code: 'EISDIR' }))
    expect(await commitOutput(source, destination, 'overwrite')).toBe(destination)
    expect(renameMock).toHaveBeenCalledTimes(1)
    expect(copyFileMock).toHaveBeenCalledWith(source, destination)
    expect(await readFile(destination, 'utf8')).toBe('verified JPEG bytes')
  })
  it('falls back immediately from EXDEV overwrite rename to copyFile cleanly', async () => {
    const { source, destination } = await fixture()
    await writeFile(destination, 'existing photo')
    renameMock.mockRejectedValueOnce(Object.assign(new Error('Cross-device link'), { code: 'EXDEV' }))
    expect(await commitOutput(source, destination, 'overwrite')).toBe(destination)
    expect(renameMock).toHaveBeenCalledTimes(1)
    expect(copyFileMock).toHaveBeenCalledWith(source, destination)
    expect(await readFile(destination, 'utf8')).toBe('verified JPEG bytes')
  })
  it('falls back from persistent EBUSY lock on overwrite rename to copyFile', async () => {
    const { source, destination } = await fixture()
    await writeFile(destination, 'existing photo')
    renameMock.mockRejectedValue(Object.assign(new Error('File locked'), { code: 'EBUSY' }))
    expect(await commitOutput(source, destination, 'overwrite')).toBe(destination)
    expect(renameMock).toHaveBeenCalledTimes(4)
    expect(copyFileMock).toHaveBeenCalledWith(source, destination)
    expect(await readFile(destination, 'utf8')).toBe('verified JPEG bytes')
  })
  it('still rejects overwrite when both rename and fallback copyFile fail with EACCES', async () => {
    const { source, destination } = await fixture()
    renameMock.mockRejectedValue(Object.assign(new Error('Access denied'), { code: 'EACCES' }))
    copyFileMock.mockRejectedValueOnce(Object.assign(new Error('Access denied'), { code: 'EACCES' }))
    await expect(commitOutput(source, destination, 'overwrite')).rejects.toMatchObject({ code: 'EACCES' })
    await expect(readFile(destination)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
