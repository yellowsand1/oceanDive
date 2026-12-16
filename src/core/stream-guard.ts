/** Run each streamed line once. Port of freefall `brain/stream_guard.py`.
 *
 * A planner's reply reaches the brain as text deltas, and the brain runs each
 * command line as soon as it is complete. Transports can hand over the same
 * text twice: a chunk delivered again, chunks out of order, a reconnect or a
 * retried turn that starts the reply over. Without a guard the parser would
 * see `click 10 20` twice and click twice.
 *
 * `Delta` chunks carry a text, its offset in the reply and the attempt it
 * belongs to. Plain `string` deltas carry no position and pass through
 * unchanged: the model may write the same line twice on purpose.
 */

export const MAX_PENDING = 256 // chunks waiting for a gap; beyond this the stream is broken

/** A text delta that says where it belongs: `offset` is its position in the reply for this `attempt`. */
export interface Delta {
  text: string
  offset: number
  attempt: number
}

export class StreamGuard {
  text = '' // what was passed on: the reply as the parser sees it
  attempt = 0
  private _got = '' // this attempt's text, contiguous from offset 0
  private _pending = new Map<number, string>() // offset -> text, ahead of a gap
  repeats = 0 // chunks dropped as already seen
  reordered = 0 // chunks that waited for an earlier one
  restarts = 0 // attempts after the first
  diverged: string | null = null // why the stream cannot be trusted

  /** Chunks still waiting for a gap that was never filled. */
  get missing(): number {
    return this._pending.size
  }

  /** The new text to pass on ("" when the chunk adds nothing yet). */
  feed(chunk: string | Delta): string {
    if (this.diverged !== null) return ''
    if (typeof chunk === 'string') {
      this._got += chunk
      return this._emit()
    }
    if (chunk.attempt < this.attempt) {
      this.repeats += 1 // a late chunk from an attempt that was replaced
      return ''
    }
    if (chunk.attempt > this.attempt) {
      this.attempt = chunk.attempt
      this.restarts += 1
      this._got = ''
      this._pending.clear()
    }
    const o = chunk.offset
    const s = chunk.text
    if (o < 0) return this._stop('a chunk with a negative offset')
    const end = o + s.length
    const have = this._got.length
    if (end <= have) {
      if (this._got.slice(o, end) !== s) return this._stop('the same part of the reply arrived with different text')
      this.repeats += 1
      return ''
    }
    if (o > have) {
      if (this._pending.get(o) !== undefined && this._pending.get(o) !== s) {
        return this._stop('the same part of the reply arrived with different text')
      }
      if (this._pending.has(o)) {
        this.repeats += 1
        return ''
      }
      if (this._pending.size >= MAX_PENDING) return this._stop('too many chunks out of order')
      this._pending.set(o, s)
      this.reordered += 1
      return ''
    }
    if (this._got.slice(o) !== s.slice(0, have - o)) return this._stop('the same part of the reply arrived with different text')
    this._got += s.slice(have - o)
    this._drain()
    return this._emit()
  }

  private _drain(): void {
    while (this._pending.size > 0) {
      const have = this._got.length
      const ready = [...this._pending.keys()].filter((o) => o <= have).sort((a, b) => a - b)
      if (ready.length === 0) return
      for (const o of ready) {
        const s = this._pending.get(o)!
        this._pending.delete(o)
        if (o + s.length <= this._got.length) {
          if (this._got.slice(o, o + s.length) !== s) {
            this._stop('the same part of the reply arrived with different text')
            return
          }
          continue
        }
        if (this._got.slice(o) !== s.slice(0, this._got.length - o)) {
          this._stop('the same part of the reply arrived with different text')
          return
        }
        this._got += s.slice(this._got.length - o)
      }
    }
  }

  private _emit(): string {
    if (this.diverged !== null) return ''
    const n = this.text.length
    if (this._got.length <= n) {
      if (this.text.slice(0, this._got.length) !== this._got) {
        return this._stop('the model started its reply over with different lines')
      }
      return ''
    }
    if (this._got.slice(0, n) !== this.text) {
      return this._stop('the model started its reply over with different lines')
    }
    const fresh = this._got.slice(n)
    this.text = this._got
    return fresh
  }

  private _stop(why: string): string {
    this.diverged = why
    this._pending.clear()
    return ''
  }
}
