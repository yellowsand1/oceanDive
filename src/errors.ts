/** Errors raised by the oceanDive client and tools. @module oceanDive/errors */

/** Stable machine-readable error codes carried by {@link OceanDiveError}. */
export type OceanDiveErrorCode =
  | 'OCEANDIVE_OFFLINE'
  | 'OCEANDIVE_REMOTE'
  | 'OCEANDIVE_TIMEOUT'
  | 'OCEANDIVE_PROTOCOL'
  | 'OCEANDIVE_INSTANT'
  | 'OCEANDIVE_NO_FRAME'
  | 'OCEANDIVE_RUNTIME'

/** Base class for every failure raised by the oceanDive plugin's own code. */
export class OceanDiveError extends Error {
  readonly code: OceanDiveErrorCode

  constructor(code: OceanDiveErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'OceanDiveError'
    this.code = code
  }
}

/**
 * The brain cannot be reached, or it is running without a connected app
 * session. The message says which one it is and what to do about it.
 */
export class OceanDiveOfflineError extends OceanDiveError {
  constructor(message: string, options?: { cause?: unknown }) {
    super('OCEANDIVE_OFFLINE', message, options)
    this.name = 'OceanDiveOfflineError'
  }
}

/** The brain answered `{error: message}`: a rejected request, not a transport failure. */
export class OceanDiveRemoteError extends OceanDiveError {
  /** The error string exactly as the brain sent it. */
  readonly remote: string

  constructor(remote: string, message = remote, options?: { cause?: unknown }) {
    super('OCEANDIVE_REMOTE', message, options)
    this.name = 'OceanDiveRemoteError'
    this.remote = remote
  }
}

/** The brain did not answer within the configured timeout. */
export class OceanDiveTimeoutError extends OceanDiveError {
  constructor(message: string, options?: { cause?: unknown }) {
    super('OCEANDIVE_TIMEOUT', message, options)
    this.name = 'OceanDiveTimeoutError'
  }
}

/** The bundled Freefall runtime could not be prepared or started. */
export class OceanDiveRuntimeError extends OceanDiveError {
  constructor(message: string, options?: { cause?: unknown }) {
    super('OCEANDIVE_RUNTIME', message, options)
    this.name = 'OceanDiveRuntimeError'
  }
}

/** The brain answered with data that does not match its control protocol. */
export class OceanDiveProtocolError extends OceanDiveError {
  constructor(message: string, options?: { cause?: unknown }) {
    super('OCEANDIVE_PROTOCOL', message, options)
    this.name = 'OceanDiveProtocolError'
  }
}
