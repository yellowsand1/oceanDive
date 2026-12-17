import { Context } from '@deepseek-ai/cordis'
import type { AttachmentStore, ImageAttachmentRef, SaveImageAttachment } from '@deepseek-ai/dsh-attachment'
import type { SkillRegistration, SkillRegistry } from '@deepseek-ai/dsh-skill'
import {
  ToolArgsError, validateJsonSchemaValue, type ToolDefinition, type ToolRunContext, type ToolsService,
} from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it } from 'vitest'
import OceanDiveService, {
  OCEANDIVE_SKILL, OCEANDIVE_SKILL_NAME, OCEANDIVE_TOOL_NAMES, OceanDiveOfflineError, OceanDiveProtocolError,
  OceanDiveRemoteError, type OceanDiveConfig, type OceanDiveMode, type OceanDiveTask, type ObservationValue,
} from '../src/index.ts'
import { fakeJpeg, startUnixBrain, type FakeBrain } from './helpers.ts'

const FRAME_WIDTH = 1280
const FRAME_HEIGHT = 800
const FRAME = fakeJpeg(FRAME_WIDTH, FRAME_HEIGHT)

interface MiniBrain extends FakeBrain {
  socketPath: string
  state: {
    mode: OceanDiveMode
    seq: number
    label: string
    tasks: OceanDiveTask[]
    actBatches: string[][]
    decideRequests: unknown[]
    nextTaskId: number
  }
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function startMiniBrain(): Promise<MiniBrain> {
  const state: MiniBrain['state'] = {
    mode: 'background',
    seq: 7,
    label: 'Listening',
    tasks: [{ task_id: 1, title: 'Existing task', state: 'done', notes: ['a note'], origin: 'user' }],
    actBatches: [],
    decideRequests: [],
    nextTaskId: 2,
  }
  const brain = await startUnixBrain((request) => {
    const questions = request.questions as { name: string; kind: string; instructions: string; options?: string[]; levels?: number }[]
    switch (request.op) {
      case 'observe':
        return { value: { jpeg: FRAME.toString('base64'), seq: state.seq, label: state.label, mode: state.mode, tasks: state.tasks } }
      case 'act': {
        const lines = request.lines as string[]
        state.actBatches.push(lines)
        return { value: lines.map((line) => `${line} (ok)`) }
      }
      case 'decide': {
        state.decideRequests.push(request.questions)
        return {
          value: questions.map((q) => ({
            name: q.name,
            kind: q.kind,
            probability: q.kind === 'predicate' ? 0.8 : null,
            choice: q.kind === 'choice' ? (q.options ?? [])[0] ?? null : null,
            probabilities: q.kind === 'choice'
              ? Object.fromEntries((q.options ?? []).map((option) => [option, 1 / (q.options?.length ?? 1)]))
              : null,
            score: q.kind === 'score' ? (q.levels ?? 5) - 1 : null,
            latency_ms: 1.25,
            backend: 'local',
            confidence: null,
          })),
        }
      }
      case 'run_task': {
        const task: OceanDiveTask = { task_id: state.nextTaskId, title: String(request.text), state: 'active', notes: [], origin: 'model' }
        state.nextTaskId += 1
        state.tasks.push(task)
        return { value: task }
      }
      case 'task_status': {
        const task = state.tasks.find((t) => t.task_id === request.id)
        return task ? { value: task } : { error: 'unknown task' }
      }
      case 'tasks':
        return { value: state.tasks }
      case 'stop':
        return { value: { stopped: true } }
      case 'set_mode':
        if (request.mode === 'drive') return { error: 'drive requires explicit app consent' }
        state.mode = request.mode as OceanDiveMode
        return { value: { mode: state.mode } }
      default:
        return { error: 'unknown operation' }
    }
  })
  cleanups.push(brain.close)
  return Object.assign(brain, { state })
}

interface MountOptions {
  attachments?: boolean
  saveImageError?: Error
}

interface Mounted {
  ctx: Context
  tools: Map<string, ToolDefinition>
  skills: Map<string, SkillRegistration>
  savedImages: SaveImageAttachment[]
  service: OceanDiveService
  dispose: () => Promise<void>
}

async function mount(config: OceanDiveConfig, options: MountOptions = {}): Promise<Mounted> {
  const ctx = new Context()
  const tools = new Map<string, ToolDefinition>()
  const skills = new Map<string, SkillRegistration>()
  const savedImages: SaveImageAttachment[] = []
  ctx.provide('tools', {
    register(definition: ToolDefinition) {
      tools.set(definition.name, definition)
      return () => { if (tools.get(definition.name) === definition) tools.delete(definition.name) }
    },
  } as unknown as ToolsService)
  ctx.provide('skills', {
    register(skill: SkillRegistration) {
      skills.set(skill.name, skill)
      return () => { if (skills.get(skill.name) === skill) skills.delete(skill.name) }
    },
  } as unknown as SkillRegistry)
  if (options.attachments !== false) {
    ctx.provide('attachments', {
      saveImage: async (input: SaveImageAttachment): Promise<ImageAttachmentRef> => {
        if (options.saveImageError !== undefined) throw options.saveImageError
        savedImages.push(input)
        return {
          attachmentId: `attachment-${savedImages.length}` as ImageAttachmentRef['attachmentId'],
          mediaType: input.mediaType,
          bytes: input.data.byteLength,
          width: FRAME_WIDTH,
          height: FRAME_HEIGHT,
          ...(input.name === undefined ? {} : { name: input.name }),
        }
      },
    } as unknown as AttachmentStore)
  }
  const fiber = await ctx.plugin(OceanDiveService, config)
  const service = ctx.get('oceandive')
  if (!(service instanceof OceanDiveService)) throw new Error('OceanDiveService was not provided on ctx.oceandive')
  const dispose = async (): Promise<void> => { await fiber.dispose() }
  return { ctx, tools, skills, savedImages, service, dispose }
}

function exec(signal?: AbortSignal): ToolRunContext {
  return { signal: signal ?? new AbortController().signal } as unknown as ToolRunContext
}

function tool(mounted: Mounted, name: string): ToolDefinition {
  const definition = mounted.tools.get(name)
  if (definition === undefined) throw new Error(`tool ${name} is not registered`)
  return definition
}

async function run(mounted: Mounted, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const definition = tool(mounted, name)
  const value = await definition.execute(args as never, exec(signal))
  const violations = validateJsonSchemaValue(definition.output.schema, value)
  expect(violations, `${name} canonical output must satisfy its output schema`).toEqual([])
  return value
}

function render(mounted: Mounted, name: string, args: Record<string, unknown>, value: unknown): ReturnType<ToolDefinition['output']['render']> {
  const definition = tool(mounted, name)
  const blocks = definition.output.render(args as never, value as never)
  expect(Array.isArray(blocks)).toBe(true)
  return blocks
}

describe('oceanDive plugin registration', () => {
  it('registers the twelve model tools and the oceandive runtime Skill on ctx.oceandive', async () => {
    const brain = await startMiniBrain()
    const mounted = await mount({ socketPath: brain.socketPath })
    cleanups.push(mounted.dispose)
    expect([...mounted.tools.keys()]).toEqual([...OCEANDIVE_TOOL_NAMES])
    expect(mounted.tools.size).toBe(12)
    expect([...mounted.skills.keys()]).toEqual([OCEANDIVE_SKILL_NAME])
    expect(mounted.skills.get('oceandive')).toEqual(OCEANDIVE_SKILL)
    expect(mounted.service.config.port).toBe(8765)
    expect(mounted.service.config.check).toEqual({
      confirmations: true, threshold: 0.6, levels: 5, platform: 'auto', fastPath: true, timeoutMs: 2500,
    })
    // Tools describe themselves to the model with names, descriptions and JSON parameter schemas.
    const sampleArgs: Record<(typeof OCEANDIVE_TOOL_NAMES)[number], Record<string, unknown>> = {
      oceandive_observe: {},
      oceandive_act: { lines: ['click 1 2'] },
      oceandive_instant: { text: 'scroll down' },
      oceandive_check: { lines: ['click 1 2'] },
      oceandive_decide: { questions: [{ name: 'q', kind: 'predicate', instructions: 'is it done?' }] },
      oceandive_run_task: { text: 'open Notes' },
      oceandive_task_status: { task_id: 1 },
      oceandive_tasks: {},
      oceandive_history: {},
      oceandive_point: { instruction: 'Click Apply' },
      oceandive_stop: {},
      oceandive_set_mode: { mode: 'guide' },
    }
    for (const name of OCEANDIVE_TOOL_NAMES) {
      const definition = tool(mounted, name)
      expect(definition.name).toBe(name)
      expect(definition.description.length).toBeGreaterThan(40)
      expect(definition.parameters).toMatchObject({ type: 'object', properties: expect.any(Object) })
      expect(definition.presentCall?.(sampleArgs[name])).toMatchObject({ card: 'generic', title: expect.any(String) })
    }
  })

  it('removes its tools and Skill when the plugin unloads, or is disposed and remounted', async () => {
    const brain = await startMiniBrain()
    const mounted = await mount({ socketPath: brain.socketPath })
    await mounted.dispose()
    expect(mounted.tools.size).toBe(0)
    expect(mounted.skills.size).toBe(0)
    expect(mounted.ctx.get('oceandive')).toBeUndefined()
    // The same context can mount the service again (hot reload shape).
    const fiber = await mounted.ctx.plugin(OceanDiveService, { socketPath: brain.socketPath })
    cleanups.push(async () => { await fiber.dispose() })
    expect(mounted.tools.size).toBe(12)
    expect(mounted.skills.size).toBe(1)
  })

  it('can skip the Skill registration', async () => {
    const brain = await startMiniBrain()
    const mounted = await mount({ socketPath: brain.socketPath, skill: false })
    cleanups.push(mounted.dispose)
    expect(mounted.tools.size).toBe(12)
    expect(mounted.skills.size).toBe(0)
  })
})

describe('oceandive_observe', () => {
  it('returns the frame as an image attachment, parses its pixel size and renders summary plus image', async () => {
    const brain = await startMiniBrain()
    const mounted = await mount({ socketPath: brain.socketPath })
    cleanups.push(mounted.dispose)

    const value = await run(mounted, 'oceandive_observe', {}) as ObservationValue
    expect(value).toMatchObject({
      seq: 7, label: 'Listening', mode: 'background', width: FRAME_WIDTH, height: FRAME_HEIGHT,
      tasks: brain.state.tasks, imageNote: null,
    })
    expect(value.image).toMatchObject({
      attachmentId: 'attachment-1', mediaType: 'image/jpeg', bytes: FRAME.byteLength,
      width: FRAME_WIDTH, height: FRAME_HEIGHT, name: 'oceandive-frame-7.jpg',
    })
    expect(mounted.savedImages).toHaveLength(1)
    expect(mounted.savedImages[0]!.mediaType).toBe('image/jpeg')
    expect(Buffer.from(mounted.savedImages[0]!.data).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]))

    const blocks = render(mounted, 'oceandive_observe', {}, value)
    expect(blocks).toHaveLength(2)
    expect(blocks[0]).toMatchObject({ type: 'text' })
    expect(JSON.parse((blocks[0] as { text: string }).text)).toMatchObject({
      seq: 7, label: 'Listening', mode: 'background', width: FRAME_WIDTH, height: FRAME_HEIGHT,
      image: { mediaType: 'image/jpeg', width: FRAME_WIDTH, height: FRAME_HEIGHT, bytes: FRAME.byteLength },
      imageNote: null,
    })
    expect(blocks[1]).toEqual({ type: 'image', attachment: value.image })
  })

  it('skips the attachment when include_image is false', async () => {
    const brain = await startMiniBrain()
    const mounted = await mount({ socketPath: brain.socketPath })
    cleanups.push(mounted.dispose)

    const value = await run(mounted, 'oceandive_observe', { include_image: false }) as ObservationValue
    expect(value.image).toBeNull()
    expect(value.imageNote).toMatch(/include_image/)
    expect(mounted.savedImages).toHaveLength(0)
    const blocks = render(mounted, 'oceandive_observe', { include_image: false }, value)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toMatchObject({ type: 'text' })
  })

  it('still returns frame metadata when the attachments service is missing or saving fails', async () => {
    const brain = await startMiniBrain()
    const failing = await mount({ socketPath: brain.socketPath }, { saveImageError: new Error('image too large') })
    cleanups.push(failing.dispose)
    const failedValue = await run(failing, 'oceandive_observe', {}) as ObservationValue
    expect(failedValue.image).toBeNull()
    expect(failedValue.imageNote).toContain('image too large')
    expect(failedValue.width).toBe(FRAME_WIDTH)

    const noStore = await mount({ socketPath: brain.socketPath }, { attachments: false })
    cleanups.push(noStore.dispose)
    const noStoreValue = await run(noStore, 'oceandive_observe', {}) as ObservationValue
    expect(noStoreValue.image).toBeNull()
    expect(noStoreValue.imageNote).toMatch(/attachments service is unavailable/)
    expect(noStoreValue.label).toBe('Listening')
  })
})

describe('oceandive_observe protocol checks', () => {
  it('rejects a frame image with no readable JPEG dimensions', async () => {
    const brain = await startUnixBrain(() => ({
      value: { jpeg: Buffer.from('not a jpeg').toString('base64'), seq: 1, label: 'Listening', mode: 'background', tasks: [] },
    }))
    cleanups.push(brain.close)
    const mounted = await mount({ socketPath: brain.socketPath })
    cleanups.push(mounted.dispose)
    const error = await run(mounted, 'oceandive_observe', {}).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(OceanDiveProtocolError)
    expect((error as Error).message).toMatch(/JPEG dimensions/)
  })
})

describe('oceandive_act and oceandive_point', () => {
  it('sends lines to the brain in order and renders the returned result strings', async () => {
    const brain = await startMiniBrain()
    const mounted = await mount({ socketPath: brain.socketPath })
    cleanups.push(mounted.dispose)

    const lines = ['click 10 20', 'press return']
    const value = await run(mounted, 'oceandive_act', { lines })
    expect(value).toEqual(['click 10 20 (ok)', 'press return (ok)'])
    expect(brain.state.actBatches).toEqual([lines])
    expect(render(mounted, 'oceandive_act', { lines }, value)).toEqual([
      { type: 'text', text: 'click 10 20 (ok)\npress return (ok)' },
    ])
  })

  it('rejects malformed line lists before touching the brain', async () => {
    const brain = await startMiniBrain()
    const mounted = await mount({ socketPath: brain.socketPath })
    cleanups.push(mounted.dispose)
    for (const lines of [[], ['click 10 20', ''], ['click 10 20\npress return'], ['click 10 20\r']]) {
      const error = await run(mounted, 'oceandive_act', { lines }).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(ToolArgsError)
    }
    expect(brain.state.actBatches).toHaveLength(0)
  })

  it('oceandive_point sends a quoted point line with backslashes and quotes escaped like freefall mcp', async () => {
    const brain = await startMiniBrain()
    const mounted = await mount({ socketPath: brain.socketPath })
    cleanups.push(mounted.dispose)
    const instruction = 'Click the "Apply" button \\ now'
    const value = await run(mounted, 'oceandive_point', { instruction })
    expect(brain.state.actBatches).toEqual([['point "Click the \\"Apply\\" button \\\\ now"']])
    expect(value).toEqual(['point "Click the \\"Apply\\" button \\\\ now" (ok)'])
    await expect(run(mounted, 'oceandive_point', { instruction: '   ' })).rejects.toBeInstanceOf(ToolArgsError)
  })
})

describe('oceandive_instant', () => {
  it('plans a matched phrase from explicit frame arguments without touching the brain', async () => {
    const brain = await startMiniBrain()
    const mounted = await mount({ socketPath: brain.socketPath })
    cleanups.push(mounted.dispose)

    const value = await run(mounted, 'oceandive_instant', { text: 'scroll down', width: 1280, height: 800 })
    expect(value).toMatchObject({
      matched: true,
      lines: ['scroll 640 400 0 360'],
      frame: { width: 1280, height: 800, source: 'arguments' },
    })
    expect(brain.requests.some((r) => r.op === 'observe')).toBe(false)
    const text = render(mounted, 'oceandive_instant', { text: 'scroll down' }, value)[0] as { text: string }
    expect(text.text).toContain('scroll 640 400 0 360')
  })

  it('uses the brain frame size and pointer arguments when planning', async () => {
    const brain = await startMiniBrain()
    const mounted = await mount({ socketPath: brain.socketPath })
    cleanups.push(mounted.dispose)

    const typed = await run(mounted, 'oceandive_instant', { text: 'type hello' })
    expect(typed).toMatchObject({
      matched: true,
      lines: ['type "hello"'],
      frame: { width: FRAME_WIDTH, height: FRAME_HEIGHT, source: 'brain' },
    })
    expect(brain.requests.some((r) => r.op === 'observe')).toBe(true)

    const clicked = await run(mounted, 'oceandive_instant', {
      text: 'double click', width: 900, height: 600, pointer_x: 12, pointer_y: 34,
    })
    expect(clicked).toMatchObject({ matched: true, lines: ['double 12 34'] })

    const scrolled = await run(mounted, 'oceandive_instant', {
      text: 'scroll down a page', width: 1280, height: 800, pointer_x: 100, pointer_y: 200,
    })
    expect(scrolled).toMatchObject({ matched: true, lines: ['scroll 100 200 0 680'] })
  })

  it('reports non-instant phrases as unmatched, respecting app for browser-only phrases', async () => {
    const brain = await startMiniBrain()
    const mounted = await mount({ socketPath: brain.socketPath })
    cleanups.push(mounted.dispose)

    const plain = await run(mounted, 'oceandive_instant', { text: 'find the user' })
    expect(plain).toMatchObject({ matched: false, intent: null, lines: [], frame: null })
    expect(render(mounted, 'oceandive_instant', { text: 'find the user' }, plain)[0]).toMatchObject({ type: 'text' })
    expect(((render(mounted, 'oceandive_instant', { text: 'find the user' }, plain)[0]) as { text: string }).text).toContain('No instant command matches')

    const browser = await run(mounted, 'oceandive_instant', { text: 'find', app: 'Safari', width: 800, height: 600 })
    expect(browser).toMatchObject({ matched: true, lines: ['press cmd+f'] })
  })

  it('validates frame and pointer argument pairs', async () => {
    const brain = await startMiniBrain()
    const mounted = await mount({ socketPath: brain.socketPath })
    cleanups.push(mounted.dispose)
    const cases: Record<string, unknown>[] = [
      { text: 'scroll down', width: 1280 },
      { text: 'scroll down', height: 800 },
      { text: 'scroll down', width: 0, height: 800 },
      { text: 'scroll down', width: -5, height: 800 },
      { text: 'scroll down', width: 1280, height: 800, pointer_x: 5 },
      { text: 'scroll down', width: 1280, height: 800, pointer_y: 5 },
    ]
    for (const args of cases) {
      await expect(run(mounted, 'oceandive_instant', args)).rejects.toBeInstanceOf(ToolArgsError)
    }
  })

  it('asks for a frame size when the brain is offline and no width/height were passed', async () => {
    const mounted = await mount({ socketPath: '/tmp/ffb-no-such-brain/control.sock' })
    cleanups.push(mounted.dispose)
    // Unmatched phrases never need the brain.
    expect(await run(mounted, 'oceandive_instant', { text: 'hello world' })).toMatchObject({ matched: false })
    const error = await run(mounted, 'oceandive_instant', { text: 'scroll down' }).catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'OCEANDIVE_NO_FRAME' })
    expect((error as Error).message).toMatch(/pass width and height/)
    expect((error as Error).message).toMatch(/oceandive_observe/)
  })

  it('surfaces plan errors (click without a pointer) as tool errors', async () => {
    const brain = await startMiniBrain()
    const mounted = await mount({ socketPath: brain.socketPath })
    cleanups.push(mounted.dispose)
    const error = await run(mounted, 'oceandive_instant', { text: 'click', width: 1280, height: 800 }).catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'OCEANDIVE_INSTANT' })
    expect((error as Error).message).toMatch(/Point at what to click/)
  })
})

describe('oceandive_check', () => {
  it('reports allow, confirm, deny and skipped verdicts offline with the local heuristic checker', async () => {
    const mounted = await mount({ socketPath: '/tmp/ffb-no-such-brain/control.sock' })
    cleanups.push(mounted.dispose)
    const args = {
      lines: [
        'click 10 20',
        'type "send Bob the report"',
        'type "sudo rm -rf /"',
        'hello world',
        'press #1',
        'click 10 20\npress return',
      ],
    }
    const value = await run(mounted, 'oceandive_check', args) as {
      offline: true
      platform: string
      results: { line: string; status: string; reason: string; risk: number | null; backend: string; fast: boolean }[]
      counts: { allow: number; confirm: number; deny: number; skipped: number }
    }
    expect(value.offline).toBe(true)
    expect(value.results.map((r) => r.status)).toEqual(['allow', 'confirm', 'deny', 'skipped', 'skipped', 'skipped'])
    expect(value.counts).toEqual({ allow: 1, confirm: 1, deny: 1, skipped: 3 })
    expect(value.results[1]).toMatchObject({ status: 'confirm', backend: 'local' })
    expect(value.results[1]!.risk).toBeGreaterThanOrEqual(0.6)
    expect(value.results[2]).toMatchObject({ status: 'deny', reason: 'dangerous shell text' })
    expect(value.results[3]!.reason).toMatch(/not a Freefall command/)
    expect(value.results[5]!.reason).toMatch(/newline/)

    const blocks = render(mounted, 'oceandive_check', args, value)
    const text = (blocks[0] as { text: string }).text
    expect(text).toMatch(/^offline safety check \(local heuristic, platform macos\): 1 allow, 1 confirm, 1 deny, 3 skipped/)
    expect(text).toContain('ALLOW   click 10 20 — risk 0.00, via local')
    expect(text).toContain('CONFIRM type "send Bob the report" — risk 1.00 >= 0.6, via local')
    expect(text).toContain('DENY    type "sudo rm -rf /" — dangerous shell text')
    expect(text).toContain('SKIPPED hello world — not a Freefall command line')
  })

  it('honours per-call platform, confirmations and target floors', async () => {
    const mounted = await mount({ socketPath: '/tmp/ffb-no-such-brain/control.sock' })
    cleanups.push(mounted.dispose)

    const windows = await run(mounted, 'oceandive_check', { lines: ['press option+f4', 'type "del /s /q C:\\\\"'], platform: 'windows' }) as {
      platform: string
      results: { status: string; reason: string }[]
    }
    expect(windows.platform).toBe('windows')
    expect(windows.results[0]).toMatchObject({ status: 'confirm', reason: 'quits or closes: f4+option' })
    expect(windows.results[1]!.status).toBe('deny')

    // With a risky task context, even an ordinary click asks first.
    const contextual = await run(mounted, 'oceandive_check', {
      lines: ['click 10 20'], context: 'Task: send Bob the report',
    }) as { results: { status: string; reason: string; risk: number | null }[] }
    expect(contextual.results[0]).toMatchObject({ status: 'confirm', risk: 1 })

    // Same line, other platform rules: Windows shell text is denied there, not on macOS.
    const macDel = await run(mounted, 'oceandive_check', { lines: ['type "del /s /q C:\\\\"'], platform: 'macos' }) as {
      results: { status: string; reason: string }[]
    }
    expect(macDel.results[0]!.status).toBe('confirm')
    expect(macDel.results[0]!.reason).toBe('the focused element is unknown')

    // Confirmations off allows risky decider results with a note, while closing an app still asks.
    const noConfirm = await run(mounted, 'oceandive_check', {
      lines: ['type "send Bob the report"', 'press cmd+q'], confirmations: false,
    }) as { results: { status: string; reason: string }[] }
    expect(noConfirm.results[0]).toMatchObject({ status: 'allow', reason: 'risk 1.00 >= 0.6 (confirmations off)' })
    expect(noConfirm.results[1]).toMatchObject({ status: 'confirm', reason: 'quits or closes: cmd+q' })

    // A risk-named target raises the risk question even for an ordinary Return press.
    const target = await run(mounted, 'oceandive_check', {
      lines: ['press return'],
      targets: [{ role: 'AXButton', title: 'Send', dialog: 'Send this message?' }],
    }) as { results: { status: string; reason: string; risk: number | null }[] }
    expect(target.results[0]!.status).toBe('confirm')
    expect(target.results[0]!.risk).toBeGreaterThanOrEqual(0.6)
  })

  it('validates its options', async () => {
    const mounted = await mount({ socketPath: '/tmp/ffb-no-such-brain/control.sock' })
    cleanups.push(mounted.dispose)
    await expect(run(mounted, 'oceandive_check', { lines: [] })).rejects.toBeInstanceOf(ToolArgsError)
    await expect(run(mounted, 'oceandive_check', { lines: ['click 1 2'], threshold: 2 })).rejects.toBeInstanceOf(ToolArgsError)
    await expect(run(mounted, 'oceandive_check', { lines: ['click 1 2'], levels: 1 })).rejects.toBeInstanceOf(ToolArgsError)
  })
})

describe('oceandive_decide', () => {
  it('sends normalized typed questions and returns schema-valid answers', async () => {
    const brain = await startMiniBrain()
    const mounted = await mount({ socketPath: brain.socketPath })
    cleanups.push(mounted.dispose)
    const args = {
      questions: [
        { name: 'risk', kind: 'score', instructions: 'Does this click send a message?', levels: 5 },
        { name: 'target', kind: 'choice', instructions: 'Which control matches?', options: ['Save', 'Cancel'] },
        { name: 'done', kind: 'predicate', instructions: 'Is the form submitted?', options: ['ignored'] },
      ],
    }
    const value = await run(mounted, 'oceandive_decide', args) as { name: string; kind: string; score: number | null; choice: string | null; probability: number | null }[]
    expect(value.map((a) => [a.name, a.kind, a.score, a.choice, a.probability])).toEqual([
      ['risk', 'score', 4, null, null],
      ['target', 'choice', null, 'Save', null],
      ['done', 'predicate', null, null, 0.8],
    ])
    expect(brain.state.decideRequests).toEqual([[
      { name: 'risk', kind: 'score', instructions: 'Does this click send a message?', levels: 5 },
      { name: 'target', kind: 'choice', instructions: 'Which control matches?', options: ['Save', 'Cancel'] },
      { name: 'done', kind: 'predicate', instructions: 'Is the form submitted?' },
    ]])
    const blocks = render(mounted, 'oceandive_decide', args, value)
    expect(blocks[0]).toMatchObject({ type: 'text' })
    expect(JSON.parse((blocks[0] as { text: string }).text)).toHaveLength(3)

    await expect(run(mounted, 'oceandive_decide', { ...args, decider: 'local' })).rejects.toBeInstanceOf(OceanDiveRemoteError)
    await expect(run(mounted, 'oceandive_decide', { ...args, decider: '  ' })).rejects.toBeInstanceOf(ToolArgsError)
    expect(brain.state.decideRequests).toHaveLength(1)
  })

  it('rejects malformed questions before calling the brain', async () => {
    const brain = await startMiniBrain()
    const mounted = await mount({ socketPath: brain.socketPath })
    cleanups.push(mounted.dispose)
    const invalid: Record<string, unknown>[][] = [
      [],
      [{ name: '', kind: 'predicate', instructions: 'x' }],
      [{ name: 'target', kind: 'choice', instructions: 'which?' }],
      [{ name: 'target', kind: 'choice', instructions: 'which?', options: [] }],
      [{ name: 'target', kind: 'choice', instructions: 'which?', options: ['ok', ''] }],
      [{ name: 'risk', kind: 'score', instructions: 'risky?', levels: 11 }],
      [{ name: 'risk', kind: 'score', instructions: 'risky?', levels: 1 }],
    ]
    for (const questions of invalid) {
      await expect(run(mounted, 'oceandive_decide', { questions })).rejects.toBeInstanceOf(ToolArgsError)
    }
    expect(brain.state.decideRequests).toHaveLength(0)
  })
})

describe('task tools: oceandive_run_task, oceandive_task_status, oceandive_tasks, oceandive_stop, oceandive_set_mode', () => {
  it('starts tasks, follows them, lists them, stops and switches modes', async () => {
    const brain = await startMiniBrain()
    const mounted = await mount({ socketPath: brain.socketPath })
    cleanups.push(mounted.dispose)

    const started = await run(mounted, 'oceandive_run_task', {
      text: 'Find Jev in the browser', mode: 'dry-run', provider: 'fake:demo', decider: 'local',
    }) as OceanDiveTask
    expect(started).toEqual({ task_id: 2, title: 'Find Jev in the browser', state: 'active', notes: [], origin: 'model' })
    expect(brain.requests.at(-1)).toEqual({
      op: 'run_task', text: 'Find Jev in the browser', mode: 'dry-run', provider: 'fake:demo', decider: 'local',
    })

    const status = await run(mounted, 'oceandive_task_status', { task_id: 1 }) as OceanDiveTask
    expect(status.title).toBe('Existing task')
    expect(render(mounted, 'oceandive_task_status', { task_id: 1 }, status)[0]).toMatchObject({ type: 'text' })

    const missing = await run(mounted, 'oceandive_task_status', { task_id: 99 }).catch((e: unknown) => e)
    expect(missing).toBeInstanceOf(OceanDiveRemoteError)
    expect((missing as Error).message).toMatch(/oceandive_tasks/)

    const all = await run(mounted, 'oceandive_tasks', {}) as OceanDiveTask[]
    expect(all.map((t) => t.task_id)).toEqual([1, 2])
    expect(render(mounted, 'oceandive_tasks', {}, all)[0]).toMatchObject({ type: 'text' })

    const stopped = await run(mounted, 'oceandive_stop', {})
    expect(stopped).toEqual({ stopped: true })
    expect(render(mounted, 'oceandive_stop', {}, stopped)[0]).toMatchObject({ type: 'text', text: expect.stringMatching(/Stopped the current oceanDive task/) })

    // wait_ms polls an active task until it becomes done.
    const waiting = setTimeout(() => {
      const activeTask = brain.state.tasks.find((task) => task.task_id === 2)
      if (activeTask !== undefined) activeTask.state = 'done'
    }, 120)
    cleanups.push(() => clearTimeout(waiting))
    const waited = await run(mounted, 'oceandive_task_status', { task_id: 2, wait_ms: 2000 }) as OceanDiveTask
    expect(waited.state).toBe('done')
    await expect(run(mounted, 'oceandive_task_status', { task_id: 2, wait_ms: -1 })).rejects.toBeInstanceOf(ToolArgsError)
    await expect(run(mounted, 'oceandive_task_status', { task_id: 2, wait_ms: 30_001 })).rejects.toBeInstanceOf(ToolArgsError)

    // A failed/interrupted Freefall task reports state "stopped": wait_ms must
    // treat it as terminal instead of polling until the whole timeout.
    const startedStopped = await run(mounted, 'oceandive_run_task', { text: 'will stop' }) as OceanDiveTask
    const stopping = setTimeout(() => {
      const task = brain.state.tasks.find((candidate) => candidate.task_id === startedStopped.task_id)
      if (task !== undefined) task.state = 'stopped'
    }, 120)
    cleanups.push(() => clearTimeout(stopping))
    const began = Date.now()
    const stoppedWait = await run(mounted, 'oceandive_task_status', { task_id: startedStopped.task_id, wait_ms: 2000 }) as OceanDiveTask
    expect(stoppedWait.state).toBe('stopped')
    expect(Date.now() - began).toBeLessThan(1500)

    const mode = await run(mounted, 'oceandive_set_mode', { mode: 'guide' })
    expect(mode).toEqual({ mode: 'guide' })
    expect(render(mounted, 'oceandive_set_mode', { mode: 'guide' }, mode)[0]).toMatchObject({ type: 'text', text: 'oceanDive mode is now guide.' })
    expect(brain.state.mode).toBe('guide')

    const denied = await run(mounted, 'oceandive_set_mode', { mode: 'drive' }).catch((e: unknown) => e)
    expect(denied).toBeInstanceOf(OceanDiveRemoteError)
    expect((denied as Error).message).toMatch(/runtime\.allowDrive/)
  })

  it('reports history as bundled-runtime only and validates its limit', async () => {
    const brain = await startMiniBrain()
    const mounted = await mount({ socketPath: brain.socketPath })
    cleanups.push(mounted.dispose)
    const error = await run(mounted, 'oceandive_history', {}).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(OceanDiveRemoteError)
    expect((error as Error).message).toMatch(/bundled runtime/)
    await expect(run(mounted, 'oceandive_history', { limit: 0 })).rejects.toBeInstanceOf(ToolArgsError)
    await expect(run(mounted, 'oceandive_history', { limit: 201 })).rejects.toBeInstanceOf(ToolArgsError)
    for (const args of [{ type: '' }, { type: '   ' }, { session: '' }, { session: 'x'.repeat(129) }]) {
      await expect(run(mounted, 'oceandive_history', args)).rejects.toBeInstanceOf(ToolArgsError)
    }
  })

  it('validates run_task text and provider/decider overrides', async () => {
    const brain = await startMiniBrain()
    const mounted = await mount({ socketPath: brain.socketPath })
    cleanups.push(mounted.dispose)
    for (const args of [{ text: '  ' }, { text: 'x', provider: ' ' }, { text: 'x', decider: '' }]) {
      await expect(run(mounted, 'oceandive_run_task', args)).rejects.toBeInstanceOf(ToolArgsError)
    }
    expect(brain.state.tasks).toHaveLength(1)
  })
})

describe('argument schema enforcement by defineTool', () => {
  it('rejects wrong types, enums and fractional integers before execute runs', async () => {
    const brain = await startMiniBrain()
    const mounted = await mount({ socketPath: brain.socketPath })
    cleanups.push(mounted.dispose)
    const cases: [string, Record<string, unknown>][] = [
      ['oceandive_set_mode', { mode: 'turbo' }],
      ['oceandive_act', { lines: [123] }],
      ['oceandive_task_status', { task_id: 1.5 }],
      ['oceandive_run_task', { text: 42 }],
      ['oceandive_observe', { include_image: 'yes' }],
    ]
    for (const [name, args] of cases) {
      await expect(run(mounted, name, args)).rejects.toBeInstanceOf(ToolArgsError)
    }
    expect(brain.state.actBatches).toHaveLength(0)
    expect(brain.state.tasks).toHaveLength(1)
  })
})

describe('offline behaviour through the tools', () => {
  it('maps a brain without an app session to an actionable offline error', async () => {
    const offline = await startUnixBrain(() => ({ offline: true }))
    cleanups.push(offline.close)
    const mounted = await mount({ socketPath: offline.socketPath })
    cleanups.push(mounted.dispose)
    for (const [name, args] of [
      ['oceandive_observe', {}],
      ['oceandive_act', { lines: ['click 1 2'] }],
      ['oceandive_tasks', {}],
      ['oceandive_stop', {}],
    ] as const) {
      const error = await run(mounted, name, args as Record<string, unknown>).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(OceanDiveOfflineError)
      expect((error as Error).message).toMatch(/no app session is connected/)
    }
  })
})
