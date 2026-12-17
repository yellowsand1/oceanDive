/**
 * Cordis probe plugin for scripts/dsh-real-llm-smoke.mjs (opt-in, needs model credentials).
 *
 * Unlike tests/dsh/probe-bundled.mjs this probe does NOT register a fake LLM
 * adapter: the bundled runtime routes its planner and structured decider
 * through dsh's real `ctx.llm` service and the provider configured in the
 * isolated profile (for example deepseek-official with DEEPSEEK_API_KEY).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

export const name = 'oceandive-real-llm-probe'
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
        entry.blocks = result.content.map((block) => (block.type === 'text'
          ? { type: 'text', text: block.text }
          : { type: block.type }))
      } catch (error) {
        entry.threw = error && error.stack ? error.stack : String(error)
      }
      report.calls.push(entry)
      flush()
      return entry
    }

    await call('oceandive_observe', { include_image: false })
    await call('oceandive_decide', {
      decider: 'structured:dsh:deepseek-flash',
      questions: [{ name: 'screen_visible', kind: 'predicate', instructions: 'Is a screen image attached to this request?' }],
    })
    await call('oceandive_run_task', {
      text: 'Do not click or type anything. Reply with only a done line that says the screen looks fine.',
    })
    // Poll with the public tool until the real planner finishes (done or stopped).
    for (let attempt = 0; attempt < 60; attempt++) {
      const status = await call('oceandive_task_status', { task_id: 1 })
      const text = status.blocks.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
      let parsed = null
      try { parsed = JSON.parse(text) } catch { /* keep polling */ }
      if (parsed && parsed.state !== 'active' && parsed.state !== 'queued') break
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
    await call('oceandive_history', { limit: 20, type: 'task_start' })
    report.events = readEvents(eventsPath)
    report.done = true
    flush()
    console.log('[dsh-real-llm] probe done')
  } catch (error) {
    report.error = error && error.stack ? error.stack : String(error)
    flush()
    console.error('[dsh-real-llm] probe failed:', report.error)
  }
}
