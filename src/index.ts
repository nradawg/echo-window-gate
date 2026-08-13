/**
 * echo-window-gate: decide whether inbound speech is the agent's own audio
 * coming back through the room, or a person interrupting.
 *
 * The obvious implementation closes the microphone for exactly the interval
 * during which text to speech frames were sent to the output, and it is wrong
 * in two directions at once:
 *
 *   THE GATE REOPENS BEFORE THE ROOM IS DONE. The acoustic round trip delivers
 *   the agent's own tail to the microphone 100 to 300 ms after playback
 *   stopped. The gate is already open, so the agent's final syllable is
 *   transcribed as a user starting a new turn, and the agent answers a phrase
 *   nobody said.
 *
 *   PADDING THE GATE DEAFENS IT. Extending the window to cover the tail
 *   discards every genuine interruption for the whole padding window, which is
 *   precisely when people interrupt: at the end of a sentence.
 *
 * Both variants agree with a correct implementation on every recording where
 * the two speakers never overlap, which is every recording anyone writes by
 * hand. The fix is to stop asking a question about time. This module measures
 * the round trip delay and the coupling of the path (reference.ts), predicts
 * what the agent's own audio should measure at the microphone right now
 * including a decaying reverberant tail (gate.ts), and reports a barge in when
 * the microphone carries more energy than that prediction can account for. The
 * test keeps running during the echo, so the tail never has to be traded
 * against the interruption. When the path is not yet measured, the answer is
 * 'indeterminate' rather than a guess.
 */
export { EchoGateError, type EchoGateErrorCode } from './errors.js';

export {
  COUPLING_PERCENTILE,
  DEFAULTS,
  DELAY_PEAK_MARGIN,
  ECHO_PRESENCE_DB,
  LEVEL_FLOOR_DB,
  MAX_ACCEPTED_LEVEL_DB,
  MAX_PLAUSIBLE_COUPLING_DB,
  MIN_ACCEPTED_LEVEL_DB,
  MIN_PLAUSIBLE_COUPLING_DB,
  RECALIBRATE_MS,
  addDb,
  resolveOptions,
  type EchoGateOptions,
  type ResolvedConfig,
} from './config.js';

export {
  PathEstimator,
  RenderTimeline,
  correlation,
  percentile,
  tailEnvelopeAt,
  type CalibrationReason,
  type CalibrationResult,
  type PathEstimate,
  type RenderRun,
} from './reference.js';

export {
  EchoWindowGate,
  analyzeSession,
  explain,
  type CaptureDecision,
  type CaptureFrame,
  type DecisionReason,
  type GateState,
  type GateStats,
  type Session,
  type Verdict,
} from './gate.js';
