/**
 * The reference signal and the acoustic path that carries it back.
 *
 * RenderTimeline stores what was handed to the output device, as a sparse set
 * of contiguous runs. Sparse matters: the absence of a run means the output was
 * silent, which is the normal state between utterances, and storing silence
 * explicitly would mean either fabricating frames nobody rendered or being
 * unable to tell a gap from a dropout.
 *
 * PathEstimator recovers the two numbers that turn that timeline into a
 * prediction: how long the round trip takes and how much the room attenuates
 * it. Both are measured, never assumed, because both are properties of a
 * particular speaker in a particular room at a particular volume, and a wrong
 * delay does not degrade the prediction gracefully. It moves the echo somewhere
 * else entirely.
 */
import {
  COUPLING_PERCENTILE,
  DELAY_PEAK_MARGIN,
  LEVEL_FLOOR_DB,
  MAX_PLAUSIBLE_COUPLING_DB,
  MIN_PLAUSIBLE_COUPLING_DB,
  TIME_EPSILON_MS,
  checkLevel,
  checkTime,
  type ResolvedConfig,
} from './config.js';
import { EchoGateError, describe } from './errors.js';

/** A contiguous run of rendered frames, the first starting at startMs. */
export interface RenderRun {
  readonly startMs: number;
  readonly levelsDb: readonly number[];
}

interface Segment {
  startMs: number;
  levels: number[];
}

export class RenderTimeline {
  private readonly segments: Segment[] = [];
  private end = Number.NEGATIVE_INFINITY;

  constructor(private readonly cfg: ResolvedConfig) {}

  /** End of the last rendered frame, or -Infinity if nothing was rendered. */
  get endMs(): number {
    return this.end;
  }

  get frameCount(): number {
    let total = 0;
    for (const seg of this.segments) total += seg.levels.length;
    return total;
  }

  push(startMsRaw: unknown, levelsDb: unknown): void {
    const startMs = checkTime(startMsRaw, 'render');
    if (!Array.isArray(levelsDb) || levelsDb.length === 0) {
      throw new EchoGateError(
        `A render run carried ${describe(levelsDb)} where a non empty array of frame levels was expected. An empty run cannot be distinguished from the caller never having rendered anything, and this module reads the absence of a run as silence at the speaker. Pass one level per rendered frame of ${this.cfg.frameMs} ms, or do not call push at all.`,
        'badFrame',
      );
    }
    if (startMs < this.end - TIME_EPSILON_MS) {
      throw new EchoGateError(
        `A render run starting at ${startMs} ms overlaps rendered audio that already extends to ${this.end} ms. Two levels for the same instant mean this module cannot know what the speaker actually emitted, and it will not average them into a number that was never played. Push render runs in timestamp order, and split rather than overlap them.`,
        'overlappingRender',
      );
    }

    const levels = levelsDb.map((level) => checkLevel(level, 'render'));
    const last = this.segments[this.segments.length - 1];
    if (last !== undefined && Math.abs(startMs - this.end) <= TIME_EPSILON_MS) {
      // Streaming synthesis arrives one frame at a time. Merging contiguous
      // runs keeps the lookup a binary search over utterances instead of over
      // every frame ever rendered.
      for (const level of levels) last.levels.push(level);
    } else {
      this.segments.push({ startMs, levels });
    }
    this.end = startMs + levels.length * this.cfg.frameMs;
  }

  /** The level rendered at an instant, or the floor if nothing was. */
  levelAt(ms: number): number {
    const seg = this.segmentAt(ms);
    if (seg === undefined) return LEVEL_FLOOR_DB;
    const index = Math.floor((ms - seg.startMs + TIME_EPSILON_MS) / this.cfg.frameMs);
    const level = seg.levels[index];
    return level === undefined ? LEVEL_FLOOR_DB : level;
  }

  /** Every rendered level whose frame starts inside [fromMs, toMs). */
  levelsBetween(fromMs: number, toMs: number): number[] {
    const out: number[] = [];
    const { frameMs } = this.cfg;
    for (const seg of this.segments) {
      const segEnd = seg.startMs + seg.levels.length * frameMs;
      if (segEnd <= fromMs || seg.startMs >= toMs) continue;
      const first = Math.max(0, Math.ceil((fromMs - seg.startMs - TIME_EPSILON_MS) / frameMs));
      const stop = Math.min(seg.levels.length, Math.ceil((toMs - seg.startMs - TIME_EPSILON_MS) / frameMs));
      for (let i = first; i < stop; i++) {
        const level = seg.levels[i];
        if (level !== undefined) out.push(level);
      }
    }
    return out;
  }

  /** Drop everything that ends before beforeMs. Keeps memory bounded. */
  prune(beforeMs: number): void {
    const { frameMs } = this.cfg;
    while (this.segments.length > 0) {
      const seg = this.segments[0];
      if (seg === undefined) break;
      const segEnd = seg.startMs + seg.levels.length * frameMs;
      if (segEnd <= beforeMs) {
        this.segments.shift();
        continue;
      }
      if (seg.startMs < beforeMs) {
        const drop = Math.floor((beforeMs - seg.startMs) / frameMs);
        if (drop > 0) {
          seg.levels.splice(0, drop);
          seg.startMs += drop * frameMs;
        }
      }
      break;
    }
  }

  private segmentAt(ms: number): Segment | undefined {
    let lo = 0;
    let hi = this.segments.length - 1;
    let found: Segment | undefined;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const seg = this.segments[mid];
      if (seg === undefined) break;
      if (seg.startMs <= ms + TIME_EPSILON_MS) {
        found = seg;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found;
  }
}

/**
 * What the agent's own audio should look like at the microphone, at a
 * reference instant, before the path attenuates it: the loudest of the copies
 * the room is still returning, each decayed by how long ago it left.
 *
 * This lives here rather than inside the gate because the delay search and the
 * per frame decision have to agree on it exactly. Correlating the microphone
 * against the raw reference and then judging it against a smeared prediction
 * would put the two halves of this module on different models of the same room,
 * and the delay search would happily lock onto the far edge of the smear.
 */
export function tailEnvelopeAt(reference: RenderTimeline, cfg: ResolvedConfig, ms: number): number {
  let best = LEVEL_FLOOR_DB;
  for (let k = 0; k <= cfg.tailFrames; k++) {
    const level = reference.levelAt(ms - k * cfg.frameMs);
    if (level <= LEVEL_FLOOR_DB) continue;
    const decayed = level - k * cfg.frameMs * cfg.reverbDecayDbPerMs;
    if (decayed > best) best = decayed;
  }
  return best;
}

/** Why the module does or does not believe it knows the acoustic path. */
export type CalibrationReason =
  /** Delay and coupling are both identified from recent audio. */
  | 'ready'
  /** Not enough playback has been observed to estimate anything. */
  | 'insufficientReference'
  /** The playback held one level, so every lag fits it equally well. */
  | 'referenceTooFlat'
  /** The microphone does not resemble the playback at any lag. */
  | 'weakCorrelation'
  /** Several lags fit equally well, which a periodic reference guarantees. */
  | 'ambiguousDelay'
  /** The best lag sat on the edge of the search, so the truth is likely past it. */
  | 'delayAtSearchEdge'
  /** The implied attenuation is not one a room can produce. */
  | 'couplingImplausible';

export interface PathEstimate {
  /** Round trip from the render timestamp to the capture timestamp. */
  readonly delayMs: number;
  /** Level change along that path, always negative in a sane room. */
  readonly couplingDb: number;
  /** Fit quality of the winning lag, between -1 and 1. */
  readonly correlation: number;
}

export interface CalibrationResult {
  readonly estimate?: PathEstimate;
  readonly reason: CalibrationReason;
}

interface Observation {
  readonly startMs: number;
  readonly levelDb: number;
}

export class PathEstimator {
  /** Ring of recent capture frames believed to contain no second speaker. */
  private readonly observations: Observation[] = [];

  constructor(private readonly cfg: ResolvedConfig) {}

  /**
   * Frames captured while a barge in was in progress are dropped rather than
   * down weighted. They contain a second source, which biases the correlation
   * toward whatever the human happened to be doing and biases the coupling
   * upward by however loud they were.
   */
  observe(startMs: number, levelDb: number, usable: boolean): void {
    if (usable) this.observations.push({ startMs, levelDb });
    const oldest = startMs - this.cfg.calibrationFrames * this.cfg.frameMs;
    while (this.observations.length > 0) {
      const head = this.observations[0];
      if (head === undefined || head.startMs >= oldest) break;
      this.observations.shift();
    }
  }

  reset(): void {
    this.observations.length = 0;
  }

  estimate(reference: RenderTimeline): CalibrationResult {
    const cfg = this.cfg;
    // Only frames the microphone actually heard say anything about the path.
    // The rest are worse than uninformative: the reference is measured before
    // the room attenuates it, so while the microphone sits flat on its noise
    // floor the reference is still visibly modulating, and correlating the two
    // rewards whichever lag best aligns a real modulation with a flat line.
    // That is how a window recorded a second after playback ended can produce a
    // confident delay that is fifty milliseconds wrong.
    const frames = this.observations.filter((o) => o.levelDb >= cfg.silenceThresholdDb);
    if (frames.length < cfg.minCalibrationFrames) {
      return { reason: 'insufficientReference' };
    }
    const first = frames[0];
    const last = frames[frames.length - 1];
    if (first === undefined || last === undefined) return { reason: 'insufficientReference' };

    // The reference has to be examined over the whole span any lag could read,
    // not just the span the capture frames occupy.
    const spanFrom = first.startMs - cfg.maxDelayFrames * cfg.frameMs;
    const spanTo = last.startMs - cfg.minDelayFrames * cfg.frameMs + cfg.frameMs;
    const refLevels = reference.levelsBetween(spanFrom, spanTo);
    const loud = refLevels.filter((level) => level >= cfg.silenceThresholdDb);
    if (loud.length < cfg.minCalibrationFrames) {
      return { reason: 'insufficientReference' };
    }

    // A reference that holds one level carries no timing information at all.
    // Correlating it against anything produces a peak wherever noise happens to
    // land, and that peak looks exactly as confident as a real one.
    const sorted = [...loud].sort((a, b) => a - b);
    const spread = percentile(sorted, 0.9) - percentile(sorted, 0.1);
    if (spread < cfg.minReferenceSpreadDb) {
      return { reason: 'referenceTooFlat' };
    }

    // Only adjacent pairs of frames can be differenced. A pair that straddles a
    // dropped frame or a frame excluded for containing a second speaker is not
    // a frame to frame change at all, and treating it as one would invent an
    // onset that never happened.
    const steps: number[] = [];
    for (let i = 1; i < frames.length; i++) {
      const prev = frames[i - 1];
      const cur = frames[i];
      if (prev === undefined || cur === undefined) continue;
      if (Math.abs(cur.startMs - prev.startMs - cfg.frameMs) <= TIME_EPSILON_MS) steps.push(i);
    }
    if (steps.length < cfg.minCalibrationFrames) {
      return { reason: 'insufficientReference' };
    }

    // The search runs on the frame to frame change, not on the level itself.
    // Correlating levels directly gives a peak twenty frames wide, because both
    // streams share the same slow rise and fall through an utterance and that
    // shared shape swamps everything else. The timing information lives in the
    // onsets, and the onsets are what differencing keeps.
    const envelope = memoize((ms: number) => tailEnvelopeAt(reference, cfg, ms), cfg.frameMs);
    const micDelta = steps.map((i) => (frames[i]?.levelDb ?? 0) - (frames[i - 1]?.levelDb ?? 0));
    let bestLag = -1;
    let bestScore = Number.NEGATIVE_INFINITY;
    const scores = new Map<number, number>();
    for (let lag = cfg.minDelayFrames; lag <= cfg.maxDelayFrames; lag++) {
      const shiftMs = lag * cfg.frameMs;
      const refDelta = steps.map((i) => {
        const now = Math.max(envelope((frames[i]?.startMs ?? 0) - shiftMs), cfg.noiseFloorDb);
        const before = Math.max(envelope((frames[i - 1]?.startMs ?? 0) - shiftMs), cfg.noiseFloorDb);
        return now - before;
      });
      const score = correlation(micDelta, refDelta);
      scores.set(lag, score);
      if (score > bestScore) {
        bestScore = score;
        bestLag = lag;
      }
    }
    if (bestLag < 0 || bestScore < cfg.minCorrelation) {
      return { reason: 'weakCorrelation' };
    }

    // A lag pinned to the edge of the search is evidence about the search, not
    // about the room: the true peak is probably just outside it, or the two
    // streams are timestamped by clocks that do not share an origin.
    if (bestLag === cfg.minDelayFrames || bestLag === cfg.maxDelayFrames) {
      return { reason: 'delayAtSearchEdge' };
    }

    let rival = Number.NEGATIVE_INFINITY;
    for (const [lag, score] of scores) {
      if (Math.abs(lag - bestLag) <= cfg.toleranceFrames) continue;
      if (score > rival) rival = score;
    }
    if (Number.isFinite(rival) && bestScore - rival < DELAY_PEAK_MARGIN) {
      return { reason: 'ambiguousDelay' };
    }

    const diffs: number[] = [];
    for (const frame of frames) {
      const ref = envelope(frame.startMs - bestLag * cfg.frameMs);
      if (ref < cfg.silenceThresholdDb) continue;
      diffs.push(frame.levelDb - ref);
    }
    if (diffs.length < cfg.minCalibrationFrames) {
      return { reason: 'insufficientReference' };
    }
    diffs.sort((a, b) => a - b);
    const couplingDb = percentile(diffs, COUPLING_PERCENTILE);
    if (couplingDb < MIN_PLAUSIBLE_COUPLING_DB || couplingDb > MAX_PLAUSIBLE_COUPLING_DB) {
      return { reason: 'couplingImplausible' };
    }

    return {
      reason: 'ready',
      estimate: { delayMs: bestLag * cfg.frameMs, couplingDb, correlation: bestScore },
    };
  }
}

/**
 * Cache a per instant lookup on the frame grid. The delay search asks for the
 * same reference instants once per candidate lag, and recomputing a decaying
 * maximum for each of them turns a cheap search into a quadratic one.
 */
function memoize(fn: (ms: number) => number, frameMs: number): (ms: number) => number {
  const cache = new Map<number, number>();
  return (ms: number) => {
    const key = Math.round(ms / frameMs);
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const value = fn(ms);
    cache.set(key, value);
    return value;
  };
}

/** Linear interpolated percentile of an ascending array. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return LEVEL_FLOOR_DB;
  const position = p * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.min(sorted.length - 1, lower + 1);
  const a = sorted[lower];
  const b = sorted[upper];
  if (a === undefined || b === undefined) return LEVEL_FLOOR_DB;
  return a + (b - a) * (position - lower);
}

/**
 * Pearson correlation of two equal length series. A series with no variance
 * scores 0 rather than NaN, because a flat candidate should lose the search
 * rather than propagate a value that compares false against everything.
 */
export function correlation(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 2) return 0;
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < n; i++) {
    sumA += a[i] ?? 0;
    sumB += b[i] ?? 0;
  }
  const meanA = sumA / n;
  const meanB = sumB / n;
  let cov = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < n; i++) {
    const da = (a[i] ?? 0) - meanA;
    const db = (b[i] ?? 0) - meanB;
    cov += da * db;
    varA += da * da;
    varB += db * db;
  }
  if (varA <= 0 || varB <= 0) return 0;
  return cov / Math.sqrt(varA * varB);
}
