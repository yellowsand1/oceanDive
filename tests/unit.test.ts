import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isSkillName } from '@deepseek-ai/dsh-skill'
import {
  CHECK_PLATFORMS, Config, DEFAULT_CHECK_CONFIG, OCEANDIVE_SKILL, OCEANDIVE_SKILL_CONTENT, OCEANDIVE_SKILL_NAME,
  OCEANDIVE_TOOL_NAMES, OceanDiveProtocolError, controlEndpointFile, controlSocketPath, defaultRuntimeDir, jpegSize,
  parseActResult, parseAnswer, parseAnswers, parseObservation, parseTask, parseTasks, readRunHistory, resolveConfig,
} from '../src/index.ts'
import { fakeJpeg } from './helpers.ts'

function jpegWithSegments(segments: Buffer[], width: number, height: number): Buffer {
  const sof = Buffer.from([
    0xff, 0xc2, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ])
  return Buffer.concat([Buffer.from([0xff, 0xd8]), ...segments, sof, Buffer.from([0xff, 0xd9])])
}

describe('jpegSize', () => {
  it('reads the frame size from a baseline SOF0 header', () => {
    expect(jpegSize(fakeJpeg(1280, 800))).toEqual({ width: 1280, height: 800 })
    expect(jpegSize(fakeJpeg(1, 1))).toEqual({ width: 1, height: 1 })
    expect(jpegSize(fakeJpeg(65535, 32768))).toEqual({ width: 65535, height: 32768 })
  })

  it('skips APPn, COM, DQT, DHT and fill bytes, and reads progressive SOF2', () => {
    const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x06, 0x4a, 0x46, 0x49, 0x46])
    const dqt = Buffer.from([0xff, 0xdb, 0x00, 0x04, 0x00, 0x01])
    const dht = Buffer.from([0xff, 0xc4, 0x00, 0x03, 0x00]) // 0xC4 is not a frame header
    const com = Buffer.from([0xff, 0xfe, 0x00, 0x04, 0x68, 0x69])
    const fill = Buffer.from([0xff, 0xff])
    expect(jpegSize(jpegWithSegments([app0, dqt, dht, com, fill], 640, 480))).toEqual({ width: 640, height: 480 })
  })

  it('returns null for anything that is not a readable JPEG frame header', () => {
    expect(jpegSize(new Uint8Array())).toBeNull()
    expect(jpegSize(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBeNull() // PNG
    expect(jpegSize(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))).toBeNull() // SOI + EOI
    expect(jpegSize(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x00]))).toBeNull() // truncated segment
    expect(jpegSize(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x08]))).toBeNull() // SOS before any SOF
    expect(jpegSize(Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x04, 0x08]))).toBeNull() // SOF too short
    expect(jpegSize(fakeJpeg(0, 100))).toBeNull()
    expect(jpegSize(Buffer.from([0xff, 0xd8, 0x00, 0x00]))).toBeNull() // fill byte followed by a non-marker
  })
})

describe('config', () => {
  it('fills every default', () => {
    expect(resolveConfig({})).toEqual({
      port: 8765,
      timeoutMs: 120000,
      skill: true,
      runtime: {
        backend: 'bundled',
        python: 'python3',
        dir: defaultRuntimeDir(),
        bootstrap: true,
        allowDrive: false,
        confirmations: true,
        excludeBundleIds: [],
      },
      check: { ...DEFAULT_CHECK_CONFIG },
    })
    expect(DEFAULT_CHECK_CONFIG).toEqual({
      confirmations: true, threshold: 0.6, levels: 5, platform: 'auto', fastPath: true, timeoutMs: 2500,
    })
    expect(resolveConfig().check).toEqual(DEFAULT_CHECK_CONFIG)
  })

  it('merges partial overrides with defaults', () => {
    const resolved = resolveConfig({
      port: 9000, socketPath: '/tmp/x.sock', timeoutMs: 1500, skill: false,
      check: { platform: 'windows', threshold: 0.8, confirmations: false },
    })
    expect(resolved).toEqual({
      port: 9000,
      socketPath: '/tmp/x.sock',
      timeoutMs: 1500,
      skill: false,
      runtime: {
        backend: 'external',
        python: 'python3',
        dir: defaultRuntimeDir(),
        bootstrap: true,
        allowDrive: false,
        confirmations: true,
        excludeBundleIds: [],
      },
      check: { confirmations: false, threshold: 0.8, levels: 5, platform: 'windows', fastPath: true, timeoutMs: 2500 },
    })
    expect(resolveConfig({ check: { levels: 10, fastPath: false, timeoutMs: 100 } }).check).toMatchObject({
      levels: 10, fastPath: false, timeoutMs: 100,
    })
  })

  it('resolves the bundled runtime configuration', () => {
    const resolved = resolveConfig({
      runtime: {
        backend: 'external', python: '/opt/python3.11', dir: '/tmp/ocean-runtime', bootstrap: false,
        allowDrive: true, confirmations: false, provider: 'openrouter:google/gemini-3.1-flash-lite', decider: 'local',
        display: 1, excludeBundleIds: ['com.example.Bank'], fps: 2.5, maxEdge: 1600, jpegQuality: 80,
        captureBackend: 'mss', maxTurns: 4, maxSeconds: 90, maxTokens: 512, framesPerTurn: 2,
        riskThreshold: 0.75, riskTimeoutMs: 1200, riskCheck: 'off', riskFastPath: false,
        ringSize: 16, changeThreshold: 4.5, heartbeatS: 5, logSessions: true,
      },
    })
    expect(resolved.runtime).toEqual({
      backend: 'external', python: '/opt/python3.11', dir: '/tmp/ocean-runtime', bootstrap: false,
      allowDrive: true, confirmations: false, provider: 'openrouter:google/gemini-3.1-flash-lite', decider: 'local',
      display: 1, excludeBundleIds: ['com.example.Bank'], fps: 2.5, maxEdge: 1600, jpegQuality: 80,
      captureBackend: 'mss', maxTurns: 4, maxSeconds: 90, maxTokens: 512, framesPerTurn: 2,
      riskThreshold: 0.75, riskTimeoutMs: 1200, riskCheck: 'off', riskFastPath: false,
      ringSize: 16, changeThreshold: 4.5, heartbeatS: 5, logSessions: true,
    })
    expect(resolveConfig({
      runtime: { provider: 'dsh:deepseek-flash', dshLlmProvider: 'deepseek' },
    }).runtime).toMatchObject({ provider: 'dsh:deepseek-flash', dshLlmProvider: 'deepseek' })
    expect(resolveConfig({ runtime: { dshLlmProvider: 'deepseek' } }).runtime)
      .toMatchObject({ dshLlmProvider: 'deepseek' })
    expect(resolveConfig({
      runtime: { dshLlmProvider: 'deepseek', decider: 'structured:dsh:deepseek-flash' },
    }).runtime).toMatchObject({ dshLlmProvider: 'deepseek', decider: 'structured:dsh:deepseek-flash' })
    expect(resolveConfig({ runtime: { allowDrive: true } }).runtime).toMatchObject({ backend: 'bundled', allowDrive: true })
    expect(resolveConfig({ socketPath: '/tmp/x.sock', runtime: { backend: 'bundled', dir: '/tmp/rt' } }).runtime)
      .toMatchObject({ backend: 'external', dir: '/tmp/rt' })
    expect(defaultRuntimeDir({ DSH_HOME: '/tmp/dsh-home' })).toBe('/tmp/dsh-home/oceandive/runtime')
    expect(defaultRuntimeDir({})).toMatch(/[/\\]\.cache[/\\]oceanDive[/\\]runtime$/)
  })

  it('rejects invalid values with a clear message', () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ port: 0 }, /"port"/],
      [{ port: 70000 }, /"port"/],
      [{ port: 8765.5 }, /"port"/],
      [{ timeoutMs: 10 }, /"timeoutMs"/],
      [{ socketPath: '' }, /"socketPath"/],
      [{ skill: 'yes' }, /"skill"/],
      [{ check: { platform: 'bsd' } }, /check\.platform/],
      [{ check: { threshold: 1.5 } }, /check\.threshold/],
      [{ check: { threshold: NaN } }, /check\.threshold/],
      [{ check: { levels: 1 } }, /check\.levels/],
      [{ check: { levels: 11 } }, /check\.levels/],
      [{ check: { confirmations: 1 } }, /check\.confirmations/],
      [{ check: { fastPath: 'no' } }, /check\.fastPath/],
      [{ check: { timeoutMs: 10 } }, /check\.timeoutMs/],
      [{ runtime: { backend: 'other' } }, /runtime\.backend/],
      [{ runtime: { python: '' } }, /runtime\.python/],
      [{ runtime: { dir: '  ' } }, /runtime\.dir/],
      [{ runtime: { bootstrap: 'yes' } }, /runtime\.bootstrap/],
      [{ runtime: { allowDrive: 1 } }, /runtime\.allowDrive/],
      [{ runtime: { confirmations: 'no' } }, /runtime\.confirmations/],
      [{ runtime: { provider: '' } }, /runtime\.provider/],
      [{ runtime: { decider: 5 } }, /runtime\.decider/],
      [{ runtime: { provider: 'dsh:' } }, /runtime\.provider/],
      [{ runtime: { provider: 'dsh:deepseek-flash' } }, /dshLlmProvider/],
      [{ runtime: { provider: 'dsh:deepseek-flash', dshLlmProvider: '' } }, /runtime\.dshLlmProvider/],
      [{ runtime: { decider: 'structured:dsh:' } }, /runtime\.decider/],
      [{ runtime: { decider: 'structured:dsh:deepseek-flash' } }, /dshLlmProvider/],
      [{ runtime: { display: -1 } }, /runtime\.display/],
      [{ runtime: { display: 1.5 } }, /runtime\.display/],
      [{ runtime: { excludeBundleIds: 'com.example.App' } }, /runtime\.excludeBundleIds/],
      [{ runtime: { excludeBundleIds: [''] } }, /runtime\.excludeBundleIds/],
      [{ runtime: { fps: 0.01 } }, /runtime\.fps/],
      [{ runtime: { fps: 60 } }, /runtime\.fps/],
      [{ runtime: { fps: NaN } }, /runtime\.fps/],
      [{ runtime: { maxEdge: 100 } }, /runtime\.maxEdge/],
      [{ runtime: { maxEdge: 5000 } }, /runtime\.maxEdge/],
      [{ runtime: { jpegQuality: 0 } }, /runtime\.jpegQuality/],
      [{ runtime: { jpegQuality: 101 } }, /runtime\.jpegQuality/],
      [{ runtime: { jpegQuality: 80.5 } }, /runtime\.jpegQuality/],
      [{ runtime: { captureBackend: 'quartz' } }, /runtime\.captureBackend/],
      [{ runtime: { maxTurns: -1 } }, /runtime\.maxTurns/],
      [{ runtime: { maxTurns: 101 } }, /runtime\.maxTurns/],
      [{ runtime: { maxSeconds: 0 } }, /runtime\.maxSeconds/],
      [{ runtime: { maxSeconds: NaN } }, /runtime\.maxSeconds/],
      [{ runtime: { maxTokens: 32 } }, /runtime\.maxTokens/],
      [{ runtime: { maxTokens: 9000 } }, /runtime\.maxTokens/],
      [{ runtime: { framesPerTurn: 0 } }, /runtime\.framesPerTurn/],
      [{ runtime: { framesPerTurn: 9 } }, /runtime\.framesPerTurn/],
      [{ runtime: { riskThreshold: 1.2 } }, /runtime\.riskThreshold/],
      [{ runtime: { riskTimeoutMs: 50 } }, /runtime\.riskTimeoutMs/],
      [{ runtime: { riskTimeoutMs: 60001 } }, /runtime\.riskTimeoutMs/],
      [{ runtime: { riskCheck: 'always' } }, /runtime\.riskCheck/],
      [{ runtime: { riskFastPath: 'yes' } }, /runtime\.riskFastPath/],
      [{ runtime: { ringSize: 0 } }, /runtime\.ringSize/],
      [{ runtime: { ringSize: 65 } }, /runtime\.ringSize/],
      [{ runtime: { ringSize: 1.5 } }, /runtime\.ringSize/],
      [{ runtime: { changeThreshold: -1 } }, /runtime\.changeThreshold/],
      [{ runtime: { changeThreshold: 256 } }, /runtime\.changeThreshold/],
      [{ runtime: { heartbeatS: 0 } }, /runtime\.heartbeatS/],
      [{ runtime: { heartbeatS: 61 } }, /runtime\.heartbeatS/],
      [{ runtime: { logSessions: 'yes' } }, /runtime\.logSessions/],
    ]
    for (const [config, pattern] of cases) {
      expect(() => resolveConfig(config as never), JSON.stringify(config)).toThrow(RangeError)
      expect(() => resolveConfig(config as never), JSON.stringify(config)).toThrow(pattern)
    }
  })

  it('exposes a Schemastery schema that resolves the same defaults', () => {
    // Schemastery schemas are callable: calling one resolves defaults like Cordis does.
    const resolved = (Config as unknown as (value: unknown) => unknown)({})
    expect(resolved).toEqual(resolveConfig({}))
    expect(CHECK_PLATFORMS).toEqual(['auto', 'macos', 'windows', 'linux'])
  })
})

describe('protocol validators', () => {
  const task = { task_id: 1, title: 'T', state: 'active', notes: ['n'], origin: 'user' }

  it('accepts well-formed payloads', () => {
    expect(parseTask(task)).toEqual(task)
    expect(parseTasks([task])).toEqual([task])
    expect(parseTask({ ...task, origin: undefined, notes: undefined })).toEqual({ task_id: 1, title: 'T', state: 'active', notes: [], origin: 'model' })
    expect(parseActResult(['click 1 2 (ok)'])).toEqual(['click 1 2 (ok)'])
    expect(parseObservation({ jpeg: 'AA==', seq: 1, label: 'Listening', mode: 'background', tasks: [task] })).toEqual({
      jpeg: 'AA==', seq: 1, label: 'Listening', mode: 'background', tasks: [task],
    })
    const answer = {
      name: 'risk', kind: 'score', probability: null, choice: null, probabilities: null, score: 3,
      latency_ms: 0.5, backend: 'local', confidence: null,
    }
    expect(parseAnswer(answer)).toEqual(answer)
    expect(parseAnswers([answer])).toEqual([answer])
    expect(parseAnswer({ name: 'x', kind: 'choice', choice: 'a', probabilities: { a: 1, b: 0 } }).probabilities).toEqual({ a: 1, b: 0 })
  })

  it('rejects malformed payloads with OceanDiveProtocolError', () => {
    const bad: [unknown, RegExp][] = [
      [null, /not an object/],
      [{ ...task, task_id: 'one' }, /task_id/],
      [{ ...task, task_id: 1.5 }, /integer/],
      [{ ...task, notes: 'n' }, /notes/],
      [{ ...task, notes: [1] }, /notes/],
      [{ ...task, origin: 'robot' }, /origin/],
      [{ ...task, title: 5 }, /title/],
    ]
    for (const [value, pattern] of bad) {
      expect(() => parseTask(value), JSON.stringify(value)).toThrow(OceanDiveProtocolError)
      expect(() => parseTask(value), JSON.stringify(value)).toThrow(pattern)
    }
    expect(() => parseTasks({})).toThrow(/not an array/)
    expect(() => parseActResult(['ok', 2])).toThrow(/list of strings/)
    expect(() => parseObservation({ jpeg: 'AA==', seq: 1, label: 'x', mode: 'background', tasks: 'none' })).toThrow(/not an array/)
    expect(() => parseObservation({ seq: 1, label: 'x', mode: 'background', tasks: [] })).toThrow(/jpeg/)
    expect(() => parseObservation({ jpeg: 5, seq: 1, label: 'x', mode: 'background', tasks: [] })).toThrow(/jpeg/)
    expect(() => parseObservation({ jpeg: 'AA==', seq: '1', label: 'x', mode: 'background', tasks: [] })).toThrow(/seq/)
    expect(() => parseAnswer({ name: 'x', kind: 'score', score: 'high' })).toThrow(/score/)
    expect(() => parseAnswer({ name: 'x', kind: 'choice', probabilities: { a: 'no' } })).toThrow(/probabilities/)
    expect(() => parseAnswer({ name: 'x', kind: 'predicate', probability: Number.NaN })).toThrow(/probability/)
    expect(() => parseAnswers('nope')).toThrow(/not an array/)
  })

  it('builds the documented control endpoint paths', () => {
    expect(controlSocketPath(8765, '/home/u')).toBe('/home/u/.freefall/control-8765.sock')
    expect(controlEndpointFile(9000, '/home/u')).toBe('/home/u/.freefall/control-9000.json')
  })
})

describe('runtime Skill', () => {
  it('is a valid runtime skill that names every tool', () => {
    expect(isSkillName(OCEANDIVE_SKILL_NAME)).toBe(true)
    expect(OCEANDIVE_SKILL.name).toBe(OCEANDIVE_SKILL_NAME)
    expect(OCEANDIVE_SKILL.source).toBe('runtime')
    expect(OCEANDIVE_SKILL.content).toBe(OCEANDIVE_SKILL_CONTENT)
    expect(OCEANDIVE_SKILL.description.endsWith('.')).toBe(true)
    expect(OCEANDIVE_SKILL_CONTENT.length).toBeGreaterThan(2000)
    for (const name of OCEANDIVE_TOOL_NAMES) expect(OCEANDIVE_SKILL_CONTENT).toContain(name)
    expect(OCEANDIVE_TOOL_NAMES).toHaveLength(12)
    for (const name of OCEANDIVE_TOOL_NAMES) expect(name.startsWith('oceandive_')).toBe(true)
  })
})

describe('history reader', () => {
  it('reads recent valid events from runs/*.jsonl, skipping malformed lines and capping the limit', () => {
    const dir = mkdtempSync(join(tmpdir(), 'od-history-test-'))
    try {
      expect(readRunHistory(join(dir, 'missing'))).toEqual({ enabled: false, files: 0, events: [] })
      mkdirSync(join(dir, 'runs'))
      writeFileSync(join(dir, 'runs', 'a.jsonl'), [
        JSON.stringify({ t: 1, type: 'session', provider: 'p' }),
        'not json',
        JSON.stringify({ t: 2, type: 'task_start', task_id: 1 }),
        JSON.stringify({ noType: true }),
        '',
      ].join('\n'))
      writeFileSync(join(dir, 'runs', 'b.jsonl'), `${JSON.stringify({ t: 3, type: 'run_done', status: 'done' })}\n{"t":4,"ty`)
      const result = readRunHistory(join(dir, 'runs'), 2)
      expect(result).toEqual({
        enabled: true,
        files: 2,
        events: [
          { t: 2, type: 'task_start', task_id: 1 },
          { t: 3, type: 'run_done', status: 'done' },
        ],
      })
      expect(readRunHistory(join(dir, 'runs'), 1).events).toEqual([{ t: 3, type: 'run_done', status: 'done' }])
      expect(readRunHistory(join(dir, 'runs'), 200).events).toHaveLength(3)
      // Type and session filters narrow events/files without changing the limit semantics.
      expect(readRunHistory(join(dir, 'runs'), 50, { type: 'task_start' }).events)
        .toEqual([{ t: 2, type: 'task_start', task_id: 1 }])
      expect(readRunHistory(join(dir, 'runs'), 50, { session: 'b' })).toEqual({
        enabled: true, files: 1, events: [{ t: 3, type: 'run_done', status: 'done' }],
      })
      expect(readRunHistory(join(dir, 'runs'), 50, { session: 'b.jsonl' }).files).toBe(1)
      expect(readRunHistory(join(dir, 'runs'), 50, { session: 'a', type: 'session' }).events)
        .toEqual([{ t: 1, type: 'session', provider: 'p' }])
      expect(readRunHistory(join(dir, 'runs'), 50, { session: 'missing' })).toEqual({ enabled: false, files: 0, events: [] })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
