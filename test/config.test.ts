import { describe, expect, it } from 'vitest';
import {
  DEFAULTS,
  EchoGateError,
  EchoWindowGate,
  LEVEL_FLOOR_DB,
  addDb,
  resolveOptions,
} from '../src/index.js';

function refusal(fn: () => unknown): EchoGateError {
  try {
    fn();
  } catch (error) {
    if (error instanceof EchoGateError) return error;
    throw error;
  }
  throw new Error('expected the call to refuse, but it returned');
}

describe('option resolution', () => {
  it('resolves defaults into whole frames', () => {
    const cfg = resolveOptions();
    expect(cfg.frameMs).toBe(DEFAULTS.frameMs);
    expect(cfg.minDelayFrames).toBe(2);
    expect(cfg.maxDelayFrames).toBe(40);
    expect(cfg.toleranceFrames).toBe(2);
    expect(cfg.tailFrames).toBe(25);
  });

  it('rounds a hold up so partial evidence never triggers a turn', () => {
    const cfg = resolveOptions({ bargeInHoldMs: 45 });
    expect(cfg.bargeInHoldFrames).toBe(5);
  });

  it('never lets a hold round down to zero frames', () => {
    const cfg = resolveOptions({ bargeInHoldMs: 0, releaseHoldMs: 0 });
    expect(cfg.bargeInHoldFrames).toBe(1);
    expect(cfg.releaseHoldFrames).toBe(1);
  });

  it('retains enough history to answer the longest lookback', () => {
    const cfg = resolveOptions({ maxDelayMs: 300, reverbTailMs: 100, calibrationWindowMs: 1000 });
    expect(cfg.historyMs).toBeGreaterThanOrEqual(1400);
  });

  it('refuses a frame length of zero', () => {
    const error = refusal(() => resolveOptions({ frameMs: 0 }));
    expect(error.code).toBe('badConfig');
    expect(error.message).toContain('frameMs');
  });

  it('refuses a frame longer than the effect it measures', () => {
    expect(refusal(() => resolveOptions({ frameMs: 250 })).code).toBe('badConfig');
  });

  it('refuses a non finite option and names the default', () => {
    const error = refusal(() => resolveOptions({ bargeInMarginDb: Number.NaN }));
    expect(error.message).toContain('NaN');
    expect(error.message).toContain(String(DEFAULTS.bargeInMarginDb));
  });

  it('refuses a non numeric option', () => {
    const error = refusal(() => resolveOptions({ frameMs: '10' as unknown as number }));
    expect(error.message).toContain('"10"');
  });

  it('refuses a delay search with fewer than two candidates', () => {
    const error = refusal(() => resolveOptions({ minDelayMs: 100, maxDelayMs: 105, frameMs: 10 }));
    expect(error.code).toBe('badConfig');
    expect(error.message).toContain('single candidate');
  });

  it('refuses a noise floor at or above the silence threshold', () => {
    const error = refusal(() => resolveOptions({ noiseFloorDb: -40, silenceThresholdDb: -55 }));
    expect(error.message).toContain('ambient room noise');
  });

  it('refuses a calibration requirement the window cannot hold', () => {
    const error = refusal(() => resolveOptions({ calibrationWindowMs: 500, minCalibrationMs: 800 }));
    expect(error.message).toContain('never be identified');
  });

  it('refuses a correlation floor of zero, which accepts any fit', () => {
    expect(refusal(() => resolveOptions({ minCorrelation: 0 })).code).toBe('badConfig');
  });

  it('accepts a correlation floor of one', () => {
    expect(resolveOptions({ minCorrelation: 1 }).minCorrelation).toBe(1);
  });

  it('refuses a level threshold outside the dBFS range', () => {
    expect(refusal(() => resolveOptions({ silenceThresholdDb: 400 })).code).toBe('badConfig');
  });

  it('surfaces the resolved configuration on the gate', () => {
    const gate = new EchoWindowGate({ frameMs: 20 });
    expect(gate.config.frameMs).toBe(20);
    expect(gate.config.minDelayFrames).toBe(1);
  });
});

describe('level arithmetic', () => {
  it('adds two equal levels as powers, not as levels', () => {
    expect(addDb(-30, -30)).toBeCloseTo(-26.99, 2);
  });

  it('leaves a level essentially unchanged by one far below it', () => {
    expect(addDb(-20, -90)).toBeCloseTo(-20, 4);
  });

  it('floors digital silence rather than letting it poison arithmetic', () => {
    const gate = new EchoWindowGate();
    const decision = gate.capture(0, Number.NEGATIVE_INFINITY);
    expect(decision.levelDb).toBe(LEVEL_FLOOR_DB);
    expect(decision.verdict).toBe('silence');
  });
});
