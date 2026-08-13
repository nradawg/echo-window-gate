/**
 * Option resolution.
 *
 * Durations are converted to whole analysis frames exactly once, here, so that
 * no downstream file has to remember whether a number is milliseconds or
 * frames. The conversion is deliberately conservative: every window that
 * protects against a false barge in rounds up, and every window that would
 * delay reporting a real one rounds down but never below one frame.
 */
import { EchoGateError, describe } from './errors.js';

/**
 * Levels are clamped here before any arithmetic. Digital silence arrives as
 * -Infinity from most level meters, and a single -Infinity poisons a mean, a
 * variance, and every correlation computed from them just as a NaN would.
 */
export const LEVEL_FLOOR_DB = -120;

/** The widest level a caller may pass. Outside this the units are wrong. */
export const MIN_ACCEPTED_LEVEL_DB = -200;
export const MAX_ACCEPTED_LEVEL_DB = 20;

/** Timestamps are floats, so equality and ordering need a tolerance. */
export const TIME_EPSILON_MS = 1e-6;

/**
 * How far the predicted echo must sit above the assumed noise floor before a
 * quiet frame is reported as echo rather than as silence. Below this the
 * playback contributes less than the room does and calling it echo would
 * overstate what the model actually knows.
 */
export const ECHO_PRESENCE_DB = 3;

/**
 * Coupling is estimated as a low percentile of the per frame difference
 * between the microphone and the shifted reference, not as a mean or a median.
 * Energy adds, so any contamination (a talking human, a door, a chair) can only
 * push that difference up, never down. The low tail is therefore the only part
 * of the distribution that is guaranteed to be echo and nothing else.
 */
export const COUPLING_PERCENTILE = 0.2;

/**
 * A room cannot return the agent's own audio louder than it left, and it very
 * rarely returns it within 60 dB of the true floor of a real microphone. A
 * coupling estimate outside this band is almost always a units mismatch between
 * the two streams rather than an unusual room.
 */
export const MIN_PLAUSIBLE_COUPLING_DB = -80;
export const MAX_PLAUSIBLE_COUPLING_DB = 6;

/**
 * How far the best correlating delay must beat every delay outside the
 * tolerance bracket. A periodic reference correlates equally well at several
 * lags, and picking the largest of a set of ties would produce a confident
 * number with no information in it.
 */
export const DELAY_PEAK_MARGIN = 0.1;

/** How often the path is re estimated, in milliseconds of captured audio. */
export const RECALIBRATE_MS = 250;

export interface EchoGateOptions {
  /** Analysis frame length. Both streams must be metered at this rate. */
  frameMs?: number;
  /** Shortest round trip the search will consider. */
  minDelayMs?: number;
  /** Longest round trip the search will consider. */
  maxDelayMs?: number;
  /** Half width of the bracket held open around the estimated delay. */
  delayToleranceMs?: number;
  /** How long after the direct path the room keeps returning the same audio. */
  reverbTailMs?: number;
  /** How fast that returning audio decays, in dB per millisecond. */
  reverbDecayDbPerMs?: number;
  /** How far the microphone must exceed the predicted echo to be unexplained. */
  bargeInMarginDb?: number;
  /** How long unexplained energy must persist before a barge in is declared. */
  bargeInHoldMs?: number;
  /** How long explained audio must persist before a barge in is released. */
  releaseHoldMs?: number;
  /** Assumed microphone noise floor, added to every echo prediction. */
  noiseFloorDb?: number;
  /** Level below which a frame of either stream carries no usable energy. */
  silenceThresholdDb?: number;
  /** How much recent audio the delay and coupling search looks at. */
  calibrationWindowMs?: number;
  /** How much playback that window must contain before an estimate is trusted. */
  minCalibrationMs?: number;
  /** Dynamic range the reference must show before its delay is identifiable. */
  minReferenceSpreadDb?: number;
  /** Correlation the winning delay must reach before it is trusted. */
  minCorrelation?: number;
}

export interface ResolvedConfig {
  readonly frameMs: number;
  readonly minDelayFrames: number;
  readonly maxDelayFrames: number;
  readonly toleranceFrames: number;
  readonly tailFrames: number;
  readonly reverbDecayDbPerMs: number;
  readonly bargeInMarginDb: number;
  readonly bargeInHoldFrames: number;
  readonly releaseHoldFrames: number;
  readonly noiseFloorDb: number;
  readonly silenceThresholdDb: number;
  readonly calibrationFrames: number;
  readonly minCalibrationFrames: number;
  readonly minReferenceSpreadDb: number;
  readonly minCorrelation: number;
  readonly recalibrateFrames: number;
  /** How far back the reference has to be retained to answer any question. */
  readonly historyMs: number;
}

export const DEFAULTS = {
  frameMs: 10,
  minDelayMs: 20,
  maxDelayMs: 400,
  delayToleranceMs: 20,
  reverbTailMs: 250,
  reverbDecayDbPerMs: 0.06,
  bargeInMarginDb: 6,
  bargeInHoldMs: 60,
  releaseHoldMs: 200,
  noiseFloorDb: -60,
  silenceThresholdDb: -55,
  calibrationWindowMs: 1500,
  minCalibrationMs: 400,
  minReferenceSpreadDb: 10,
  minCorrelation: 0.6,
} as const satisfies Required<EchoGateOptions>;

/** Bounds for one option, with the reason the bound exists. */
interface Rule {
  readonly min: number;
  readonly max: number;
  /** True when the value must be strictly greater than min. */
  readonly exclusive?: boolean;
  readonly why: string;
}

const L = MIN_ACCEPTED_LEVEL_DB;
const H = MAX_ACCEPTED_LEVEL_DB;

const RULES: Record<keyof EchoGateOptions, Rule> = {
  frameMs: { min: 0, max: 100, exclusive: true, why: 'A frame longer than 100 ms would make the delay estimate coarser than the effect it measures.' },
  minDelayMs: { min: 0, max: 5000, why: 'This is the shortest acoustic round trip the search considers, and no path is instantaneous.' },
  maxDelayMs: { min: 0, max: 5000, exclusive: true, why: 'This bounds the search, and every frame of it is another lag to evaluate on every recalibration.' },
  delayToleranceMs: { min: 0, max: 2000, why: 'This is how far the estimated delay may be wrong before the prediction misses the echo it was meant to explain.' },
  reverbTailMs: { min: 0, max: 5000, why: 'This is how long the room keeps returning audio after the direct path, and it is the whole reason a fixed gate window is wrong.' },
  reverbDecayDbPerMs: { min: 0, max: 10, why: 'A decay of 0 holds the tail at full level forever and suppresses every interruption after the first word.' },
  bargeInMarginDb: { min: 0, max: 60, why: 'This is how much louder than its own echo a human has to be before this module will believe a human is there.' },
  bargeInHoldMs: { min: 0, max: 5000, why: 'This is the latency a real interruption pays, and all of it is time the agent keeps talking over the user.' },
  releaseHoldMs: { min: 0, max: 10_000, why: 'This keeps a pause between words from being read as the user giving up on the interruption.' },
  noiseFloorDb: { min: L, max: H, why: 'Every echo prediction has this added to it, so setting it wrong shifts every decision this module makes.' },
  silenceThresholdDb: { min: L, max: H, why: 'Frames below it are not examined, so it decides what this module is willing to look at in either stream.' },
  calibrationWindowMs: { min: 0, max: 60_000, exclusive: true, why: 'A window this short cannot contain enough playback to pin a delay or a coupling.' },
  minCalibrationMs: { min: 0, max: 60_000, exclusive: true, why: 'Below this much observed playback the module reports that it does not know the path rather than guessing.' },
  minReferenceSpreadDb: { min: 0, max: 120, why: 'A reference with no dynamic range fits every lag equally well, and this is what stops a hold tone from producing a confident and meaningless delay.' },
  minCorrelation: { min: 0, max: 1, exclusive: true, why: 'This is the fit quality below which the module admits the microphone is not hearing what it played.' },
};

function read(options: EchoGateOptions, key: keyof EchoGateOptions): number {
  const raw = options[key];
  const rule = RULES[key];
  const value = raw === undefined ? DEFAULTS[key] : raw;
  const bounds = `${rule.exclusive ? 'greater than' : 'at least'} ${rule.min} and at most ${rule.max}`;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new EchoGateError(
      `Option ${key} was ${describe(raw)}, but it must be a finite number ${bounds}. ${rule.why} Pass a number or leave the option out to accept the default of ${DEFAULTS[key]}.`,
      'badConfig',
    );
  }
  const belowMin = rule.exclusive ? value <= rule.min : value < rule.min;
  if (belowMin || value > rule.max) {
    throw new EchoGateError(
      `Option ${key} was ${value}, but it must be ${bounds}. ${rule.why} Choose a value inside that range or leave the option out to accept the default of ${DEFAULTS[key]}.`,
      'badConfig',
    );
  }
  return value;
}

export function resolveOptions(options: EchoGateOptions = {}): ResolvedConfig {
  const frameMs = read(options, 'frameMs');
  const minDelayMs = read(options, 'minDelayMs');
  const maxDelayMs = read(options, 'maxDelayMs');
  const delayToleranceMs = read(options, 'delayToleranceMs');
  const reverbTailMs = read(options, 'reverbTailMs');
  const noiseFloorDb = read(options, 'noiseFloorDb');
  const silenceThresholdDb = read(options, 'silenceThresholdDb');
  const calibrationWindowMs = read(options, 'calibrationWindowMs');
  const minCalibrationMs = read(options, 'minCalibrationMs');

  if (maxDelayMs < minDelayMs + frameMs) {
    throw new EchoGateError(
      `maxDelayMs is ${maxDelayMs} and minDelayMs is ${minDelayMs}, which leaves fewer than one frame of ${frameMs} ms between them. The delay search would have a single candidate and would report that candidate no matter what the audio actually did. Widen the range to at least one frame, or lower frameMs.`,
      'badConfig',
    );
  }
  if (noiseFloorDb >= silenceThresholdDb) {
    throw new EchoGateError(
      `noiseFloorDb is ${noiseFloorDb} and silenceThresholdDb is ${silenceThresholdDb}, so the assumed noise floor sits at or above the level this module treats as silence. Every frame of ambient room noise would be examined as if it carried signal. Set noiseFloorDb below silenceThresholdDb, usually by 5 to 15 dB.`,
      'badConfig',
    );
  }
  if (minCalibrationMs > calibrationWindowMs) {
    throw new EchoGateError(
      `minCalibrationMs is ${minCalibrationMs} but calibrationWindowMs is only ${calibrationWindowMs}, so the window can never contain enough playback to satisfy the requirement and the path would never be identified. Raise calibrationWindowMs above minCalibrationMs.`,
      'badConfig',
    );
  }

  return {
    frameMs,
    minDelayFrames: Math.floor(minDelayMs / frameMs),
    maxDelayFrames: Math.ceil(maxDelayMs / frameMs),
    toleranceFrames: Math.ceil(delayToleranceMs / frameMs),
    tailFrames: Math.ceil(reverbTailMs / frameMs),
    reverbDecayDbPerMs: read(options, 'reverbDecayDbPerMs'),
    bargeInMarginDb: read(options, 'bargeInMarginDb'),
    // Rounded up: reporting an interruption one frame early on partial evidence
    // is the failure this hold exists to prevent.
    bargeInHoldFrames: Math.max(1, Math.ceil(read(options, 'bargeInHoldMs') / frameMs)),
    releaseHoldFrames: Math.max(1, Math.ceil(read(options, 'releaseHoldMs') / frameMs)),
    noiseFloorDb,
    silenceThresholdDb,
    calibrationFrames: Math.max(1, Math.ceil(calibrationWindowMs / frameMs)),
    minCalibrationFrames: Math.max(1, Math.ceil(minCalibrationMs / frameMs)),
    minReferenceSpreadDb: read(options, 'minReferenceSpreadDb'),
    minCorrelation: read(options, 'minCorrelation'),
    recalibrateFrames: Math.max(1, Math.round(RECALIBRATE_MS / frameMs)),
    historyMs: maxDelayMs + reverbTailMs + calibrationWindowMs + frameMs * 2,
  };
}

/** Clamp a caller supplied level, refusing anything whose units cannot be dB. */
export function checkLevel(value: unknown, what: string): number {
  // Digital silence is the one non finite level that carries real meaning, and
  // every level meter reports it, so it is accepted and floored rather than
  // refused.
  if (value === Number.NEGATIVE_INFINITY) return LEVEL_FLOOR_DB;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new EchoGateError(
      `A ${what} level was ${describe(value)}, but levels must be finite numbers in dBFS. A non finite level would spread through the mean, the variance, and every correlation computed from this stream, so the delay estimate would silently become meaningless instead of failing. Meter the frame again, or pass ${LEVEL_FLOOR_DB} for digital silence.`,
      'badFrame',
    );
  }
  if (value < MIN_ACCEPTED_LEVEL_DB || value > MAX_ACCEPTED_LEVEL_DB) {
    throw new EchoGateError(
      `A ${what} level was ${value}, which is outside the range ${MIN_ACCEPTED_LEVEL_DB} to ${MAX_ACCEPTED_LEVEL_DB} dBFS that a metered frame can occupy. This is almost always linear amplitude or raw power passed where dBFS was expected, and the two streams must share units or the coupling estimate compares nothing to nothing. Convert with 20 times log10 of the RMS amplitude.`,
      'badFrame',
    );
  }
  return Math.max(value, LEVEL_FLOOR_DB);
}

/** Refuse a timestamp that cannot sit on a timeline. */
export function checkTime(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new EchoGateError(
      `A ${what} timestamp was ${describe(value)}, but timestamps must be finite, non negative milliseconds on a single monotonic clock shared by both streams. This module locates echo by subtracting one timeline from the other, so an unusable timestamp is not a value it can approximate around. Pass the device time of the first sample in the frame.`,
      'badFrame',
    );
  }
  return value;
}

/** Sum two levels as powers. Levels do not add, the energy behind them does. */
export function addDb(a: number, b: number): number {
  return 10 * Math.log10(Math.pow(10, a / 10) + Math.pow(10, b / 10));
}
