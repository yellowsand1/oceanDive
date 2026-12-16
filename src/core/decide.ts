/** Decider contract: bounded, typed judgments answered by a fast backend.
 * Port of freefall `decide/base.py`: question builders and answer shapes.
 */

export type QuestionKind = 'predicate' | 'choice' | 'score'

/** One typed question the decision backend answers. */
export interface Question {
  name: string
  kind: QuestionKind
  instructions: string
  options?: string[] | null
  levels?: number | null
}

/** One typed answer (`decide/base.py: Answer`). */
export interface Answer {
  name: string
  kind: string
  probability: number | null
  choice: string | null
  probabilities: Record<string, number> | null
  score: number | null
  latency_ms: number
  backend: string
  confidence: number | null
}

/** Options a decision call carries: text context, screen frames and state. */
export interface DecideOptions {
  text?: string
  images?: readonly unknown[]
  state?: Record<string, unknown> | null
}

/** A decision backend. `text_only` means it cannot see frames. */
export interface Decider {
  name: string
  text_only?: boolean
  decide(questions: Question[], options?: DecideOptions): Promise<Answer[]>
}

/** An answer with nothing usable: fails closed, so the safety gate asks. */
export class MalformedDecision extends Error {
  override readonly name = 'MalformedDecision'
}

function answer(name: string, kind: string, backend: string): Answer {
  return {
    name,
    kind,
    probability: null,
    choice: null,
    probabilities: null,
    score: null,
    latency_ms: 0,
    backend,
    confidence: null,
  }
}

export { answer as emptyAnswer }

export function addressedToAgent(): Question {
  return {
    name: 'addressed_to_agent',
    kind: 'predicate',
    instructions:
      'Is this transcript chunk a request or instruction addressed to the computer '
      + 'assistant (as opposed to background talk, a phone call, or the user talking '
      + 'to someone else)?',
  }
}

export function target(options: string[]): Question {
  return {
    name: 'target',
    kind: 'choice',
    instructions:
      'The user referred to something on screen (for example \'this\' or \'that\'). '
      + 'Which candidate element do they most likely mean?',
    options,
  }
}

export function stepDone(): Question {
  return {
    name: 'step_done',
    kind: 'predicate',
    instructions: 'Looking at the latest screenshot, has the expected effect described in the text happened?',
  }
}

export function risk(levels = 5): Question {
  return {
    name: 'risk',
    kind: 'score',
    instructions:
      'Is executing this computer action right now irreversible and high-risk? High '
      + 'only for: sending a message, email or post (pressing Send, or Return in a '
      + 'message box), deleting files or data, purchases and payments, entering a '
      + 'password or other credentials. Everything else is low, even when it changes '
      + 'something: opening, navigating, scrolling, typing into ordinary fields, '
      + 'editing a draft, saving, closing or quitting an app, dragging, copying, pasting.',
    levels,
  }
}

export function needsReplan(): Question {
  return {
    name: 'needs_replan',
    kind: 'predicate',
    instructions:
      'Given the latest screenshot and the plan in the text, is the plan stale '
      + '(the screen changed in a way that makes the remaining steps wrong, e.g. a '
      + 'dialog, error, login wall or a different app appeared)?',
  }
}
