/** oceanDive: Freefall screen-agent capabilities for DeepSeek Harness. @module oceanDive */

import { OceanDiveService } from './service.ts'

export default OceanDiveService

export { OceanDiveService } from './service.ts'
export type { ObserveOptions } from './service.ts'

export {
  CAPTURE_BACKENDS, CHECK_PLATFORMS, Config, DEFAULT_CHECK_CONFIG, DEFAULT_TIMEOUT_MS, RISK_CHECK_MODES, RUNTIME_BACKENDS, defaultRuntimeDir, resolveConfig,
} from './config.ts'
export type {
  CaptureBackendChoice, CheckPlatform, RiskCheckMode, OceanDiveCheckConfig, OceanDiveConfig, OceanDiveRuntimeConfig, ResolvedOceanDiveCheckConfig,
  ResolvedOceanDiveConfig, ResolvedOceanDiveRuntimeConfig, RuntimeBackend,
} from './config.ts'

export {
  OceanDiveError, OceanDiveOfflineError, OceanDiveProtocolError, OceanDiveRemoteError, OceanDiveRuntimeError,
  OceanDiveTimeoutError,
} from './errors.ts'
export type { OceanDiveErrorCode } from './errors.ts'

export {
  CONTROL_DIR, DEFAULT_PORT, OCEANDIVE_MODES, QUESTION_KINDS, controlEndpointFile, controlSocketPath,
  parseActResult, parseAnswer, parseAnswers, parseObservation, parseTask, parseTasks,
} from './protocol.ts'
export type {
  DecisionAnswer, DecisionQuestion, OceanDiveMode, OceanDiveTask, QuestionKind, RawObservation,
} from './protocol.ts'

export { OceanDiveClient } from './bridge.ts'
export type { CallOptions, DecideOptions, OceanDiveClientOptions, RunTaskArgs } from './bridge.ts'

export { BundledRuntime, bundledEndpointPath } from './runtime.ts'
export type { BundledRuntimeOptions } from './runtime.ts'

export { ConfirmationBridge, bundledConfirmEndpointPath } from './confirm.ts'
export type { ConfirmationBridgeOptions, ConfirmationRequest, ToolApprovalContext } from './confirm.ts'

export { LlmProxy } from './llm-proxy.ts'
export type { LlmProxyOptions } from './llm-proxy.ts'

export { readRunHistory } from './history.ts'
export type { HistoryFilter, HistoryResult } from './history.ts'

export { jpegSize } from './jpeg.ts'
export type { JpegSize } from './jpeg.ts'

export { runCheck, runInstant } from './operations.ts'
export type {
  CheckLineResult, CheckParams, CheckResult, InstantParams, InstantResult,
} from './operations.ts'

export { OCEANDIVE_SKILL, OCEANDIVE_SKILL_CONTENT, OCEANDIVE_SKILL_NAME } from './skill.ts'

export { OCEANDIVE_TOOL_NAMES, createOceanDiveTools } from './tools.ts'
export type { OceanDiveToolsHost, ObservationValue } from './tools.ts'
