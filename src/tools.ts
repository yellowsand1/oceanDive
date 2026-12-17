/** The model-facing oceanDive tools. @module oceanDive/tools */

import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolArgsError, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ToolApprovalContext } from './confirm.ts'
import type { ResolvedOceanDiveConfig } from './config.ts'
import type { HistoryFilter, HistoryResult } from './history.ts'
import type { OceanDiveTask, DecisionAnswer, DecisionQuestion, OceanDiveMode, QuestionKind } from './protocol.ts'
import type { InstantParams, InstantResult, CheckParams, CheckResult } from './operations.ts'
import type { ElementInfo } from './core/commands.ts'

/** Canonical value of `oceandive_observe`. */
export interface ObservationValue {
  seq: number
  label: string
  mode: string
  /** Width of the frame in screenshot pixels: the coordinate space `oceandive_act` expects. */
  width: number
  height: number
  tasks: OceanDiveTask[]
  /** Saved frame image, or null when skipped or unavailable. */
  image: ImageAttachmentRef | null
  /** Why `image` is null, or null when the image was attached. */
  imageNote: string | null
}

/** The service surface the tools call. Implemented by `OceanDiveService`. */
export interface OceanDiveToolsHost {
  readonly config: ResolvedOceanDiveConfig
  observe(options: { includeImage: boolean; signal?: AbortSignal }): Promise<ObservationValue>
  act(lines: string[], signal?: AbortSignal, approval?: ToolApprovalContext): Promise<string[]>
  instant(params: InstantParams): Promise<InstantResult>
  check(params: CheckParams): Promise<CheckResult>
  decide(questions: DecisionQuestion[], signal?: AbortSignal, decider?: string): Promise<DecisionAnswer[]>
  runTask(args: { text: string; mode?: OceanDiveMode | null; provider?: string | null; decider?: string | null }, signal?: AbortSignal, approval?: ToolApprovalContext): Promise<OceanDiveTask>
  taskStatus(id: number, signal?: AbortSignal, waitMs?: number): Promise<OceanDiveTask>
  tasks(signal?: AbortSignal): Promise<OceanDiveTask[]>
  history(limit?: number, filter?: HistoryFilter): Promise<HistoryResult>
  point(instruction: string, signal?: AbortSignal, approval?: ToolApprovalContext): Promise<string[]>
  stop(signal?: AbortSignal): Promise<{ stopped: true }>
  setMode(mode: OceanDiveMode, signal?: AbortSignal): Promise<{ mode: string }>
}

function approvalContext(exec: { agent?: unknown; callId?: unknown; name?: string; signal?: AbortSignal }): ToolApprovalContext {
  return {
    ...(exec.agent === undefined ? {} : { agent: exec.agent }),
    ...(exec.callId === undefined ? {} : { callId: exec.callId }),
    ...(exec.name === undefined ? {} : { name: exec.name }),
    signal: exec.signal,
  }
}

const OCEANDIVE_MODES_SCHEMA = ['dry-run', 'background', 'drive', 'guide'] as const
const PLATFORM_ENUM = ['auto', 'macos', 'windows', 'linux'] as const
const QUESTION_KIND_ENUM = ['predicate', 'choice', 'score'] as const

const TASK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    task_id: { type: 'integer', required: true },
    title: { type: 'string', required: true },
    state: { type: 'string', required: true },
    notes: { type: 'array', items: { type: 'string' }, required: true },
    origin: { type: 'string', enum: ['user', 'model'], required: true },
  },
} as const

const IMAGE_REF_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', required: true },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    name: { type: 'string' },
    originalDimensions: {
      type: 'object',
      additionalProperties: false,
      properties: {
        width: { type: 'integer', required: true },
        height: { type: 'integer', required: true },
      },
    },
  },
} as const

const OBSERVE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    seq: { type: 'integer', required: true },
    label: { type: 'string', required: true },
    mode: { type: 'string', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    tasks: { type: 'array', items: TASK_SCHEMA, required: true },
    image: { oneOf: [IMAGE_REF_SCHEMA, { type: 'null' }], required: true },
    imageNote: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
  },
} as const

const ELEMENT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    role: { type: 'string' },
    title: { type: 'string' },
    label: { type: 'string' },
    placeholder: { type: 'string' },
    help: { type: 'string' },
    id: { type: 'string' },
    subrole: { type: 'string' },
    dialog: { type: 'string' },
    ancestor: { type: 'string' },
    enabled: { type: 'boolean' },
  },
} as const

const INTENT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true },
    text: { type: 'string', required: true },
    keys: { type: 'array', items: { type: 'string' }, required: true },
    dx: { type: 'number', required: true },
    dy: { type: 'number', required: true },
    button: { type: 'string', required: true },
    count: { type: 'integer', required: true },
    scale: { type: 'number', required: true },
    pages: { type: 'number', required: true },
  },
} as const

const INSTANT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    matched: { type: 'boolean', required: true },
    intent: { oneOf: [INTENT_SCHEMA, { type: 'null' }], required: true },
    lines: { type: 'array', items: { type: 'string' }, required: true },
    frame: {
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          properties: {
            width: { type: 'integer', required: true },
            height: { type: 'integer', required: true },
            source: { type: 'string', enum: ['arguments', 'brain'], required: true },
          },
        },
        { type: 'null' },
      ],
      required: true,
    },
    platform: { type: 'string', enum: ['macos', 'windows', 'linux'], required: true },
  },
} as const

const CHECK_LINE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    line: { type: 'string', required: true },
    status: { type: 'string', enum: ['allow', 'confirm', 'deny', 'skipped'], required: true },
    reason: { type: 'string', required: true },
    risk: { oneOf: [{ type: 'number' }, { type: 'null' }], required: true },
    backend: { type: 'string', required: true },
    fast: { type: 'boolean', required: true },
  },
} as const

const CHECK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    offline: { type: 'boolean', const: true, required: true },
    platform: { type: 'string', enum: ['macos', 'windows', 'linux'], required: true },
    results: { type: 'array', items: CHECK_LINE_SCHEMA, required: true },
    counts: {
      type: 'object',
      additionalProperties: false,
      properties: {
        allow: { type: 'integer', required: true },
        confirm: { type: 'integer', required: true },
        deny: { type: 'integer', required: true },
        skipped: { type: 'integer', required: true },
      },
      required: true,
    },
  },
} as const

const QUESTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', required: true },
    kind: { type: 'string', enum: QUESTION_KIND_ENUM, required: true },
    instructions: { type: 'string', required: true },
    options: { type: 'array', items: { type: 'string' } },
    levels: { type: 'integer' },
  },
} as const

const ANSWER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', required: true },
    kind: { type: 'string', required: true },
    probability: { oneOf: [{ type: 'number' }, { type: 'null' }], required: true },
    choice: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    probabilities: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }], required: true },
    score: { oneOf: [{ type: 'number' }, { type: 'null' }], required: true },
    latency_ms: { type: 'number', required: true },
    backend: { type: 'string', required: true },
    confidence: { oneOf: [{ type: 'number' }, { type: 'null' }], required: true },
  },
} as const

const jsonRender = (_args: unknown, value: unknown): ContentBlock[] => [
  { type: 'text', text: JSON.stringify(value, null, 2) },
]

function describeRisk(result: CheckResult['results'][number]): string {
  const parts: string[] = []
  if (result.status === 'skipped') {
    parts.push(result.reason)
  } else {
    if (result.reason) parts.push(result.reason)
    // The risk threshold reason already spells out the score; do not repeat it.
    if (result.risk !== null && !/risk \d/.test(result.reason)) parts.push(`risk ${result.risk.toFixed(2)}`)
    if (result.backend) parts.push(`via ${result.backend}`)
    if (result.fast) parts.push('fast path')
  }
  return parts.length > 0 ? ` — ${parts.join(', ')}` : ''
}

function formatAct(lines: string[]): string {
  return lines.length === 0 ? '(no command line was confirmed)' : lines.join('\n')
}

/**
 * Build the twelve oceanDive tool definitions bound to one host.
 * @param host - the oceanDive service (or a test double).
 * @returns tool definitions ready for `ctx.tools.register`.
 */
export function createOceanDiveTools(host: OceanDiveToolsHost): ToolDefinition[] {
  const observe = defineTool({
    name: 'oceandive_observe',
    description:
      'Look at the user\'s screen through Freefall: return the newest frame as a JPEG image plus the frame size in pixels, '
      + 'the frame sequence number, the brain status label, the current input mode and the task list. '
      + 'Call this before oceandive_act with pixel coordinates read from the returned image: Freefall command coordinates are pixels of this frame. '
      + 'Read-only: it never moves the pointer or sends input.',
    parameters: {
      include_image: {
        type: 'boolean',
        description: 'Attach the frame image (default true). Pass false when only the label, mode, sequence number, frame size and tasks are needed.',
      },
    },
    output: {
      schema: OBSERVE_SCHEMA,
      render: (_args, value) => {
        const image = value.image
        const summary = {
          seq: value.seq,
          label: value.label,
          mode: value.mode,
          width: value.width,
          height: value.height,
          tasks: value.tasks,
          image: image === null
            ? null
            : { mediaType: image.mediaType, width: image.width, height: image.height, bytes: image.bytes },
          imageNote: value.imageNote,
        }
        const blocks: ContentBlock[] = [{ type: 'text', text: JSON.stringify(summary) }]
        if (image !== null) {
          blocks.push({ type: 'image', attachment: image as unknown as ImageAttachmentRef })
        }
        return blocks
      },
    },
    execute: (args, exec) => host.observe({ includeImage: args.include_image ?? true, signal: exec.signal }),
    presentCall: () => ({ card: 'generic', title: 'Observe the screen with oceanDive', kind: 'read' }),
  })

  const act = defineTool({
    name: 'oceandive_act',
    description:
      'Run Freefall command lines in order on the user\'s screen, through the brain\'s safety gate and current input mode '
      + '(dry-run plans only; background acts without moving the pointer; drive uses the real mouse and keyboard; guide never acts). '
      + 'One command per line in Freefall\'s grammar, for example: `move X Y`, `click X Y [left|right|middle] [xN]`, `double X Y`, '
      + '`drag X1 Y1 X2 Y2`, `scroll X Y DX DY`, `type "text"`, `press KEY[+KEY]` (e.g. `press cmd+l`), `hold KEY`, `release KEY`, '
      + '`hold mouse [left|right|middle]`, `release mouse`, `wait MS`, `inspect X Y W H`, `say "short reply"`, `done "summary"`, '
      + '`task add "..."`, `task activate ID`, `task done ID`, `note "..."`, `open "Safari"`, `open "https://example.com"`, '
      + '`point X Y ["label"]`, and overlay ink such as `circle X Y R`, `arrow X1 Y1 X2 Y2`, `highlight X Y W H`, `label X Y "text"`, `clear`. '
      + 'Coordinates are pixels of the newest observed frame. Returns one result string per line that ran, including refusals, '
      + 'confirmations and denials. Risky lines (sending, deleting, paying, credentials) can stop for confirmation or be denied; '
      + 'use oceandive_check to preview verdicts.',
    parameters: {
      lines: {
        type: 'array',
        items: { type: 'string' },
        required: true,
        description: 'Freefall command lines, one command per line (no newline characters inside an item).',
      },
    },
    output: {
      schema: { type: 'array', items: { type: 'string' } },
      render: (_args, value) => [{ type: 'text', text: formatAct(value) }],
    },
    execute: async (args, exec) => {
      const lines = args.lines
      if (lines.length === 0) throw new ToolArgsError(['lines must contain at least one Freefall command line'])
      if (lines.some((line) => line.trim() === '')) throw new ToolArgsError(['lines must not contain empty command lines'])
      if (lines.some((line) => line.includes('\n') || line.includes('\r'))) {
        throw new ToolArgsError(['each item in lines must be one command without newline characters'])
      }
      return host.act([...lines], exec.signal, approvalContext(exec))
    },
    presentCall: (args) => ({
      card: 'generic',
      title: 'Act on the screen with oceanDive',
      kind: 'execute',
      rawInput: args.lines,
    }),
  })

  const instant = defineTool({
    name: 'oceandive_instant',
    description:
      'Match a short natural-language instant command against Freefall\'s offline grammar and return the command lines it would run, '
      + 'without calling a model. Phrases include "scroll down [N]", "scroll up a bit", "zoom in", "next tab", "previous tab", '
      + '"press cmd+t", "press return", "double click", "right click", "type hello", "open Safari", "open example.com", '
      + '"open mailto:a@b.co?subject=Hi", "again" and "a little more". Returns matched=false when the phrase is not an instant command '
      + '(send those to oceandive_run_task or write explicit lines for oceandive_act). Browser-only phrases (find, back, forward, reload, '
      + 'new tab) need app set to a known browser. A matched phrase is planned for a frame: pass width and height from oceandive_observe, '
      + 'or omit both to read the brain\'s newest frame. Scrolls land at pointer_x/pointer_y when both are given (otherwise the frame centre); '
      + 'click-type phrases need the pointer. This only plans lines; it does not act.',
    parameters: {
      text: { type: 'string', required: true, description: 'The phrase to match, e.g. "scroll down a page" or "type hello".' },
      app: {
        type: 'string',
        description: 'The app input goes to (target app, else the frontmost app); needed for browser-only phrases such as "find" or "next tab".',
      },
      width: { type: 'integer', description: 'Frame width in screenshot pixels; pass together with height.' },
      height: { type: 'integer', description: 'Frame height in screenshot pixels; pass together with width.' },
      pointer_x: { type: 'integer', description: 'Pointer x in frame pixels (with pointer_y); scrolls land here and clicks need it.' },
      pointer_y: { type: 'integer', description: 'Pointer y in frame pixels (with pointer_x).' },
      platform: {
        type: 'string',
        enum: PLATFORM_ENUM,
        description: 'Client OS whose shortcut conventions apply (auto follows the host: zoom uses ctrl off macOS).',
      },
    },
    output: {
      schema: INSTANT_SCHEMA,
      render: (args, value) => {
        if (!value.matched) {
          return [{
            type: 'text',
            text: `No instant command matches ${JSON.stringify(args.text)}. Use oceandive_run_task for the planner, or oceandive_act with explicit command lines.`,
          }]
        }
        const head = `instant ${value.intent?.kind ?? ''} · frame ${value.frame?.width ?? '?'}x${value.frame?.height ?? '?'} (${value.frame?.source ?? 'none'}) · platform ${value.platform}`
        return [{ type: 'text', text: `${head}\n${value.lines.join('\n')}` }]
      },
    },
    execute: async (args, exec) => {
      const width = args.width
      const height = args.height
      if ((width === undefined) !== (height === undefined)) throw new ToolArgsError(['width and height must be passed together'])
      if (width !== undefined && height !== undefined) {
        if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
          throw new ToolArgsError(['width and height must be positive integers'])
        }
      }
      const pointerX = args.pointer_x
      const pointerY = args.pointer_y
      if ((pointerX === undefined) !== (pointerY === undefined)) {
        throw new ToolArgsError(['pointer_x and pointer_y must be passed together'])
      }
      if ((pointerX !== undefined && !Number.isInteger(pointerX)) || (pointerY !== undefined && !Number.isInteger(pointerY))) {
        throw new ToolArgsError(['pointer_x and pointer_y must be integers'])
      }
      const frame = width !== undefined && height !== undefined ? { width, height } : {}
      const pointer: readonly [number, number] | null = pointerX !== undefined && pointerY !== undefined
        ? [pointerX, pointerY]
        : null
      const params: InstantParams = {
        text: args.text,
        app: args.app ?? null,
        ...frame,
        pointer,
        platform: args.platform ?? 'auto',
        signal: exec.signal,
      }
      return host.instant(params)
    },
    presentCall: (args) => ({ card: 'generic', title: `oceanDive instant: ${args.text}`, kind: 'read' }),
  })

  const check = defineTool({
    name: 'oceandive_check',
    description:
      'Check Freefall command lines against Freefall\'s safety gate offline with its local heuristic risk checker, before running them. '
      + 'For each line reports allow, confirm (would ask the user), deny (refused by a rule) or skipped (not a parseable command), '
      + 'with the rule or risk score behind it. Works without a running brain; element-reference lines (#N) cannot be resolved offline '
      + 'and are skipped. Pass context (the task text), under (what is under the pointer, e.g. \'button "Send"\'), targets (accessibility '
      + 'element details the action lands on: role, title, label, placeholder, help, id, subrole, dialog, ancestor, enabled), and held '
      + '(keys currently held) to match the brain\'s verdicts more closely. Confirmations, threshold, levels, fastPath and platform '
      + 'default to the plugin configuration.',
    parameters: {
      lines: { type: 'array', items: { type: 'string' }, required: true, description: 'Freefall command lines to check.' },
      context: { type: 'string', description: 'The task the lines serve, e.g. "Task: send Bob the report".' },
      under: { type: 'string', description: 'What is under the pointer, as plain text, e.g. \'button "Send"\'.' },
      targets: { type: 'array', items: ELEMENT_SCHEMA, description: 'Accessibility elements the action would land on.' },
      held: { type: 'array', items: { type: 'string' }, description: 'Keys currently held down, e.g. ["cmd"].' },
      platform: { type: 'string', enum: PLATFORM_ENUM, description: 'Client OS whose keyboard and shell rules apply.' },
      confirmations: { type: 'boolean', description: 'Whether risky actions would ask for confirmation.' },
      threshold: { type: 'number', description: 'Risk score (0..1) at or above which an action asks.' },
      levels: { type: 'integer', description: 'Number of risk levels (2..10).' },
      fastPath: { type: 'boolean', description: 'Allow ordinary named text-field actions to skip the risk check.' },
    },
    output: {
      schema: CHECK_SCHEMA,
      render: (_args, value) => {
        const { allow, confirm, deny, skipped } = value.counts
        const header = `offline safety check (local heuristic, platform ${value.platform}): ${allow} allow, ${confirm} confirm, ${deny} deny, ${skipped} skipped`
        const rows = value.results.map((result) => {
          // A skipped line may contain newlines; keep one result per output line.
          const shown = result.line.replaceAll('\n', '\\n').replaceAll('\r', '\\r')
          return `${result.status.toUpperCase().padEnd(7)} ${shown}${describeRisk(result)}`
        })
        return [{ type: 'text', text: [header, ...rows].join('\n') }]
      },
    },
    execute: async (args) => {
      if (args.lines.length === 0) throw new ToolArgsError(['lines must contain at least one Freefall command line'])
      if (args.threshold !== undefined && (!Number.isFinite(args.threshold) || args.threshold < 0 || args.threshold > 1)) {
        throw new ToolArgsError(['threshold must be a number between 0 and 1'])
      }
      if (args.levels !== undefined && (!Number.isInteger(args.levels) || args.levels < 2 || args.levels > 10)) {
        throw new ToolArgsError(['levels must be an integer between 2 and 10'])
      }
      const params: CheckParams = {
        lines: [...args.lines],
        context: args.context ?? '',
        under: args.under ?? '',
        targets: (args.targets ?? []) as ElementInfo[],
        held: args.held ? [...args.held] : [],
        ...(args.platform === undefined ? {} : { platform: args.platform }),
        ...(args.confirmations === undefined ? {} : { confirmations: args.confirmations }),
        ...(args.threshold === undefined ? {} : { threshold: args.threshold }),
        ...(args.levels === undefined ? {} : { levels: args.levels }),
        ...(args.fastPath === undefined ? {} : { fastPath: args.fastPath }),
      }
      return host.check(params)
    },
    presentCall: (args) => ({
      card: 'generic',
      title: 'Check Freefall command safety offline with oceanDive',
      kind: 'read',
      rawInput: args.lines,
    }),
  })

  const decide = defineTool({
    name: 'oceandive_decide',
    description:
      'Ask the Freefall brain\'s configured decision backend typed questions about the current screen without acting. '
      + 'Each question has a name, kind and instructions: kind "predicate" answers a probability (0..1); kind "choice" picks one of '
      + 'the given questions; kind "score" answers a risk score from 0 to levels-1 (levels 2..10, default 5). '
      + 'Use this for quick bounded judgments about the screen instead of starting a full task. '
      + '`decider` optionally overrides the brain\'s decision backend for this call (bundled runtime only), '
      + 'for example "local" or "structured:dsh:<model>" when the dsh LLM bridge is configured.',
    parameters: {
      questions: {
        type: 'array',
        items: QUESTION_SCHEMA,
        required: true,
        description: 'Questions to ask, e.g. [{"name":"risk","kind":"score","instructions":"Does this click send a message?","levels":5}].',
      },
      decider: {
        type: 'string',
        description: 'Optional decision-backend override for this call, e.g. "local" or "structured:dsh:<model>" (bundled runtime only).',
      },
    },
    output: {
      schema: { type: 'array', items: ANSWER_SCHEMA },
      render: (_args, value) => jsonRender(_args, value),
    },
    execute: async (args, exec) => {
      if (args.questions.length === 0) throw new ToolArgsError(['questions must contain at least one question'])
      const violations: string[] = []
      const questions: DecisionQuestion[] = []
      args.questions.forEach((q, index) => {
        const where = `questions[${index}]`
        if (q.name.trim() === '') violations.push(`${where}.name must not be empty`)
        if (q.kind === 'choice') {
          if (q.options === undefined || q.options.length === 0) violations.push(`${where}.options is required for a choice question`)
          else if (q.options.some((option) => option.trim() === '')) violations.push(`${where}.options must not contain empty options`)
        }
        if (q.kind === 'score' && q.levels !== undefined) {
          if (!Number.isInteger(q.levels) || q.levels < 2 || q.levels > 10) {
            violations.push(`${where}.levels must be an integer from 2 to 10`)
          }
        }
        const kind = q.kind as QuestionKind
        questions.push({
          name: q.name,
          kind,
          instructions: q.instructions,
          ...(kind === 'choice' && q.options !== undefined ? { options: [...q.options] } : {}),
          ...(kind === 'score' && q.levels !== undefined ? { levels: q.levels } : {}),
        })
      })
      if (violations.length > 0) throw new ToolArgsError(violations)
      if (args.decider !== undefined && args.decider.trim() === '') {
        throw new ToolArgsError(['decider must not be empty when provided'])
      }
      return host.decide(questions, exec.signal, args.decider?.trim())
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `Ask oceanDive ${args.questions.length} decision question${args.questions.length === 1 ? '' : 's'}`,
      kind: 'read',
    }),
  })

  const runTask = defineTool({
    name: 'oceandive_run_task',
    description:
      'Start a Freefall task from natural language for Freefall\'s planner to carry out in the connected app, and return the new task '
      + 'immediately (task_id, state, notes, origin). The task runs in `mode` when given, else in the app\'s current mode '
      + '(the bundled runtime starts in dry-run). Drive needs runtime.allowDrive in the bundled runtime or consent in the app; guide never acts. '
      + 'Follow progress with oceandive_task_status and oceandive_observe. `provider` and `decider` optionally override the brain\'s '
      + 'planner model or decision backend for this task (vendor:model strings such as "openrouter:anthropic/claude-haiku-5.5").',
    parameters: {
      text: { type: 'string', required: true, description: 'What to do, in natural language, e.g. "search for Jev in the browser".' },
      mode: { type: 'string', enum: OCEANDIVE_MODES_SCHEMA, description: 'Input mode for this task; omit to use the app\'s current mode.' },
      provider: { type: 'string', description: 'Optional planner override, e.g. "openrouter:anthropic/claude-haiku-5.5" or "fake:demo".' },
      decider: { type: 'string', description: 'Optional decision-backend override, e.g. "local" or "openai:gpt-6-luna".' },
    },
    output: { schema: TASK_SCHEMA, render: (_args, value) => jsonRender(_args, value) },
    execute: async (args, exec) => {
      const violations: string[] = []
      if (args.text.trim() === '') violations.push('text must not be empty')
      if (args.provider !== undefined && args.provider.trim() === '') violations.push('provider must not be empty when given')
      if (args.decider !== undefined && args.decider.trim() === '') violations.push('decider must not be empty when given')
      if (violations.length > 0) throw new ToolArgsError(violations)
      return host.runTask({
        text: args.text,
        mode: args.mode ?? null,
        provider: args.provider?.trim() ?? null,
        decider: args.decider?.trim() ?? null,
      }, exec.signal, approvalContext(exec))
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `Run oceanDive task: ${args.text}`,
      kind: 'execute',
      rawInput: args.mode === undefined ? undefined : { mode: args.mode },
    }),
  })

  const taskStatus = defineTool({
    name: 'oceandive_task_status',
    description: 'Look up one Freefall task by numeric id: title, state (active, queued, done or stopped), notes and origin (user or model). '
      + 'With `wait_ms`, poll until the task is done or stopped (or the wait ends) and return the latest state instead of requiring repeated calls.',
    parameters: {
      task_id: { type: 'integer', required: true, description: 'The numeric task id returned by oceandive_run_task or oceandive_tasks.' },
      wait_ms: {
        type: 'integer',
        description: 'Optional milliseconds to wait for the task to finish (0-30000); omitted or 0 returns the current state immediately.',
      },
    },
    output: { schema: TASK_SCHEMA, render: (_args, value) => jsonRender(_args, value) },
    execute: (args, exec) => {
      if (args.wait_ms !== undefined && (!Number.isInteger(args.wait_ms) || args.wait_ms < 0 || args.wait_ms > 30_000)) {
        throw new ToolArgsError(['wait_ms must be an integer from 0 to 30000'])
      }
      return host.taskStatus(args.task_id, exec.signal, args.wait_ms ?? 0)
    },
    presentCall: (args) => ({ card: 'generic', title: `oceanDive task #${args.task_id}`, kind: 'read' }),
  })

  const tasks = defineTool({
    name: 'oceandive_tasks',
    description: 'List the Freefall brain\'s tasks: active, queued, done and stopped, each with title, state, notes and origin.',
    parameters: {},
    output: { schema: { type: 'array', items: TASK_SCHEMA }, render: (_args, value) => jsonRender(_args, value) },
    execute: (_args, exec) => host.tasks(exec.signal),
    presentCall: () => ({ card: 'generic', title: 'List oceanDive tasks', kind: 'read' }),
  })

  const history = defineTool({
    name: 'oceandive_history',
    description:
      'Read recent Freefall session telemetry from the bundled runtime\'s local runs/*.jsonl log (task starts, timings, run results; '
      + 'typed text can appear in turn records). Requires runtime.logSessions: true; bundled runtime only.',
    parameters: {
      limit: {
        type: 'integer',
        description: 'Maximum recent events to return (1-200, default 50).',
      },
      type: {
        type: 'string',
        description: 'Only return events of this type, e.g. "task_start", "timing" or "run_done".',
      },
      session: {
        type: 'string',
        description: 'Only read one session log, named by its id (the runs/<session>.jsonl file name without ".jsonl").',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean', required: true },
          files: { type: 'integer', required: true },
          events: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (_args, value) => {
        if (!value.enabled) {
          return [{
            type: 'text',
            text: 'No Freefall session history found. Set runtime.logSessions: true in the oceanDive config to record runs under runtime.dir/runs.',
          }]
        }
        return jsonRender(_args, value)
      },
    },
    execute: (args, exec) => {
      const limit = args.limit ?? 50
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new ToolArgsError(['limit must be an integer from 1 to 200'])
      }
      const violations: string[] = []
      for (const key of ['type', 'session'] as const) {
        const value = args[key]
        if (value !== undefined && (value.trim() === '' || value.trim().length > 128)) {
          violations.push(`${key} must be a non-empty string of at most 128 characters when given`)
        }
      }
      if (violations.length > 0) throw new ToolArgsError(violations)
      const filter: HistoryFilter = {
        ...(args.type === undefined ? {} : { type: args.type.trim() }),
        ...(args.session === undefined ? {} : { session: args.session.trim() }),
      }
      void exec
      return host.history(limit, filter)
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `Read oceanDive history (${args.limit ?? 50}${args.type === undefined ? '' : `, type ${args.type}`}${args.session === undefined ? '' : `, session ${args.session}`})`,
      kind: 'read',
    }),
  })

  const point = defineTool({
    name: 'oceandive_point',
    description:
      'Hand one short mouse step in plain words, such as \'Click the "Apply" button\', to Freefall\'s optional pointer lane (Dexter). '
      + 'Its clicks, moves and scrolls go through the brain\'s safety gate and current mode. Needs the brain started with '
      + 'FREEFALL_POINTER and a client capturing one target app.',
    parameters: {
      instruction: { type: 'string', required: true, description: 'One short mouse step, e.g. \'Click the "Apply" button\'.' },
    },
    output: {
      schema: { type: 'array', items: { type: 'string' } },
      render: (_args, value) => [{ type: 'text', text: formatAct(value) }],
    },
    execute: async (args, exec) => {
      if (args.instruction.trim() === '') throw new ToolArgsError(['instruction must not be empty'])
      return host.point(args.instruction.trim(), exec.signal, approvalContext(exec))
    },
    presentCall: (args) => ({ card: 'generic', title: `oceanDive pointer: ${args.instruction}`, kind: 'execute' }),
  })

  const stop = defineTool({
    name: 'oceandive_stop',
    description: 'Stop Freefall\'s current task and cancel pending commands. A fresh frame is required before resuming.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { stopped: { type: 'boolean', const: true, required: true } },
      },
      render: () => [{ type: 'text', text: 'Stopped the current oceanDive task and cancelled pending commands.' }],
    },
    execute: (_args, exec) => host.stop(exec.signal),
    presentCall: () => ({ card: 'generic', title: 'Stop oceanDive', kind: 'execute' }),
  })

  const setMode = defineTool({
    name: 'oceandive_set_mode',
    description:
      'Switch Freefall\'s input mode while idle: dry-run (plan only, act on nothing), background (act inside apps without moving the pointer), '
      + 'drive (real mouse and keyboard; needs runtime.allowDrive in the bundled runtime or consent in the Freefall app) or guide '
      + '(explain, point and draw; never acts). A client may not offer every mode.',
    parameters: {
      mode: { type: 'string', enum: OCEANDIVE_MODES_SCHEMA, required: true, description: 'The mode to select.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { mode: { type: 'string', required: true } },
      },
      render: (_args, value) => [{ type: 'text', text: `oceanDive mode is now ${value.mode}.` }],
    },
    execute: (args, exec) => host.setMode(args.mode, exec.signal),
    presentCall: (args) => ({ card: 'generic', title: `Set oceanDive mode to ${args.mode}`, kind: 'execute' }),
  })

  return [observe, act, instant, check, decide, runTask, taskStatus, tasks, history, point, stop, setMode]
}

/** Tool names registered by this plugin, in registration order. */
export const OCEANDIVE_TOOL_NAMES = [
  'oceandive_observe',
  'oceandive_act',
  'oceandive_instant',
  'oceandive_check',
  'oceandive_decide',
  'oceandive_run_task',
  'oceandive_task_status',
  'oceandive_tasks',
  'oceandive_history',
  'oceandive_point',
  'oceandive_stop',
  'oceandive_set_mode',
] as const
