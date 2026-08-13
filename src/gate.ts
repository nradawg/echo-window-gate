/**
 * The gate itself.
 *
 * The decision is not "is the microphone inside the interval during which we
 * were playing audio". It is "is there more energy at the microphone right now
 * than the audio we played can account for". Those two questions have the same
 * answer only when the two speakers never overlap, and the whole reason this
 * module exists is the moments when they do.
 */
import {
  ECHO_PRESENCE_DB,
  LEVEL_FLOOR_DB,
  TIME_EPSILON_MS,
  addDb,
  checkLevel,
  checkTime,
  resolveOptions,
  type EchoGateOptions,
  type ResolvedConfig,
} from './config.js';
import { EchoGateError } from './errors.js';
import {
  PathEstimator,
  RenderTimeline,
  tailEnvelopeAt,
  type CalibrationReason,
  type PathEstimate,
  type RenderRun,
} from './reference.js';

export type Verdict =
  /** Nothing at the microphone worth attributing to anyone. */
  | 'silence'
  /** Everything at the microphone is accounted for by what was played. */
  | 'echo'
  /** Energy the playback cannot account for, held long enough to be speech. */
  | 'bargeIn'
  /** The module declines to attribute this frame to either party. */
  | 'indeterminate';

export type DecisionReason =
  | 'belowSilenceThreshold'
  | 'atNoiseFloor'
  | 'explainedByPlayback'
  | 'pathUnknown'
  | 'awaitingHold'
  | 'unexplainedEnergy'
  | 'holdingBargeIn';

export interface CaptureDecision {
  readonly startMs: number;
  readonly verdict: Verdict;
  readonly reason: DecisionReason;
  /** The level that was captured, after clamping. */
  readonly levelDb: number;
  /** What the playback should sound like here, or the floor when unknown. */
  readonly predictedEchoDb: number;
  /** Captured level minus predicted echo and noise, summed as powers. */
  readonly excessDb: number;
  /** Whether the delay and coupling were known when this frame was judged. */
  readonly pathKnown: boolean;
}

export type GateState = 'idle' | 'echo' | 'bargeIn';

export interface GateStats {
  readonly framesCaptured: number;
  /** Capture frames that did not follow the previous one contiguously. */
  readonly discontinuities: number;
  readonly calibrationAttempts: number;
  readonly renderFramesHeld: number;
}

export class EchoWindowGate {
  private readonly cfg: ResolvedConfig;
  private reference: RenderTimeline;
  private estimator: PathEstimator;
  private estimate: PathEstimate | undefined;
  private reason: CalibrationReason = 'insufficientReference';
  private stateValue: GateState = 'idle';
  private unexplainedRun = 0;
  private explainedRun = 0;
  private lastCaptureMs = Number.NEGATIVE_INFINITY;
  private framesSinceAttempt = 0;
  private framesCaptured = 0;
  private discontinuities = 0;
  private calibrationAttempts = 0;

  constructor(options: EchoGateOptions = {}) {
    this.cfg = resolveOptions(options);
    this.reference = new RenderTimeline(this.cfg);
    this.estimator = new PathEstimator(this.cfg);
  }

  get config(): ResolvedConfig {
    return this.cfg;
  }

  get path(): PathEstimate | undefined {
    return this.estimate;
  }

  /**
   * `known` says whether an estimate is currently held. `reason` reports the
   * most recent attempt, which can fail after a good estimate was already
   * adopted: that combination is how a caller notices the path has gone stale
   * rather than never having been measured.
   */
  get calibration(): { known: boolean; reason: CalibrationReason } {
    return { known: this.estimate !== undefined, reason: this.reason };
  }

  get state(): GateState {
    return this.stateValue;
  }

  get stats(): GateStats {
    return {
      framesCaptured: this.framesCaptured,
      discontinuities: this.discontinuities,
      calibrationAttempts: this.calibrationAttempts,
      renderFramesHeld: this.reference.frameCount,
    };
  }

  /**
   * Record frames handed to the output device. The timestamp is the render
   * time, not the time this call happens: those are the same thing only if the
   * caller pushes as it plays, which is why pushing late is a refusal rather
   * than a shrug.
   */
  pushRender(startMsRaw: unknown, levelsDb: unknown): void {
    const startMs = checkTime(startMsRaw, 'render');
    const earliestRead = this.lastCaptureMs - this.cfg.minDelayFrames * this.cfg.frameMs;
    if (Number.isFinite(this.lastCaptureMs) && startMs <= earliestRead + TIME_EPSILON_MS) {
      throw new EchoGateError(
        `Render frames arrived for ${startMs} ms, but capture has already been judged through ${this.lastCaptureMs} ms and any echo of ${startMs} ms would have reached the microphone by then. Those capture frames were compared against a reference this module believed was silent, so they may already have been reported as a barge in that was really the agent's own voice. Push render frames as they are handed to the output device, before pushing the capture frames that could contain them.`,
        'lateRender',
      );
    }
    this.reference.push(startMs, levelsDb);
  }

  /** Judge one captured frame. */
  capture(startMsRaw: unknown, levelDbRaw: unknown): CaptureDecision {
    const startMs = checkTime(startMsRaw, 'capture');
    const levelDb = checkLevel(levelDbRaw, 'capture');
    const cfg = this.cfg;

    if (Number.isFinite(this.lastCaptureMs)) {
      if (startMs <= this.lastCaptureMs + TIME_EPSILON_MS) {
        throw new EchoGateError(
          `A capture frame at ${startMs} ms arrived at or before the previous frame at ${this.lastCaptureMs} ms. Echo is located by subtracting a delay from the capture time, so a timeline that moves backwards would look up the wrong reference and could report the agent's own voice as an interruption. Push capture frames once each, in the order the device produced them.`,
          'outOfOrder',
        );
      }
      if (startMs > this.lastCaptureMs + cfg.frameMs * 1.5) {
        // Evidence of a continuous 60 ms of unexplained energy is not evidence
        // at all if 200 ms of audio went missing in the middle of it.
        this.discontinuities++;
        this.unexplainedRun = 0;
        this.explainedRun = 0;
      }
    }
    this.lastCaptureMs = startMs;
    this.framesCaptured++;

    const pathKnown = this.estimate !== undefined;
    const predictedEchoDb = this.predictEcho(startMs);
    const floorDb = addDb(predictedEchoDb, cfg.noiseFloorDb);
    const excessDb = levelDb - floorDb;
    const quiet = levelDb < cfg.silenceThresholdDb;
    // Without the path, playback that could be echoing here makes this frame
    // unattributable. Without playback, it is attributable without the path.
    const decidable = pathKnown || !this.referenceActive(startMs);
    const unexplained = !quiet && decidable && excessDb >= cfg.bargeInMarginDb;

    const decision = this.decide(startMs, levelDb, predictedEchoDb, excessDb, pathKnown, quiet, decidable, unexplained);

    // Calibration reads frames the module believes contain one source only.
    // A frame already carrying evidence of a second one is exactly the frame
    // that would corrupt the estimate it is being used to build.
    const usable = decision.verdict !== 'bargeIn' && decision.reason !== 'awaitingHold';
    this.estimator.observe(startMs, levelDb, usable);
    this.framesSinceAttempt++;
    if (this.framesSinceAttempt >= cfg.recalibrateFrames) {
      this.framesSinceAttempt = 0;
      this.calibrationAttempts++;
      const result = this.estimator.estimate(this.reference);
      this.reason = result.reason;
      // A later window that happens to be uninformative is not a reason to
      // forget a path that was measured from an informative one. Discarding it
      // would drop the gate back to indeterminate in the middle of a sentence.
      if (result.estimate !== undefined) this.estimate = result.estimate;
    }
    this.reference.prune(startMs - cfg.historyMs);
    return decision;
  }

  reset(): void {
    this.reference = new RenderTimeline(this.cfg);
    this.estimator = new PathEstimator(this.cfg);
    this.estimate = undefined;
    this.reason = 'insufficientReference';
    this.stateValue = 'idle';
    this.unexplainedRun = 0;
    this.explainedRun = 0;
    this.lastCaptureMs = Number.NEGATIVE_INFINITY;
    this.framesSinceAttempt = 0;
  }

  private decide(
    startMs: number,
    levelDb: number,
    predictedEchoDb: number,
    excessDb: number,
    pathKnown: boolean,
    quiet: boolean,
    decidable: boolean,
    unexplained: boolean,
  ): CaptureDecision {
    const cfg = this.cfg;
    const make = (verdict: Verdict, reason: DecisionReason): CaptureDecision => ({
      startMs,
      verdict,
      reason,
      levelDb,
      predictedEchoDb,
      excessDb,
      pathKnown,
    });

    if (this.stateValue === 'bargeIn') {
      if (unexplained) {
        this.explainedRun = 0;
      } else {
        this.explainedRun++;
      }
      if (this.explainedRun < cfg.releaseHoldFrames) {
        // Humans pause between words. Releasing on the first quiet frame would
        // hand the turn back mid sentence and let the agent talk over the rest.
        return make('bargeIn', 'holdingBargeIn');
      }
      this.stateValue = 'idle';
      this.unexplainedRun = 0;
      this.explainedRun = 0;
    }

    if (quiet) {
      this.unexplainedRun = 0;
      return make('silence', 'belowSilenceThreshold');
    }
    if (!decidable) {
      this.unexplainedRun = 0;
      return make('indeterminate', 'pathUnknown');
    }
    if (unexplained) {
      this.unexplainedRun++;
      if (this.unexplainedRun >= cfg.bargeInHoldFrames) {
        this.stateValue = 'bargeIn';
        this.explainedRun = 0;
        return make('bargeIn', 'unexplainedEnergy');
      }
      // Evidence exists but has not lasted long enough to be speech. Calling
      // this echo would be a claim the model cannot support, and calling it a
      // barge in would make every cough and every chair a new turn.
      return make('indeterminate', 'awaitingHold');
    }

    this.unexplainedRun = 0;
    if (predictedEchoDb > cfg.noiseFloorDb + ECHO_PRESENCE_DB) {
      this.stateValue = 'echo';
      return make('echo', 'explainedByPlayback');
    }
    this.stateValue = 'idle';
    return make('silence', 'atNoiseFloor');
  }

  /**
   * The predicted level of the agent's own audio at this capture instant.
   *
   * Two allowances, and they are different in kind. The reverberant tail is
   * inside the envelope: the room really is returning those copies, decayed by
   * how long ago they left, so the allowance shrinks with time instead of
   * holding the gate wide open for a fixed pad. That is what lets a human who
   * is louder than the fading tail be heard during the tail. The delay
   * tolerance is the outer maximum: the round trip is known to within a couple
   * of frames, and any of them could be the true one, so the loudest is taken
   * rather than the nearest.
   */
  private predictEcho(captureMs: number): number {
    const est = this.estimate;
    if (est === undefined) return LEVEL_FLOOR_DB;
    const cfg = this.cfg;
    const center = Math.round(est.delayMs / cfg.frameMs);
    const lo = Math.max(cfg.minDelayFrames, center - cfg.toleranceFrames);
    const hi = Math.min(cfg.maxDelayFrames, center + cfg.toleranceFrames);
    let best = LEVEL_FLOOR_DB;
    for (let lag = lo; lag <= hi; lag++) {
      const level = tailEnvelopeAt(this.reference, cfg, captureMs - lag * cfg.frameMs);
      if (level > best) best = level;
    }
    return best <= LEVEL_FLOOR_DB ? LEVEL_FLOOR_DB : best + est.couplingDb;
  }

  /** Whether any playback could still be arriving at this capture instant. */
  private referenceActive(captureMs: number): boolean {
    const cfg = this.cfg;
    const from = captureMs - (cfg.maxDelayFrames + cfg.tailFrames) * cfg.frameMs;
    const to = captureMs - cfg.minDelayFrames * cfg.frameMs + cfg.frameMs;
    for (const level of this.reference.levelsBetween(from, to)) {
      if (level >= cfg.silenceThresholdDb) return true;
    }
    return false;
  }
}

/** A full sentence for a decision, for logs and for tests that read like prose. */
export function explain(decision: CaptureDecision): string {
  const level = decision.levelDb.toFixed(1);
  const echo = decision.predictedEchoDb <= LEVEL_FLOOR_DB ? 'nothing' : `${decision.predictedEchoDb.toFixed(1)} dBFS`;
  switch (decision.reason) {
    case 'belowSilenceThreshold':
      return `At ${decision.startMs} ms the microphone was at ${level} dBFS, below the level this module examines, so the frame is silence.`;
    case 'atNoiseFloor':
      return `At ${decision.startMs} ms the microphone was at ${level} dBFS with no playback arriving, and the energy sits at the assumed noise floor rather than above it.`;
    case 'explainedByPlayback':
      return `At ${decision.startMs} ms the microphone was at ${level} dBFS and the agent's own audio predicts ${echo}, which accounts for it within ${decision.excessDb.toFixed(1)} dB, so the frame is the agent hearing itself.`;
    case 'pathUnknown':
      return `At ${decision.startMs} ms the microphone was at ${level} dBFS while audio was playing, but the round trip delay and coupling are not yet measured, so this module will not say whose voice it is.`;
    case 'awaitingHold':
      return `At ${decision.startMs} ms the microphone was ${decision.excessDb.toFixed(1)} dB above what the playback predicts, which is evidence of a second voice but has not lasted long enough to be one.`;
    case 'unexplainedEnergy':
      return `At ${decision.startMs} ms the microphone was ${decision.excessDb.toFixed(1)} dB above the ${echo} the playback predicts, held long enough to be speech, so someone is interrupting.`;
    case 'holdingBargeIn':
      return `At ${decision.startMs} ms the interruption that started earlier is still held open, because the speaker has not been quiet long enough to have finished.`;
  }
}

export interface CaptureFrame {
  readonly startMs: number;
  readonly levelDb: number;
}

export interface Session {
  /** Every run of frames handed to the output device, in timestamp order. */
  readonly render: readonly RenderRun[];
  /** Every captured frame, in timestamp order. */
  readonly capture: readonly CaptureFrame[];
  readonly options?: EchoGateOptions;
}

/**
 * Judge a recorded session in one call. Render runs are pushed first, which is
 * legal here and only here: in a recording the whole reference is already known,
 * so there is no instant at which a capture frame could have been judged against
 * a reference that had not arrived yet.
 */
export function analyzeSession(session: Session): CaptureDecision[] {
  const gate = new EchoWindowGate(session.options);
  for (const run of session.render) {
    gate.pushRender(run.startMs, run.levelsDb);
  }
  return session.capture.map((frame) => gate.capture(frame.startMs, frame.levelDb));
}
