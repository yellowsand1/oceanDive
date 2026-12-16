/** Cordis service that mounts the Freefall tools and runtime Skill. @module oceanDive/service */

import { Service, type Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-tools'
import { OceanDiveClient, type CallOptions } from './bridge.ts'
import { Config as ConfigSchema, resolveConfig, type OceanDiveConfig, type ResolvedOceanDiveConfig } from './config.ts'
import { OceanDiveProtocolError } from './errors.ts'
import { jpegSize } from './jpeg.ts'
import { runCheck, runInstant, type CheckParams, type CheckResult, type InstantParams, type InstantResult } from './operations.ts'
import type { DecisionAnswer, DecisionQuestion, OceanDiveMode, OceanDiveTask } from './protocol.ts'
import { OCEANDIVE_SKILL } from './skill.ts'
import { createOceanDiveTools, type OceanDiveToolsHost, type ObservationValue } from './tools.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    oceandive: OceanDiveService
  }
}

/** Options for {@link OceanDiveService.observe}. */
export interface ObserveOptions {
  /** Attach the JPEG frame image through the dsh attachment service. Defaults to true. */
  includeImage?: boolean
  signal?: AbortSignal
}

function callOptions(signal?: AbortSignal): CallOptions {
  return signal === undefined ? {} : { signal }
}

/**
 * Freefall as a dsh capability: one service (\`ctx.oceandive\`) that owns the
 * brain control client, the eleven \`oceandive_*\` model tools and the \`oceandive\`
 * runtime Skill. The brain itself is external; start \`freefall serve\` or the
 * Freefall app on the configured port.
 */
export class OceanDiveService extends Service implements OceanDiveToolsHost {
  static inject = ['tools', 'skills']
  static Config = ConfigSchema

  readonly config: ResolvedOceanDiveConfig
  readonly client: OceanDiveClient

  constructor(ctx: Context, config: OceanDiveConfig = {}) {
    super(ctx, 'oceandive')
    this.config = resolveConfig(config)
    this.client = new OceanDiveClient({
      port: this.config.port,
      ...(this.config.socketPath === undefined ? {} : { socketPath: this.config.socketPath }),
      timeoutMs: this.config.timeoutMs,
    })
    for (const tool of createOceanDiveTools(this)) {
      ctx.effect(() => ctx.tools.register(tool), `oceanDive: tool ${tool.name}`)
    }
    if (this.config.skill) {
      ctx.effect(() => ctx.skills.register(OCEANDIVE_SKILL), 'oceanDive: skill oceandive')
    }
  }

  /**
   * Read the newest frame from the brain. The JPEG is saved as a dsh image
   * attachment when the attachment service is available and `includeImage` is
   * not false; the returned width/height are always the frame's pixel size.
   */
  async observe(options: ObserveOptions = {}): Promise<ObservationValue> {
    const includeImage = options.includeImage ?? true
    const raw = await this.client.observe(callOptions(options.signal))
    const bytes = Buffer.from(raw.jpeg, 'base64')
    const size = jpegSize(bytes)
    if (size === null) {
      throw new OceanDiveProtocolError('Freefall brain returned a frame image with no readable JPEG dimensions')
    }
    let image: ImageAttachmentRef | null = null
    let imageNote: string | null = null
    if (!includeImage) {
      imageNote = 'image not attached because include_image was false'
    } else {
      const attachments = this.ctx.get('attachments')
      if (attachments === undefined) {
        imageNote = 'the attachments service is unavailable, so the frame image was not attached'
      } else {
        try {
          image = await attachments.saveImage({
            data: new Uint8Array(bytes),
            mediaType: 'image/jpeg',
            name: `oceandive-frame-${raw.seq}.jpg`,
          })
        } catch (error) {
          imageNote = `saving the frame image failed: ${error instanceof Error ? error.message : String(error)}`
        }
      }
    }
    return {
      seq: raw.seq,
      label: raw.label,
      mode: raw.mode,
      width: size.width,
      height: size.height,
      tasks: raw.tasks,
      image,
      imageNote,
    }
  }

  /** Run validated command lines in order through the brain's safety gate and current mode. */
  async act(lines: string[], signal?: AbortSignal): Promise<string[]> {
    return this.client.act(lines, callOptions(signal))
  }

  /** Match and plan an instant command; uses explicit frame size or the brain's newest frame. */
  async instant(params: InstantParams): Promise<InstantResult> {
    return runInstant(params, async (signal) => (await this.client.observe(callOptions(signal))).jpeg)
  }

  /** Offline safety pre-check with the local heuristic decider. */
  async check(params: CheckParams): Promise<CheckResult> {
    return runCheck(params, this.config.check)
  }

  /** Ask the brain's decision backend typed questions about the current frame. */
  async decide(questions: DecisionQuestion[], signal?: AbortSignal): Promise<DecisionAnswer[]> {
    return this.client.decide(questions, callOptions(signal))
  }

  /** Start a task in the given (or the app's current) mode. */
  async runTask(
    args: { text: string; mode?: OceanDiveMode | null; provider?: string | null; decider?: string | null },
    signal?: AbortSignal,
  ): Promise<OceanDiveTask> {
    return this.client.runTask(args, callOptions(signal))
  }

  /** Look up one task by numeric id. */
  async taskStatus(id: number, signal?: AbortSignal): Promise<OceanDiveTask> {
    return this.client.taskStatus(id, callOptions(signal))
  }

  /** List the brain's tasks. */
  async tasks(signal?: AbortSignal): Promise<OceanDiveTask[]> {
    return this.client.tasks(callOptions(signal))
  }

  /** Hand one short mouse step to Freefall's pointer lane as a \`point "..."\` command line. */
  async point(instruction: string, signal?: AbortSignal): Promise<string[]> {
    const quoted = instruction.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
    return this.act([`point "${quoted}"`], signal)
  }

  /** Stop the current task and cancel pending commands. */
  async stop(signal?: AbortSignal): Promise<{ stopped: true }> {
    return this.client.stop(callOptions(signal))
  }

  /** Switch the brain's input mode while idle. */
  async setMode(mode: OceanDiveMode, signal?: AbortSignal): Promise<{ mode: string }> {
    return this.client.setMode(mode, callOptions(signal))
  }
}
