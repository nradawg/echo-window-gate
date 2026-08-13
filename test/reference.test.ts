import { describe, expect, it } from 'vitest';
import {
  EchoGateError,
  LEVEL_FLOOR_DB,
  PathEstimator,
  RenderTimeline,
  correlation,
  percentile,
  resolveOptions,
} from '../src/index.js';
import { ROOM, captureFrom, flatEnvelope, speechEnvelope } from './helpers.js';

const cfg = resolveOptions();

describe('render timeline', () => {
  it('reads back the level rendered at an instant', () => {
    const timeline = new RenderTimeline(cfg);
    timeline.push(100, [-20, -25, -30]);
    expect(timeline.levelAt(100)).toBe(-20);
    expect(timeline.levelAt(105)).toBe(-20);
    expect(timeline.levelAt(110)).toBe(-25);
    expect(timeline.levelAt(120)).toBe(-30);
  });

  it('reports the floor where nothing was rendered', () => {
    const timeline = new RenderTimeline(cfg);
    timeline.push(100, [-20]);
    expect(timeline.levelAt(50)).toBe(LEVEL_FLOOR_DB);
    expect(timeline.levelAt(110)).toBe(LEVEL_FLOOR_DB);
  });

  it('merges contiguous runs so streaming synthesis stays one segment', () => {
    const timeline = new RenderTimeline(cfg);
    timeline.push(0, [-20]);
    timeline.push(10, [-21]);
    timeline.push(20, [-22]);
    expect(timeline.frameCount).toBe(3);
    expect(timeline.endMs).toBe(30);
    expect(timeline.levelAt(20)).toBe(-22);
  });

  it('keeps a gap between utterances as an absence, not as silence frames', () => {
    const timeline = new RenderTimeline(cfg);
    timeline.push(0, [-20, -20]);
    timeline.push(500, [-25]);
    expect(timeline.frameCount).toBe(3);
    expect(timeline.levelAt(200)).toBe(LEVEL_FLOOR_DB);
    expect(timeline.levelAt(500)).toBe(-25);
  });

  it('finds a level across many segments', () => {
    const timeline = new RenderTimeline(cfg);
    for (let i = 0; i < 200; i++) timeline.push(i * 1000, [-10 - (i % 40)]);
    expect(timeline.levelAt(150_000)).toBe(-40);
    expect(timeline.levelAt(150_005)).toBe(-40);
    expect(timeline.levelAt(150_010)).toBe(LEVEL_FLOOR_DB);
  });

  it('collects the levels inside a half open range', () => {
    const timeline = new RenderTimeline(cfg);
    timeline.push(0, [-10, -20, -30, -40]);
    expect(timeline.levelsBetween(10, 30)).toEqual([-20, -30]);
    expect(timeline.levelsBetween(0, 0)).toEqual([]);
  });

  it('drops whole segments that fall out of history', () => {
    const timeline = new RenderTimeline(cfg);
    timeline.push(0, [-10, -10]);
    timeline.push(1000, [-20]);
    timeline.prune(500);
    expect(timeline.frameCount).toBe(1);
    expect(timeline.levelAt(0)).toBe(LEVEL_FLOOR_DB);
  });

  it('trims the leading part of a segment that straddles the cut', () => {
    const timeline = new RenderTimeline(cfg);
    timeline.push(0, [-10, -11, -12, -13]);
    timeline.prune(20);
    expect(timeline.frameCount).toBe(2);
    expect(timeline.levelAt(10)).toBe(LEVEL_FLOOR_DB);
    expect(timeline.levelAt(20)).toBe(-12);
  });

  it('refuses an empty run, which cannot be told from never rendering', () => {
    const timeline = new RenderTimeline(cfg);
    const error = (() => {
      try {
        timeline.push(0, []);
      } catch (e) {
        return e as EchoGateError;
      }
      throw new Error('expected a refusal');
    })();
    expect(error.code).toBe('badFrame');
    expect(error.message).toContain('silence at the speaker');
  });

  it('refuses two levels for the same instant', () => {
    const timeline = new RenderTimeline(cfg);
    timeline.push(0, [-20, -20, -20]);
    try {
      timeline.push(10, [-30]);
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as EchoGateError).code).toBe('overlappingRender');
    }
  });

  it('refuses a render level whose units cannot be dBFS', () => {
    const timeline = new RenderTimeline(cfg);
    try {
      timeline.push(0, [-20, 32_768]);
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as EchoGateError).code).toBe('badFrame');
      expect((error as EchoGateError).message).toContain('dBFS');
    }
  });

  it('refuses a render level that is not a number at all', () => {
    const timeline = new RenderTimeline(cfg);
    try {
      timeline.push(0, [-20, Number.NaN]);
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as EchoGateError).code).toBe('badFrame');
    }
  });

  it('accepts digital silence as a rendered level', () => {
    const timeline = new RenderTimeline(cfg);
    timeline.push(0, [Number.NEGATIVE_INFINITY, -20]);
    expect(timeline.levelAt(0)).toBe(LEVEL_FLOOR_DB);
    expect(timeline.levelAt(10)).toBe(-20);
  });
});

describe('correlation and percentile', () => {
  it('scores an identical series at one', () => {
    expect(correlation([1, 2, 3, 4], [1, 2, 3, 4])).toBeCloseTo(1, 10);
  });

  it('scores an inverted series at minus one', () => {
    expect(correlation([1, 2, 3, 4], [4, 3, 2, 1])).toBeCloseTo(-1, 10);
  });

  it('scores a series with no variance at zero rather than NaN', () => {
    expect(correlation([1, 2, 3], [5, 5, 5])).toBe(0);
    expect(Number.isNaN(correlation([1, 2, 3], [5, 5, 5]))).toBe(false);
  });

  it('scores a series too short to have a shape at zero', () => {
    expect(correlation([1], [1])).toBe(0);
  });

  it('interpolates between the two nearest samples', () => {
    expect(percentile([0, 10, 20, 30], 0.5)).toBeCloseTo(15, 10);
    expect(percentile([0, 10, 20, 30], 0)).toBe(0);
    expect(percentile([0, 10, 20, 30], 1)).toBe(30);
  });

  it('returns the floor for an empty sample', () => {
    expect(percentile([], 0.5)).toBe(LEVEL_FLOOR_DB);
  });
});

function feed(estimator: PathEstimator, timeline: RenderTimeline, levels: number[], startMs = 0): void {
  const capture = captureFrom([{ startMs, levelsDb: levels }], { startMs, frames: levels.length + 40 });
  for (const frame of capture) estimator.observe(frame.startMs, frame.levelDb, true);
}

describe('path estimation', () => {
  it('recovers the round trip delay and the coupling of a simulated room', () => {
    const timeline = new RenderTimeline(cfg);
    const levels = speechEnvelope(150, 11);
    timeline.push(0, levels);
    const estimator = new PathEstimator(cfg);
    feed(estimator, timeline, levels);
    const result = estimator.estimate(timeline);
    expect(result.reason).toBe('ready');
    expect(result.estimate?.delayMs).toBeCloseTo(ROOM.delayMs, 0);
    expect(result.estimate?.couplingDb).toBeCloseTo(ROOM.couplingDb, 0);
  });

  it('refuses a reference that holds one level, since every lag fits it', () => {
    const timeline = new RenderTimeline(cfg);
    const levels = flatEnvelope(200, -14);
    timeline.push(0, levels);
    const estimator = new PathEstimator(cfg);
    feed(estimator, timeline, levels);
    const result = estimator.estimate(timeline);
    expect(result.reason).toBe('referenceTooFlat');
    expect(result.estimate).toBeUndefined();
  });

  it('refuses before enough playback has been observed', () => {
    const timeline = new RenderTimeline(cfg);
    const levels = speechEnvelope(10, 3);
    timeline.push(0, levels);
    const estimator = new PathEstimator(cfg);
    feed(estimator, timeline, levels);
    expect(estimator.estimate(timeline).reason).toBe('insufficientReference');
  });

  it('refuses when the microphone is loud but hearing something else', () => {
    const timeline = new RenderTimeline(cfg);
    timeline.push(0, speechEnvelope(200, 5));
    const estimator = new PathEstimator(cfg);
    // A different voice at a comfortable level, unrelated to what was played.
    const stranger = speechEnvelope(200, 77, -28, 14);
    for (let i = 0; i < 200; i++) estimator.observe(i * 10, stranger[i] ?? -30, true);
    const result = estimator.estimate(timeline);
    expect(result.estimate).toBeUndefined();
    expect(['weakCorrelation', 'ambiguousDelay']).toContain(result.reason);
  });

  it('refuses when the microphone stayed on its noise floor throughout', () => {
    const timeline = new RenderTimeline(cfg);
    timeline.push(0, speechEnvelope(200, 6));
    const estimator = new PathEstimator(cfg);
    for (let i = 0; i < 200; i++) estimator.observe(i * 10, -62 + (i % 5) * 0.2, true);
    expect(estimator.estimate(timeline).reason).toBe('insufficientReference');
  });

  it('forgets observations once the playback that explained them has aged out', () => {
    const timeline = new RenderTimeline(cfg);
    const levels = speechEnvelope(150, 9);
    timeline.push(0, levels);
    const estimator = new PathEstimator(cfg);
    const capture = captureFrom([{ startMs: 0, levelsDb: levels }], { startMs: 0, frames: 190 });
    for (const frame of capture) estimator.observe(frame.startMs, frame.levelDb, true);
    expect(estimator.estimate(timeline).reason).toBe('ready');

    // Two more seconds of a quiet room, which is longer than the calibration
    // window, so every frame that ever heard the playback is gone.
    for (let i = 0; i < 200; i++) estimator.observe(1900 + i * 10, -62, true);
    expect(estimator.estimate(timeline).reason).toBe('insufficientReference');
  });

  it('starts over completely when reset', () => {
    const timeline = new RenderTimeline(cfg);
    const levels = speechEnvelope(150, 13);
    timeline.push(0, levels);
    const estimator = new PathEstimator(cfg);
    const capture = captureFrom([{ startMs: 0, levelsDb: levels }], { startMs: 0, frames: 190 });
    for (const frame of capture) estimator.observe(frame.startMs, frame.levelDb, true);
    expect(estimator.estimate(timeline).reason).toBe('ready');
    estimator.reset();
    expect(estimator.estimate(timeline).reason).toBe('insufficientReference');
  });

  it('refuses when the true delay sits outside the search range', () => {
    const narrow = resolveOptions({ maxDelayMs: 100 });
    const timeline = new RenderTimeline(narrow);
    const levels = speechEnvelope(150, 17);
    timeline.push(0, levels);
    const estimator = new PathEstimator(narrow);
    const capture = captureFrom([{ startMs: 0, levelsDb: levels }], { startMs: 0, frames: 190 });
    for (const frame of capture) estimator.observe(frame.startMs, frame.levelDb, true);
    const result = estimator.estimate(timeline);
    expect(result.estimate).toBeUndefined();
    expect(['delayAtSearchEdge', 'weakCorrelation']).toContain(result.reason);
  });

  it('drops frames marked unusable instead of averaging a second voice in', () => {
    const estimator = new PathEstimator(cfg);
    const timeline = new RenderTimeline(cfg);
    timeline.push(0, speechEnvelope(150, 4));
    for (let i = 0; i < 150; i++) estimator.observe(i * 10, -30, false);
    expect(estimator.estimate(timeline).reason).toBe('insufficientReference');
  });
});
