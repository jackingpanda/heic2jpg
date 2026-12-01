import { parentPort } from 'node:worker_threads'
import { convertPhoto } from './converter'
import { closeExifTool } from './metadata'
import type { WorkerReply, WorkerRequest, WorkerShutdownRequest } from '../../shared/types'

const shutdown = () => {
  void closeExifTool()
}

function isShutdownRequest(message: WorkerRequest): message is WorkerShutdownRequest {
  return typeof message === 'object' && message !== null && 'type' in message && message.type === 'shutdown'
}

parentPort?.once('close', shutdown)
process.once('beforeExit', shutdown)
process.once('exit', shutdown)

let shuttingDown = false

parentPort?.on('message', async (message: WorkerRequest) => {
  if (isShutdownRequest(message)) {
    if (shuttingDown) return
    shuttingDown = true
    try {
      await closeExifTool()
    } finally {
      try { parentPort?.postMessage({ closed: true } satisfies WorkerReply) } catch {}
      try { parentPort?.close() } catch {}
    }
    return
  }
  if (shuttingDown) return
  try {
    const result = await convertPhoto(message, (stage, scratch) => parentPort?.postMessage({ stage, scratch } satisfies WorkerReply))
    parentPort?.postMessage({ result } satisfies WorkerReply)
  } catch (error) { parentPort?.postMessage({ error: (error as Error).message } satisfies WorkerReply) }
})
