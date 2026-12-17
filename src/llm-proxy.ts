/** Local OpenAI-compatible bridge from Freefall's planner to dsh's ctx.llm. @module oceanDive/llm-proxy */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import type { ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import {
  createAssistantMessage, createUserMessage, type GenerateOptions, type RequestMessage, type TokenUsage,
} from '@deepseek-ai/dsh-llm'

/** Largest OpenAI-compatible request body accepted (screen images are base64 in the body). */
const MAX_REQUEST_BYTES = 32 * 1024 * 1024
/** Largest single decoded screen image accepted. */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
/** Most images accepted in one planner request. */
const MAX_IMAGES = 16
/** Largest max_tokens value accepted from the planner. */
const MAX_OUTPUT_TOKENS = 8192

interface LlmStreamLike {
  stream(options: GenerateOptions): AsyncIterable<unknown>
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<unknown>
}

interface AttachmentsLike {
  saveImage(input: { data: Uint8Array; mediaType: ImageMediaType; name: string }): Promise<ImageAttachmentRef>
}

/** Options for {@link LlmProxy}. */
export interface LlmProxyOptions {
  /** Registered dsh `ctx.llm` provider route to call (for example `deepseek`). */
  provider: string
  /** Resolve the dsh LLM service (`ctx.get('llm')`). */
  getLlm: () => unknown
  /** Resolve the dsh attachment service (`ctx.get('attachments')`); needed to carry screen images. */
  getAttachments: () => unknown
}

class ProxyError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function sameSecret(presented: string, expected: string): boolean {
  const a = Buffer.from(presented)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safeMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.replace(/\s+/g, ' ').trim().slice(0, 400) || 'ctx.llm request failed'
}

function asLlm(value: unknown): LlmStreamLike | undefined {
  if (!isRecord(value) || typeof value.stream !== 'function') return undefined
  return value as unknown as LlmStreamLike
}

function asAttachments(value: unknown): AttachmentsLike | undefined {
  if (!isRecord(value) || typeof value.saveImage !== 'function') return undefined
  return value as unknown as AttachmentsLike
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.on('data', (chunk: Buffer | string) => {
      if (settled) return
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      total += bytes.length
      if (total > MAX_REQUEST_BYTES) {
        fail(new ProxyError(413, 'request body too large'))
        req.resume()
        return
      }
      chunks.push(bytes)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks))
    })
    req.on('aborted', () => { fail(new ProxyError(400, 'request aborted')) })
    req.on('error', (error) => { fail(new ProxyError(400, `request failed: ${safeMessage(error)}`)) })
  })
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent || res.destroyed) {
    if (!res.destroyed) res.end()
    return
  }
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function sendError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: { message, type: 'oceandive_llm_proxy' } })
}

interface ParsedImage {
  mediaType: ImageMediaType
  data: Buffer
  name: string
}

const DATA_URL = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/

function parseImageUrl(value: unknown, index: number): ParsedImage {
  const url = isRecord(value) ? value.url : undefined
  if (typeof url !== 'string') throw new ProxyError(400, 'image_url must carry a string url')
  const match = DATA_URL.exec(url)
  if (match === null) throw new ProxyError(400, 'image_url must be a base64 data URL of type image/jpeg, image/png, image/webp or image/gif')
  const mediaType = match[1] as ImageMediaType
  const encoded = match[2]!.replace(/\s+/g, '')
  if (encoded.length === 0 || encoded.length % 4 !== 0) throw new ProxyError(400, 'image_url base64 payload is malformed')
  const data = Buffer.from(encoded, 'base64')
  if (data.length === 0 || data.length > MAX_IMAGE_BYTES) throw new ProxyError(400, 'image is empty or too large')
  const extension = mediaType === 'image/jpeg' ? 'jpg' : mediaType.slice('image/'.length)
  return { mediaType, data, name: `oceandive-planner-${index + 1}.${extension}` }
}

function textFromContent(content: unknown, what: string): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) throw new ProxyError(400, `${what} content must be a string or an array`)
  const parts: string[] = []
  for (const part of content) {
    if (!isRecord(part) || part.type !== 'text' || typeof part.text !== 'string') {
      throw new ProxyError(400, `${what} content only supports text parts in the dsh LLM bridge`)
    }
    parts.push(part.text)
  }
  return parts.join('\n')
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function usagePayload(usage: TokenUsage): Record<string, number> {
  const prompt = (numberField(usage.inputTokens) ?? 0)
    + (numberField(usage.cacheReadTokens) ?? 0)
    + (numberField(usage.cacheWriteTokens) ?? 0)
  const completion = (numberField(usage.outputTokens) ?? 0) + (numberField(usage.reasoningTokens) ?? 0)
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
}

/**
 * Loopback-only OpenAI Chat Completions compatible server that forwards
 * Freefall planner calls (`runtime.provider: dsh:<model>`) to dsh's `ctx.llm`.
 * Requests and streamed responses stay on 127.0.0.1 behind a per-start random
 * bearer token. Screen images are stored through dsh's attachment service so
 * the chosen dsh model adapter can project them as usual.
 */
export class LlmProxy {
  readonly provider: string
  private readonly getLlm: LlmProxyOptions['getLlm']
  private readonly getAttachments: LlmProxyOptions['getAttachments']
  private server?: Server
  private starting?: Promise<void>
  private readonly sockets = new Set<Socket>()
  private baseUrlValue?: string
  private tokenValue?: string

  constructor(options: LlmProxyOptions) {
    this.provider = options.provider
    this.getLlm = options.getLlm
    this.getAttachments = options.getAttachments
  }

  /** Loopback base URL (`http://127.0.0.1:<port>/v1`) once started. */
  get baseUrl(): string | undefined {
    return this.baseUrlValue
  }

  /** Per-start bearer token the bundled runtime must present. */
  get token(): string | undefined {
    return this.tokenValue
  }

  /** Start listening (idempotent). */
  async start(): Promise<void> {
    if (this.server !== undefined) return
    if (this.starting !== undefined) return this.starting
    this.starting = this.listen().finally(() => { this.starting = undefined })
    return this.starting
  }

  private async listen(): Promise<void> {
    const token = randomBytes(32).toString('hex')
    const server = createServer((req, res) => { void this.onRequest(req, res, token) })
    server.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.on('close', () => { this.sockets.delete(socket) })
    })
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => { reject(error) }
        server.once('error', onError)
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', onError)
          resolve()
        })
      })
    } catch (error) {
      server.close()
      throw error
    }
    const address = server.address()
    if (address === null || typeof address === 'string') {
      server.close()
      throw new Error('dsh LLM bridge did not get a loopback port')
    }
    this.server = server
    this.tokenValue = token
    this.baseUrlValue = `http://127.0.0.1:${address.port}/v1`
  }

  private authorized(req: IncomingMessage, token: string): boolean {
    const header = req.headers.authorization
    return typeof header === 'string' && sameSecret(header, `Bearer ${token}`)
  }

  private async onRequest(req: IncomingMessage, res: ServerResponse, token: string): Promise<void> {
    try {
      if (!this.authorized(req, token)) {
        req.resume()
        sendError(res, 401, 'unauthorized')
        return
      }
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (req.method !== 'POST' || pathname !== '/v1/chat/completions') {
        req.resume()
        sendError(res, 404, 'only POST /v1/chat/completions is supported')
        return
      }
      let rawBody: Buffer
      try {
        rawBody = await readBody(req)
      } catch (error) {
        sendError(res, error instanceof ProxyError ? error.status : 400, safeMessage(error))
        return
      }
      let body: unknown
      try { body = JSON.parse(rawBody.toString('utf8')) } catch { throw new ProxyError(400, 'request body is not valid JSON') }
      const abort = new AbortController()
      res.on('close', () => { if (!res.writableEnded) abort.abort() })
      const options = await this.convertRequest(body, abort.signal)
      const llm = asLlm(this.getLlm())
      if (llm === undefined) throw new ProxyError(503, 'dsh ctx.llm service is unavailable')
      if (options.messages.some((message) => message.content.some((block) => block.type === 'image'))
        && typeof llm.resolveModelInfo === 'function') {
        try {
          const info = await llm.resolveModelInfo(this.provider, options.model, abort.signal)
          if (isRecord(info) && Array.isArray(info.inputModalities)
            && !info.inputModalities.includes('image')) {
            throw new ProxyError(
              400,
              `dsh model ${this.provider}/${options.model} declares no image input; select an image-capable planner model`,
            )
          }
        } catch (error) {
          if (error instanceof ProxyError) throw error
          if (abort.signal.aborted) return
          // Adapters without modality metadata fall through to ctx.llm's own validation.
        }
      }
      let iterable: AsyncIterable<unknown>
      try {
        iterable = llm.stream(options)
      } catch (error) {
        throw new ProxyError(502, `ctx.llm request failed: ${safeMessage(error)}`)
      }
      await this.relay(iterable, res, options.model, abort.signal)
    } catch (error) {
      if (res.destroyed) return
      const status = error instanceof ProxyError ? error.status : 500
      if (!res.headersSent) sendError(res, status, safeMessage(error))
      else {
        res.write(`data: ${JSON.stringify({ error: { message: safeMessage(error) } })}\n\n`)
        res.end('data: [DONE]\n\n')
      }
    }
  }

  private async convertRequest(body: unknown, signal: AbortSignal): Promise<GenerateOptions> {
    if (!isRecord(body)) throw new ProxyError(400, 'request body must be a JSON object')
    const model = body.model
    if (typeof model !== 'string' || model.trim() === '' || model.length > 200) {
      throw new ProxyError(400, 'model must be a non-empty string')
    }
    const messages = body.messages
    if (!Array.isArray(messages) || messages.length === 0 || messages.length > 256) {
      throw new ProxyError(400, 'messages must be a non-empty array')
    }
    const maxTokens = body.max_tokens === undefined ? 800 : body.max_tokens
    if (typeof maxTokens !== 'number' || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > MAX_OUTPUT_TOKENS) {
      throw new ProxyError(400, `max_tokens must be an integer in 1..${MAX_OUTPUT_TOKENS}`)
    }
    const temperature = body.temperature
    if (temperature !== undefined && (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
      throw new ProxyError(400, 'temperature must be a number in 0..2')
    }
    const systemParts: string[] = []
    const converted: RequestMessage[] = []
    let images = 0
    for (const rawMessage of messages) {
      if (!isRecord(rawMessage)) throw new ProxyError(400, 'each message must be an object')
      const role = rawMessage.role
      if (role === 'system') {
        const text = textFromContent(rawMessage.content, 'system')
        if (text !== '') systemParts.push(text)
        continue
      }
      if (role === 'assistant') {
        const text = textFromContent(rawMessage.content, 'assistant')
        if (text !== '') {
          converted.push(createAssistantMessage({
            content: [{ type: 'text', text }],
            source: { provider: this.provider, model },
          }))
        }
        continue
      }
      if (role !== 'user') throw new ProxyError(400, 'only system, user and assistant messages are supported')
      const content = rawMessage.content
      const blocks: ({ type: 'text'; text: string } | { type: 'image'; attachment: ImageAttachmentRef })[] = []
      if (typeof content === 'string') {
        blocks.push({ type: 'text', text: content })
      } else if (Array.isArray(content)) {
        let attachments: AttachmentsLike | undefined
        for (const part of content) {
          if (!isRecord(part)) throw new ProxyError(400, 'user content parts must be objects')
          if (part.type === 'text') {
            if (typeof part.text !== 'string') throw new ProxyError(400, 'text parts must carry a string')
            blocks.push({ type: 'text', text: part.text })
          } else if (part.type === 'image_url') {
            if (++images > MAX_IMAGES) throw new ProxyError(400, `at most ${MAX_IMAGES} images are accepted`)
            const image = parseImageUrl(part.image_url, images - 1)
            attachments ??= asAttachments(this.getAttachments())
            if (attachments === undefined) {
              throw new ProxyError(503, 'dsh attachments service is unavailable; cannot forward screen images to ctx.llm')
            }
            let attachment: ImageAttachmentRef
            try {
              attachment = await attachments.saveImage({ data: new Uint8Array(image.data), mediaType: image.mediaType, name: image.name })
            } catch (error) {
              throw new ProxyError(502, `saving a screen image for ctx.llm failed: ${safeMessage(error)}`)
            }
            blocks.push({ type: 'image', attachment })
          } else {
            throw new ProxyError(400, 'user content only supports text and image_url parts')
          }
        }
      } else {
        throw new ProxyError(400, 'user content must be a string or an array')
      }
      if (blocks.length === 0) throw new ProxyError(400, 'user messages must have content')
      converted.push(createUserMessage({ content: blocks, source: { kind: 'user' } }))
    }
    if (!converted.some((message) => message.role === 'user')) {
      throw new ProxyError(400, 'messages must include a user message')
    }
    return {
      provider: this.provider,
      model,
      messages: converted,
      ...(systemParts.length === 0 ? {} : { system: systemParts.join('\n\n') }),
      maxTokens,
      ...(temperature === undefined ? {} : { temperature }),
      signal,
    }
  }

  private async relay(
    iterable: AsyncIterable<unknown>,
    res: ServerResponse,
    model: string,
    signal: AbortSignal,
  ): Promise<void> {
    const id = `chatcmpl-${randomBytes(8).toString('hex')}`
    const created = Math.floor(Date.now() / 1000)
    let started = false
    let finishReason = 'stop'
    let usage: TokenUsage | undefined
    const start = (): void => {
      if (started) return
      started = true
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.flushHeaders?.()
    }
    const chunk = (delta: Record<string, unknown>, finish: string | null = null): string => (
      `data: ${JSON.stringify({
        id, object: 'chat.completion.chunk', created, model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`
    )
    for await (const raw of iterable) {
      if (signal.aborted) return
      if (!isRecord(raw)) continue
      if (raw.type === 'text-delta' && typeof raw.text === 'string') {
        if (raw.text === '') continue
        start()
        res.write(chunk({ content: raw.text }))
      } else if (raw.type === 'usage' && isRecord(raw.usage)) {
        usage = raw.usage as unknown as TokenUsage
      } else if (raw.type === 'finish') {
        const reason = isRecord(raw.reason) ? raw.reason : {}
        if (reason.kind === 'error' || reason.kind === 'aborted') {
          const failure = isRecord(reason.failure) && typeof reason.failure.message === 'string'
            ? reason.failure.message
            : 'ctx.llm stream failed'
          throw new ProxyError(502, failure)
        }
        finishReason = reason.kind === 'max-tokens' ? 'length' : 'stop'
      }
    }
    if (signal.aborted || res.destroyed) return
    start()
    res.write(chunk({}, finishReason))
    if (usage !== undefined) {
      res.write(`data: ${JSON.stringify({
        id, object: 'chat.completion.chunk', created, model, choices: [],
        usage: usagePayload(usage),
      })}\n\n`)
    }
    res.end('data: [DONE]\n\n')
  }

  /** Stop listening and close open connections (idempotent). */
  async stop(): Promise<void> {
    if (this.starting !== undefined) await this.starting.catch(() => {})
    const server = this.server
    this.server = undefined
    this.baseUrlValue = undefined
    this.tokenValue = undefined
    if (server !== undefined) {
      await new Promise<void>((resolve) => {
        server.close(() => { resolve() })
        for (const socket of this.sockets) socket.destroy()
        this.sockets.clear()
      })
    }
  }
}
