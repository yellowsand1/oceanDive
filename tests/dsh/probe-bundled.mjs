/**
 * Cordis probe plugin used by scripts/dsh-integration.mjs --bundled and CI.
 *
 * Unlike tests/dsh/probe.mjs (which talks to a fake control socket), this probe
 * lets OceanDiveService start its own bundled Freefall Python runtime. The
 * runtime uses a still frame and a recording input backend (environment hooks
 * set by the driver), so no screen is read and no OS input events are posted.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'

export const name = 'oceandive-integration-probe'
export const inject = ['tools', 'skills', 'oceandive', 'llm']

class FakePlannerAdapter extends LlmAdapter {
  constructor() {
    super()
    this.calls = []
  }

  providerInfo(provider) {
    return { id: provider, name: 'OceanDive Fake Planner' }
  }

  async resolveModel(provider, model) {
    return { provider, id: model, name: model, inputModalities: ['text', 'image'] }
  }

  async *stream(options) {
    const texts = []
    const images = []
    for (const message of options.messages ?? []) {
      for (const block of message.content ?? []) {
        if (block.type === 'text') texts.push(block.text)
        if (block.type === 'image') {
          images.push({ attachmentId: block.attachment?.attachmentId, mediaType: block.attachment?.mediaType })
        }
      }
    }
    const system = options.system ?? ''
    const lastUser = [...(options.messages ?? [])].reverse().find((message) => message.role === 'user')
    const lastText = (lastUser?.content ?? [])
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
    this.calls.push({
      provider: options.provider,
      model: options.model,
      system,
      roles: (options.messages ?? []).map((message) => message.role),
      text: texts.join('\n'),
      images,
    })
    let reply = 'done "fake dsh planner done"'
    if (system.includes('Return only JSON')) {
      try {
        const payload = JSON.parse(lastText)
        if (Array.isArray(payload.questions)) {
          reply = JSON.stringify({
            answers: payload.questions.map((question) => question.type === 'predicate'
              ? { name: question.name, type: 'predicate', probability: 0.9 }
              : question.type === 'choice'
                ? {
                    name: question.name, type: 'choice', choice: question.options[0],
                    probabilities: Object.fromEntries(question.options.map((option) => [option, option === question.options[0] ? 0.9 : 0.1])),
                  }
                : { name: question.name, type: 'score', score: 0 }),
          })
        }
      } catch { /* keep the planner reply */ }
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 6 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function readEvents(path) {
  if (!path || !existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

export async function apply(ctx) {
  const reportPath = process.env.OCEANDIVE_PROBE_REPORT
  const eventsPath = process.env.OCEANDIVE_PROBE_EVENTS
  const report = { service: null, tools: [], skill: null, calls: [], events: [], llmCalls: [], error: null, done: false }
  const flush = () => {
    if (reportPath) writeFileSync(reportPath, JSON.stringify(report, null, 2))
  }
  flush()

  try {
    if (!reportPath) throw new Error('OCEANDIVE_PROBE_REPORT must be set')
    const fakeLlm = new FakePlannerAdapter()
    const disposeAdapter = ctx.llm.registerAdapter(['oceandive-fake'], fakeLlm)
    ctx.effect(() => disposeAdapter)

    report.service = { type: typeof ctx.oceandive, observe: typeof ctx.oceandive.observe }
    report.tools = ctx.tools.schemas().map((tool) => tool.name).filter((n) => n.startsWith('oceandive_')).sort()
    const skill = await ctx.skills.get('oceandive')
    report.skill = skill ? { name: skill.name, source: skill.source, chars: skill.content.length } : null

    async function call(toolName, args) {
      const entry = { name: toolName, args, isError: false, error: null, blocks: [] }
      try {
        const batch = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: `call-${report.calls.length}`,
            name: toolName,
            arguments: JSON.stringify(args),
          }],
          signal: new AbortController().signal,
        })
        const result = batch.results[0].result
        entry.isError = Boolean(result.isError)
        entry.error = result.isError ? result.error?.message ?? String(result.error) : null
        entry.blocks = result.content.map((block) => block.type === 'text'
          ? { type: 'text', text: block.text }
          : { type: block.type, attachment: block.attachment ?? null })
      } catch (error) {
        entry.threw = error && error.stack ? error.stack : String(error)
      }
      report.calls.push(entry)
    }

    await call('oceandive_check', { lines: ['click 10 20', 'type "send Bob the report"', 'type "sudo rm -rf /"'] })
    await call('oceandive_observe', {})
    await call('oceandive_instant', { text: 'scroll down' })
    await call('oceandive_act', { lines: ['click 10 20'] })
    await call('oceandive_point', { instruction: 'Click the "Apply" button' })
    await call('oceandive_decide', { questions: [{ name: 'q', kind: 'choice', instructions: 'pick', options: ['A', 'B'] }] })
    await call('oceandive_decide', { questions: [{ name: 'q', kind: 'choice', instructions: 'pick' }] })
    await call('oceandive_set_mode', { mode: 'drive' })
    await call('oceandive_act', { lines: ['click 10 20', 'type "send Bob the report"'] })
    report.events = readEvents(eventsPath)
    await call('oceandive_run_task', { text: 'scroll down' })
    await new Promise((resolve) => setTimeout(resolve, 1000))
    await call('oceandive_task_status', { task_id: 1 })
    await call('oceandive_tasks', {})
    await call('oceandive_set_mode', { mode: 'dry-run' })
    await call('oceandive_set_mode', { mode: 'turbo' })
    await call('oceandive_stop', {})
    await call('oceandive_set_mode', { mode: 'drive' })
    await call('oceandive_run_task', { text: 'look at the screen and prove the dsh model bridge works' })
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && fakeLlm.calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 100))
    await call('oceandive_task_status', { task_id: 2 })
    await call('oceandive_decide', {
      decider: 'structured:dsh:fake-planner',
      questions: [{ name: 'visible', kind: 'predicate', instructions: 'Is the screen visible?' }],
    })
    await call('oceandive_stop', {})
    await call('oceandive_history', { limit: 20 })
    report.llmCalls = fakeLlm.calls
    report.events = readEvents(eventsPath)

    report.done = true
    flush()
    console.log('[dsh-integration] bundled probe done')
  } catch (error) {
    report.error = error && error.stack ? error.stack : String(error)
    flush()
    console.error('[dsh-integration] bundled probe failed:', report.error)
  }
}
