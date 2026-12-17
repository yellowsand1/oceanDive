import { afterEach, describe, expect, it } from 'vitest'
import { LlmProxy } from '../src/index.ts'

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

interface StreamCall {
  provider: string
  model: string
  system?: string
  maxTokens?: number
  temperature?: number
  signal?: AbortSignal
  messages: { role: string; content: readonly Record<string, unknown>[] }[]
}

function fakeLlm(chunks: unknown[], calls: StreamCall[]): { stream(options: StreamCall): AsyncIterable<unknown> } {
  return {
    stream(options) {
      calls.push(options)
      return (async function* () {
        for (const chunk of chunks) yield chunk
      })()
    },
  }
}

function post(proxy: LlmProxy, body: unknown, token: string | null = proxy.token ?? null): Promise<Response> {
  return fetch(`${proxy.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

interface SseEvent {
  choices?: { delta?: { content?: string }; finish_reason?: string | null }[]
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
  error?: { message: string }
}

function sseEvents(text: string): SseEvent[] {
  return text.split('\n')
    .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
    .map((line) => JSON.parse(line.slice(6)) as SseEvent)
}

async function startProxy(
  llm: unknown,
  attachments: unknown,
  provider = 'deepseek',
): Promise<LlmProxy> {
  const proxy = new LlmProxy({ provider, getLlm: () => llm, getAttachments: () => attachments })
  cleanups.push(() => proxy.stop())
  await proxy.start()
  return proxy
}

describe('LlmProxy', () => {
  it('streams ctx.llm text as OpenAI SSE and maps the planner request', async () => {
    const calls: StreamCall[] = []
    const llm = fakeLlm([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'reasoning-delta', index: 0, text: 'hidden' },
      { type: 'text-delta', index: 0, text: 'click 10 20\n' },
      { type: 'text-delta', index: 0, text: 'done "ok"' },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ], calls)
    const proxy = await startProxy(llm, undefined)
    expect(proxy.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/)
    expect(proxy.token).toMatch(/^[0-9a-f]{64}$/)

    const response = await post(proxy, {
      model: 'deepseek-flash',
      stream: true,
      max_tokens: 321,
      temperature: 0.2,
      messages: [
        { role: 'system', content: 'be careful' },
        { role: 'user', content: 'look at the window' },
        { role: 'assistant', content: 'previous plan' },
        { role: 'user', content: [{ type: 'text', text: 'next step' }] },
      ],
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const body = await response.text()
    expect(body.endsWith('data: [DONE]\n\n')).toBe(true)
    const events = sseEvents(body)
    expect(events.map((event) => event.choices?.[0]?.delta?.content).filter(Boolean).join(''))
      .toBe('click 10 20\ndone "ok"')
    expect(events.at(-2)?.choices?.[0]?.finish_reason).toBe('stop')
    expect(events.at(-1)?.usage).toEqual({ prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 })

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      provider: 'deepseek', model: 'deepseek-flash', system: 'be careful', maxTokens: 321, temperature: 0.2,
    })
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal)
    expect(calls[0]!.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user'])
    expect(calls[0]!.messages[0]!.content).toEqual([{ type: 'text', text: 'look at the window' }])
    expect(calls[0]!.messages[1]!.content).toEqual([{ type: 'text', text: 'previous plan' }])
    expect(calls[0]!.messages[1]!.source).toEqual({ kind: 'model', provider: 'deepseek', model: 'deepseek-flash' })
    expect(calls[0]!.messages[2]!.content).toEqual([{ type: 'text', text: 'next step' }])
    expect(calls[0]!.messages[2]!.source).toEqual({ kind: 'user' })
  })

  it('stores screen images through dsh attachments before calling ctx.llm', async () => {
    const calls: StreamCall[] = []
    const llm = fakeLlm([
      { type: 'text-delta', index: 0, text: 'done "ok"' },
      { type: 'finish', reason: { kind: 'stop' } },
    ], calls)
    const saved: Record<string, unknown>[] = []
    const reference = { attachmentId: 'att-1', mediaType: 'image/jpeg', bytes: 4, width: 1, height: 1 }
    const attachments = {
      saveImage: async (input: Record<string, unknown>) => {
        saved.push(input)
        return reference
      },
    }
    const proxy = await startProxy(llm, attachments)
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
    const response = await post(proxy, {
      model: 'deepseek-flash',
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpeg.toString('base64')}` } },
          { type: 'text', text: 'what is on screen?' },
        ],
      }],
    })
    expect(response.status).toBe(200)
    await response.text()
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({ mediaType: 'image/jpeg', name: 'oceandive-planner-1.jpg' })
    expect(Buffer.from(saved[0]!.data as Uint8Array)).toEqual(jpeg)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.messages[0]!.content).toEqual([
      { type: 'image', attachment: reference },
      { type: 'text', text: 'what is on screen?' },
    ])
  })

  it('fails clearly without attachments, llm, or valid auth and input', async () => {
    const calls: StreamCall[] = []
    const llm = fakeLlm([{ type: 'text-delta', index: 0, text: 'ok' }, { type: 'finish', reason: { kind: 'stop' } }], calls)
    const proxy = await startProxy(llm, undefined)
    const base = { model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }] }

    expect((await post(proxy, base, 'wrong-token')).status).toBe(401)
    expect((await post(proxy, base, null)).status).toBe(401)
    const wrongPath = await fetch(`${proxy.baseUrl}/other`, {
      method: 'POST', headers: { authorization: `Bearer ${proxy.token}` }, body: '{}',
    })
    expect(wrongPath.status).toBe(404)
    expect((await post(proxy, '{not json')).status).toBe(400)
    expect((await post(proxy, { ...base, max_tokens: 0 })).status).toBe(400)
    expect((await post(proxy, { ...base, max_tokens: 99999 })).status).toBe(400)
    expect((await post(proxy, { ...base, temperature: 3 })).status).toBe(400)
    expect((await post(proxy, { ...base, model: '' })).status).toBe(400)
    expect((await post(proxy, { ...base, messages: [] })).status).toBe(400)
    expect((await post(proxy, { ...base, messages: [{ role: 'assistant', content: 'only' }] })).status).toBe(400)
    expect((await post(proxy, { ...base, messages: [{ role: 'tool', content: 'no' }] })).status).toBe(400)

    const imageOnly = {
      model: 'deepseek-flash',
      messages: [{
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/2Q==' } }],
      }],
    }
    const noAttachments = await post(proxy, imageOnly)
    expect(noAttachments.status).toBe(503)
    expect((await noAttachments.json() as { error: { message: string } }).error.message).toMatch(/attachments service is unavailable/)
    expect((await post(proxy, {
      model: 'deepseek-flash',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.jpg' } }] }],
    })).status).toBe(400)
    expect(calls).toHaveLength(0)

    const noLlm = await startProxy(undefined, undefined)
    const unavailable = await post(noLlm, base)
    expect(unavailable.status).toBe(503)
    expect((await unavailable.json() as { error: { message: string } }).error.message).toMatch(/ctx\.llm service is unavailable/)
  })

  it('turns ctx.llm failures into an HTTP error or an SSE error event', async () => {
    const before = await startProxy({
      stream() {
        return (async function* () {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: 'model refused the request' } } }
        })()
      },
    }, undefined)
    const failed = await post(before, { model: 'm', messages: [{ role: 'user', content: 'hi' }] })
    expect(failed.status).toBe(502)
    expect((await failed.json() as { error: { message: string } }).error.message).toContain('model refused the request')

    const throwsSync = await startProxy({ stream() { throw new Error('adapter exploded') } }, undefined)
    const sync = await post(throwsSync, { model: 'm', messages: [{ role: 'user', content: 'hi' }] })
    expect(sync.status).toBe(502)
    expect((await sync.json() as { error: { message: string } }).error.message).toContain('adapter exploded')

    const after = await startProxy({
      stream() {
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: 'partial' }
          throw new Error('stream dropped')
        })()
      },
    }, undefined)
    const partial = await post(after, { model: 'm', messages: [{ role: 'user', content: 'hi' }] })
    expect(partial.status).toBe(200)
    const events = sseEvents(await partial.text())
    expect(events[0]?.choices?.[0]?.delta?.content).toBe('partial')
    expect(events.at(-1)?.error?.message).toContain('stream dropped')
  })
  it('rejects image requests when the resolved dsh model declares no image input', async () => {
    const calls: StreamCall[] = []
    const reference = { attachmentId: 'att-1', mediaType: 'image/jpeg', bytes: 4, width: 1, height: 1 }
    const attachments = { saveImage: async () => reference }
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
    const imageRequest = {
      model: 'text-only',
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpeg.toString('base64')}` } },
          { type: 'text', text: 'look' },
        ],
      }],
    }
    const baseStream = (): AsyncIterable<unknown> => (async function* () {
      for (const chunk of [{ type: 'text-delta', index: 0, text: 'ok' }, { type: 'finish', reason: { kind: 'stop' } }]) {
        yield chunk
      }
    })()
    const textOnly = await startProxy({
      resolveModelInfo: async () => ({ inputModalities: ['text'] }),
      stream(options: StreamCall) { calls.push(options); return baseStream() },
    }, attachments)
    const rejected = await post(textOnly, imageRequest)
    expect(rejected.status).toBe(400)
    expect((await rejected.json() as { error: { message: string } }).error.message).toMatch(/declares no image input/)
    expect(calls).toHaveLength(0)

    const vision = await startProxy({
      resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }),
      stream(options: StreamCall) { calls.push(options); return baseStream() },
    }, attachments)
    const accepted = await post(vision, imageRequest)
    expect(accepted.status).toBe(200)
    await accepted.text()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.messages[0]!.content[0]).toMatchObject({ type: 'image', attachment: reference })
  })
})
