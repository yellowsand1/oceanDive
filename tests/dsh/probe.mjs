/**
 * Cordis probe plugin used by scripts/dsh-integration.mjs and CI.
 *
 * It runs inside a real dsh profile next to the oceanDive service. It starts a
 * fake Freefall control server (unix socket, NDJSON, same protocol as the
 * brain), drives every oceandive_* tool through the real `ctx.tools.execute`
 * pipeline and writes a JSON report for the driver to assert on.
 */
import { createServer } from 'node:net'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'

export const name = 'oceandive-integration-probe'
export const inject = ['tools', 'skills', 'oceandive']

export async function apply(ctx) {
  const socketPath = process.env.OCEANDIVE_PROBE_SOCKET
  const reportPath = process.env.OCEANDIVE_PROBE_REPORT
  const report = { service: null, tools: [], skill: null, calls: [], error: null, done: false }
  const flush = () => {
    if (reportPath) writeFileSync(reportPath, JSON.stringify(report, null, 2))
  }
  flush()

  try {
    if (!socketPath || !reportPath) throw new Error('OCEANDIVE_PROBE_SOCKET and OCEANDIVE_PROBE_REPORT must be set')
    const jpeg = readFileSync(new URL('../fixtures/frame-1280x800.jpg', import.meta.url)).toString('base64')
    const task = (id, title, state, origin) => ({ task_id: id, title, state, notes: ['note'], origin })

    try { unlinkSync(socketPath) } catch {}
    const server = createServer((socket) => {
      let buf = ''
      socket.setEncoding('utf8')
      socket.on('data', (chunk) => {
        buf += chunk
        const nl = buf.indexOf('\n')
        if (nl < 0) return
        const req = JSON.parse(buf.slice(0, nl))
        let reply
        if (req.op === 'observe') {
          reply = { value: { jpeg, seq: 3, label: 'Listening', mode: 'background', tasks: [task(1, 'T', 'active', 'user')] } }
        } else if (req.op === 'act') {
          reply = { value: req.lines.map((line) => `${line} (ok)`) }
        } else if (req.op === 'decide') {
          reply = {
            value: req.questions.map((q) => ({
              name: q.name, kind: q.kind, probability: null, choice: q.options ? q.options[0] : null,
              probabilities: null, score: null, latency_ms: 5, backend: 'local', confidence: null,
            })),
          }
        } else if (req.op === 'run_task') {
          reply = { value: task(2, req.text, 'queued', 'model') }
        } else if (req.op === 'task_status') {
          reply = { value: task(req.id, 'T', 'active', 'user') }
        } else if (req.op === 'tasks') {
          reply = { value: [task(1, 'T', 'active', 'user')] }
        } else if (req.op === 'stop') {
          reply = { value: { stopped: true } }
        } else if (req.op === 'set_mode') {
          reply = { value: { mode: req.mode } }
        } else {
          reply = { error: 'unknown operation' }
        }
        socket.end(JSON.stringify(reply) + '\n')
      })
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, resolve)
    })
    ctx.effect(() => () => { server.close() })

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
    await call('oceandive_run_task', { text: 'Find Jev in the browser' })
    await call('oceandive_task_status', { task_id: 1 })
    await call('oceandive_tasks', {})
    await call('oceandive_set_mode', { mode: 'dry-run' })
    await call('oceandive_set_mode', { mode: 'turbo' })
    await call('oceandive_stop', {})
    await call('oceandive_history', {})

    report.done = true
    flush()
    console.log('[dsh-integration] probe done')
  } catch (error) {
    report.error = error && error.stack ? error.stack : String(error)
    flush()
    console.error('[dsh-integration] probe failed:', report.error)
  }
}
