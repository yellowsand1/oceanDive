/**
 * Cordis probe plugin used by scripts/dsh-integration.mjs --bundled and CI.
 *
 * Unlike tests/dsh/probe.mjs (which talks to a fake control socket), this probe
 * lets OceanDiveService start its own bundled Freefall Python runtime. The
 * runtime uses a still frame and a recording input backend (environment hooks
 * set by the driver), so no screen is read and no OS input events are posted.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

export const name = 'oceandive-integration-probe'
export const inject = ['tools', 'skills', 'oceandive']

function readEvents(path) {
  if (!path || !existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

export async function apply(ctx) {
  const reportPath = process.env.OCEANDIVE_PROBE_REPORT
  const eventsPath = process.env.OCEANDIVE_PROBE_EVENTS
  const report = { service: null, tools: [], skill: null, calls: [], events: [], error: null, done: false }
  const flush = () => {
    if (reportPath) writeFileSync(reportPath, JSON.stringify(report, null, 2))
  }
  flush()

  try {
    if (!reportPath) throw new Error('OCEANDIVE_PROBE_REPORT must be set')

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

    report.done = true
    flush()
    console.log('[dsh-integration] bundled probe done')
  } catch (error) {
    report.error = error && error.stack ? error.stack : String(error)
    flush()
    console.error('[dsh-integration] bundled probe failed:', report.error)
  }
}
