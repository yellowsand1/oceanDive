/** Supervisor for the vendored Freefall runtime. @module oceanDive/runtime */

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { appendFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { OceanDiveRuntimeError } from './errors.ts'

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))
const RUNTIME_SCRIPT = join(PACKAGE_ROOT, 'python', 'oceandive_runtime.py')
const REQUIREMENTS = join(PACKAGE_ROOT, 'vendor', 'freefall', 'requirements-runtime.txt')
const VENDOR_SRC = join(PACKAGE_ROOT, 'vendor', 'freefall', 'src')

/** How long to wait for the spawned runtime to accept connections. */
const READY_TIMEOUT_MS = 30_000
/** How long the one-time managed virtual environment creation may take. */
const BOOTSTRAP_TIMEOUT_MS = 600_000

type RunResult = { code: number | null; signal: NodeJS.Signals | null; output: string; timedOut: boolean }

function runCommand(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; spawnImpl?: typeof spawn },
): Promise<RunResult> {
  return new Promise((resolve) => {
    let output = ''
    let timedOut = false
    let child: ChildProcess
    try {
      child = (options.spawnImpl ?? spawn)(command, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      } as SpawnOptions)
    } catch (error) {
      resolve({ code: null, signal: null, output: error instanceof Error ? error.message : String(error), timedOut: false })
      return
    }
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, options.timeoutMs)
    timer.unref?.()
    child.stdout?.on('data', (chunk) => { output += chunk })
    child.stderr?.on('data', (chunk) => { output += chunk })
    child.once('error', (error) => {
      clearTimeout(timer)
      resolve({ code: null, signal: null, output: output + String(error), timedOut })
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, output, timedOut })
    })
  })
}

function tail(text: string, max = 2000): string {
  const trimmed = text.trim()
  return trimmed.length <= max ? trimmed : trimmed.slice(-max)
}

function endpointPathFor(dir: string, platform: NodeJS.Platform): string {
  return join(dir, platform === 'win32' ? 'control.json' : 'control.sock')
}

/** Options for {@link BundledRuntime}. */
export interface BundledRuntimeOptions {
  /** Directory holding the managed venv, log and control endpoint. */
  dir: string
  /** Base Python interpreter (3.11+) used to create the venv, or the interpreter with dependencies when bootstrap is false. */
  python: string
  /** Create/update a private venv from vendor/freefall/requirements-runtime.txt. */
  bootstrap: boolean
  /** Allow Freefall's drive mode (real pointer and keyboard input). */
  allowDrive: boolean
  /** Ask-before-acting policy passed to the runtime's safety gate. */
  confirmations: boolean
  /** Optional planner provider override (Freefall spec, e.g. openrouter:google/gemini-3.1-flash-lite). */
  provider?: string
  /** Optional decision backend override (e.g. local, openai:gpt-6-luna). */
  decider?: string
  /** Capture display (0 = under the cursor, or 1-based display index). */
  display?: number
  /** Bundle identifiers excluded from capture. */
  excludeBundleIds?: string[]
  /** Capture frame rate. */
  fps?: number
  /** Longest captured frame edge in pixels. */
  maxEdge?: number
  /** JPEG quality of captured frames. */
  jpegQuality?: number
  /** Capture backend preference (auto, sck, mss). */
  captureBackend?: string
  /** Maximum planner turns per task (0 = Freefall mode default). */
  maxTurns?: number
  /** Maximum seconds one planner task or batch may run. */
  maxSeconds?: number
  /** Maximum output tokens per planner turn. */
  maxTokens?: number
  /** Frames sent to the planner per turn. */
  framesPerTurn?: number
  /** Risk score at or above which the safety gate asks. */
  riskThreshold?: number
  /** Safety-gate decider timeout in milliseconds. */
  riskTimeoutMs?: number
  /** Safety-gate risk-check mode (`mutating` or `off`). */
  riskCheck?: string
  /** Let ordinary named text-field actions skip the risk decider call. */
  riskFastPath?: boolean
  /** Number of frames kept in Freefall's frame ring. */
  ringSize?: number
  /** Mean absolute pixel difference that keeps a new frame. */
  changeThreshold?: number
  /** Keep a frame at least this often even when unchanged, in seconds. */
  heartbeatS?: number
  /** Write Freefall session telemetry JSONL under the runtime directory. */
  logSessions?: boolean
  /** Platform override for tests; defaults to process.platform. */
  platform?: NodeJS.Platform
  /** How long to wait for the control endpoint after spawning; defaults to 30 seconds. */
  readyTimeoutMs?: number
  /** Package root override for tests; defaults to this package's root. */
  packageRoot?: string
  /** Extra environment for the child; merged over process.env. */
  env?: NodeJS.ProcessEnv
  /** Spawn implementation override for tests. */
  spawnImpl?: typeof spawn
}

/**
 * Owns the vendored Freefall Python runtime process: bootstraps its virtual
 * environment on first use, starts `python/oceandive_runtime.py` on a private
 * control endpoint, waits until it accepts connections, and stops it on
 * disposal. A crashed runtime is restarted by the next call to
 * {@link ensureStarted}.
 */
export class BundledRuntime {
  readonly dir: string
  readonly endpointPath: string
  readonly logFile: string
  readonly platform: NodeJS.Platform
  private readonly options: BundledRuntimeOptions
  private readonly packageRoot: string
  private readonly scriptPath: string
  private readonly requirementsPath: string
  private readonly vendorSrc: string
  private child?: ChildProcess
  private starting?: Promise<void>
  private stopping = false
  private ready = false
  private exited?: { code: number | null; signal: NodeJS.Signals | null }
  private childOutput = ''

  constructor(options: BundledRuntimeOptions) {
    this.options = options
    this.platform = options.platform ?? process.platform
    this.packageRoot = options.packageRoot ?? PACKAGE_ROOT
    this.scriptPath = options.packageRoot === undefined ? RUNTIME_SCRIPT : join(this.packageRoot, 'python', 'oceandive_runtime.py')
    this.requirementsPath = options.packageRoot === undefined ? REQUIREMENTS : join(this.packageRoot, 'vendor', 'freefall', 'requirements-runtime.txt')
    this.vendorSrc = options.packageRoot === undefined ? VENDOR_SRC : join(this.packageRoot, 'vendor', 'freefall', 'src')
    this.dir = options.dir
    this.endpointPath = endpointPathFor(options.dir, this.platform)
    this.logFile = join(options.dir, 'runtime.log')
  }

  /** Merge extra environment for the child process; call before start to inject local bridge endpoints. */
  setEnv(env: NodeJS.ProcessEnv): void {
    this.options.env = { ...this.options.env, ...env }
  }

  private childEnv(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      ...this.options.env,
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONUNBUFFERED: '1',
    }
  }

  private venvPython(venvDir: string): string {
    return this.platform === 'win32' ? join(venvDir, 'Scripts', 'python.exe') : join(venvDir, 'bin', 'python')
  }

  private runtimePython(): string {
    return this.options.bootstrap ? this.venvPython(join(this.dir, 'venv')) : this.options.python
  }

  private async bootstrap(): Promise<void> {
    const env = this.childEnv()
    const spawnImpl = this.options.spawnImpl
    const venvDir = join(this.dir, 'venv')
    const venvPython = this.venvPython(venvDir)

    const probe = await runCommand(
      this.options.python,
      ['-c', 'import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 3)'],
      { cwd: this.dir, env, timeoutMs: 30_000, ...(spawnImpl === undefined ? {} : { spawnImpl }) },
    )
    if (probe.code !== 0) {
      const detail = probe.output.trim() ? `: ${tail(probe.output, 500)}` : probe.timedOut ? ': timed out' : ''
      throw new OceanDiveRuntimeError(
        `bundled runtime needs Python 3.11+ via "${this.options.python}"${detail}. `
        + 'Install Python 3.11+ or set runtime.python (and runtime.bootstrap) in the oceanDive config.',
      )
    }

    if (!existsSync(venvPython)) {
      const created = await runCommand(this.options.python, ['-m', 'venv', venvDir], {
        cwd: this.dir, env, timeoutMs: 120_000, ...(spawnImpl === undefined ? {} : { spawnImpl }),
      })
      if (created.code !== 0 || !existsSync(venvPython)) {
        throw new OceanDiveRuntimeError(
          `could not create the oceanDive runtime virtual environment at ${venvDir}`
          + `${created.output.trim() ? `: ${tail(created.output)}` : ''}`,
        )
      }
    }

    const requirements = readFileSync(this.requirementsPath)
    const hash = createHash('sha256').update(requirements).digest('hex')
    const stamp = join(venvDir, '.oceandive-requirements.sha256')
    if (!existsSync(stamp) || readFileSync(stamp, 'utf8').trim() !== hash) {
      const installed = await runCommand(
        venvPython,
        ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '-r', this.requirementsPath],
        { cwd: this.dir, env, timeoutMs: BOOTSTRAP_TIMEOUT_MS, ...(spawnImpl === undefined ? {} : { spawnImpl }) },
      )
      if (installed.code !== 0) {
        throw new OceanDiveRuntimeError(
          'installing the oceanDive runtime Python dependencies failed'
          + `${installed.timedOut ? ' (timed out)' : ''}${installed.output.trim() ? `: ${tail(installed.output)}` : ''}. `
          + 'The first start needs network access; set runtime.bootstrap to false to use a prepared Python environment.',
        )
      }
      writeFileSync(stamp, `${hash}\n`)
    }
  }

  private writeLog(detail: string): void {
    try {
      appendFileSync(this.logFile, detail)
    } catch {
      // Logging is best effort; the child output is still kept for errors.
    }
  }

  private async waitReady(child: ChildProcess, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (this.exited) {
        throw new OceanDiveRuntimeError(
          `bundled runtime exited during startup (code=${String(this.exited.code)}, signal=${String(this.exited.signal)})`
          + `${this.childOutput.trim() ? `: ${tail(this.childOutput)}` : ''}`,
        )
      }
      if (await this.probeEndpoint()) return
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new OceanDiveRuntimeError(
      `bundled runtime did not start within ${timeoutMs} ms`
      + `${this.childOutput.trim() ? `: ${tail(this.childOutput)}` : ''}`,
    )
  }

  private probeEndpoint(): Promise<boolean> {
    const target = this.platform === 'win32' ? this.readWindowsEndpoint() : { path: this.endpointPath }
    if (target === null) return Promise.resolve(false)
    if (!existsSync(this.endpointPath)) return Promise.resolve(false)
    return new Promise((resolve) => {
      const socket = 'path' in target
        ? createConnection({ path: target.path })
        : createConnection({ host: '127.0.0.1', port: target.port })
      let settled = false
      const done = (ok: boolean): void => {
        if (settled) return
        settled = true
        socket.removeAllListeners()
        socket.destroy()
        resolve(ok)
      }
      socket.setTimeout(500, () => done(false))
      socket.once('connect', () => done(true))
      socket.once('error', () => done(false))
    })
  }

  private readWindowsEndpoint(): { port: number } | null {
    try {
      const raw = JSON.parse(readFileSync(this.endpointPath, 'utf8')) as { port?: unknown }
      return typeof raw.port === 'number' && Number.isInteger(raw.port) && raw.port > 0 ? { port: raw.port } : null
    } catch {
      return null
    }
  }

  private async start(): Promise<void> {
    for (const path of [this.scriptPath, this.requirementsPath, this.vendorSrc]) {
      if (!existsSync(path)) {
        throw new OceanDiveRuntimeError(
          `bundled runtime files are missing from this installation (${path}); run pnpm build and pack again`,
        )
      }
    }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    try { writeFileSync(this.logFile, '') } catch { /* best effort */ }
    this.stopping = false
    this.exited = undefined
    this.childOutput = ''
    if (this.options.bootstrap) await this.bootstrap()
    if (this.stopping) return

    try { unlinkSync(this.endpointPath) } catch { /* no stale endpoint */ }
    const python = this.runtimePython()
    const args = [
      this.scriptPath,
      '--socket', this.endpointPath,
      '--confirmations', this.options.confirmations ? 'on' : 'off',
    ]
    if (this.options.allowDrive) args.push('--allow-drive')
    if (this.options.provider !== undefined) args.push('--provider', this.options.provider)
    if (this.options.decider !== undefined) args.push('--decider', this.options.decider)
    if (this.options.display !== undefined) args.push('--display', String(this.options.display))
    for (const bundleId of this.options.excludeBundleIds ?? []) args.push('--exclude-bundle-id', bundleId)
    if (this.options.fps !== undefined) args.push('--fps', String(this.options.fps))
    if (this.options.maxEdge !== undefined) args.push('--max-edge', String(this.options.maxEdge))
    if (this.options.jpegQuality !== undefined) args.push('--jpeg-quality', String(this.options.jpegQuality))
    if (this.options.captureBackend !== undefined) args.push('--capture-backend', this.options.captureBackend)
    if (this.options.maxTurns !== undefined) args.push('--max-turns', String(this.options.maxTurns))
    if (this.options.maxSeconds !== undefined) args.push('--max-seconds', String(this.options.maxSeconds))
    if (this.options.maxTokens !== undefined) args.push('--max-tokens', String(this.options.maxTokens))
    if (this.options.framesPerTurn !== undefined) args.push('--frames-per-turn', String(this.options.framesPerTurn))
    if (this.options.riskThreshold !== undefined) args.push('--risk-threshold', String(this.options.riskThreshold))
    if (this.options.riskTimeoutMs !== undefined) args.push('--risk-timeout-ms', String(this.options.riskTimeoutMs))
    if (this.options.riskCheck !== undefined) args.push('--risk-check', this.options.riskCheck)
    if (this.options.riskFastPath !== undefined) args.push('--risk-fast-path', this.options.riskFastPath ? 'on' : 'off')
    if (this.options.ringSize !== undefined) args.push('--ring-size', String(this.options.ringSize))
    if (this.options.changeThreshold !== undefined) args.push('--change-threshold', String(this.options.changeThreshold))
    if (this.options.heartbeatS !== undefined) args.push('--heartbeat-s', String(this.options.heartbeatS))
    if (this.options.logSessions !== undefined) args.push('--log-sessions', this.options.logSessions ? 'on' : 'off')

    this.writeLog(`# ${new Date().toISOString()} starting ${python} ${args.join(' ')}\n`)
    const child = (this.options.spawnImpl ?? spawn)(python, args, {
      cwd: this.dir,
      env: this.childEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    } as SpawnOptions)
    this.child = child
    const onOutput = (chunk: Buffer | string): void => {
      const text = String(chunk)
      this.childOutput = (this.childOutput + text).slice(-16_384)
      this.writeLog(text)
    }
    child.stdout?.on('data', onOutput)
    child.stderr?.on('data', onOutput)
    child.once('error', (error) => {
      this.exited = { code: null, signal: null }
      this.childOutput += `\nspawn error: ${error.message}`
    })
    child.once('exit', (code, signal) => {
      this.exited = { code, signal }
      if (this.child === child) {
        this.ready = false
        this.child = undefined
      }
    })
    await this.waitReady(child, this.options.readyTimeoutMs ?? READY_TIMEOUT_MS)
    this.ready = true
  }

  /** Start the runtime if needed and resolve once its control endpoint accepts connections. */
  async ensureStarted(): Promise<void> {
    if (this.ready && this.child !== undefined && this.exited === undefined) return
    if (this.starting !== undefined) return this.starting
    this.starting = this.start().finally(() => { this.starting = undefined })
    return this.starting
  }

  /** Remove socket paths after a stop (best effort). */
  private cleanupEndpoint(): void {
    try {
      if (existsSync(this.endpointPath) && !statSync(this.endpointPath).isDirectory()) unlinkSync(this.endpointPath)
    } catch { /* best effort */ }
  }

  /** Stop the runtime process (plugin unload, tests). */
  async stop(): Promise<void> {
    this.stopping = true
    this.ready = false
    const child = this.child
    this.child = undefined
    if (child !== undefined && this.exited === undefined) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (this.exited === undefined) child.kill('SIGKILL')
          resolve()
        }, 2000)
        child.once('exit', () => { clearTimeout(timer); resolve() })
        try { child.kill('SIGTERM') } catch { clearTimeout(timer); resolve() }
      })
    }
    this.cleanupEndpoint()
  }
}

/** Control endpoint path a bundled runtime uses inside `dir`. */
export function bundledEndpointPath(dir: string, platform: NodeJS.Platform = process.platform): string {
  return endpointPathFor(dir, platform)
}

