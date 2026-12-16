import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** A tiny JPEG-shaped buffer whose SOF0 header declares the given size. */
export function fakeJpeg(width: number, height: number): Buffer {
  const sof = Buffer.from([
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ])
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.from([0xff, 0xd9])])
}

/** Close a test server and every open connection it still has. */
function closeServer(server: Server, sockets: Set<import('node:net').Socket>): Promise<void> {
  return new Promise<void>((resolve) => {
    server.close(() => { resolve() })
    for (const socket of sockets) socket.destroy()
  })
}

export interface ControlRequest {
  op: string
  token?: string
  [key: string]: unknown
}

export type ControlHandler = (request: ControlRequest) => unknown | Promise<unknown>

export interface FakeBrain {
  readonly requests: ControlRequest[]
  close(): Promise<void>
}

function frameReply(reply: unknown): string {
  return JSON.stringify(reply) + '\n'
}

/** Write one reply line unless the client already went away (aborted calls). */
function reply(socket: import('node:net').Socket, reply: unknown): void {
  if (socket.destroyed) return
  try {
    socket.end(frameReply(reply), () => {})
  } catch {
    // The client closed first; nothing to deliver.
  }
}

/** Start a fake Freefall control server on a fresh unix socket under /tmp. */
export async function startUnixBrain(handler: ControlHandler): Promise<FakeBrain & { socketPath: string; dir: string }> {
  const dir = await mkdtemp(join('/tmp', 'ffb-'))
  const socketPath = join(dir, 'control.sock')
  const requests: ControlRequest[] = []
  const sockets = new Set<import('node:net').Socket>()
  const server: Server = createServer((socket) => {
    let buffer = ''
    sockets.add(socket)
    socket.on('close', () => { sockets.delete(socket) })
    socket.on('error', () => {})
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const request = JSON.parse(buffer.slice(0, newline)) as ControlRequest
      requests.push(request)
      void Promise.resolve(handler(request)).then(
        (result) => { reply(socket, result) },
        () => { reply(socket, { error: 'control request failed' }) },
      )
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => { resolve() })
  })
  return {
    socketPath,
    dir,
    requests,
    close: async () => {
      await closeServer(server, sockets)
      await rm(dir, { recursive: true, force: true })
    },
  }
}

/** Start a fake Windows-style loopback control server that enforces the token. */
export async function startTcpBrain(
  handler: ControlHandler,
  token: string,
): Promise<{ port: number; close: () => Promise<void>; requests: ControlRequest[] }> {
  const requests: ControlRequest[] = []
  const sockets = new Set<import('node:net').Socket>()
  const server: Server = createServer((socket) => {
    let buffer = ''
    sockets.add(socket)
    socket.on('close', () => { sockets.delete(socket) })
    socket.on('error', () => {})
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const request = JSON.parse(buffer.slice(0, newline)) as ControlRequest
      requests.push(request)
      if (request.token !== token) {
        reply(socket, { error: 'unauthorized' })
        return
      }
      void Promise.resolve(handler(request)).then(
        (result) => { reply(socket, result) },
        () => { reply(socket, { error: 'control request failed' }) },
      )
    })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no tcp address')
  return {
    port: address.port,
    requests,
    close: () => closeServer(server, sockets),
  }
}
