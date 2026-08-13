/**
 * A synthetic room, plus the two implementations this module exists to beat.
 *
 * The room is simulated in the level domain: the microphone at time t carries
 * the loudest of the delayed, decaying copies of what the speaker emitted, plus
 * a noise floor, plus whatever a human happens to be doing.
 */
import type { CaptureFrame, EchoGateOptions, RenderRun } from '../src/index.js';
import { EchoWindowGate } from '../src/index.js';

export const dbToPow = (db: number): number => Math.pow(10, db / 10);
export const powToDb = (pow: number): number => 10 * Math.log10(Math.max(pow, 1e-30));

/** Deterministic pseudo random source, so every scenario replays exactly. */
export function lcg(seed: number): () => number {
  let s = (seed >>> 0) || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * A speech shaped envelope: syllable length plateaus with a wide dynamic range.
 * The range is what makes the round trip delay identifiable at all, so a test
 * that wants an unidentifiable reference asks for a flat one instead.
 */
export function speechEnvelope(frames: number, seed: number, peakDb = -12, rangeDb = 26): number[] {
  const rand = lcg(seed);
  const out: number[] = [];
  let target = peakDb - rand() * rangeDb;
  let hold = 0;
  for (let i = 0; i < frames; i++) {
    if (hold <= 0) {
      target = peakDb - rand() * rangeDb;
      hold = 3 + Math.floor(rand() * 8);
    }
    hold--;
    out.push(target + (rand() - 0.5) * 2);
  }
  return out;
}

/** A flat envelope: a hold tone, or any generator that never modulates. */
export function flatEnvelope(frames: number, levelDb = -14): number[] {
  return new Array<number>(frames).fill(levelDb);
}

/**
 * An envelope of repeating bursts. It has plenty of dynamic range, so it passes
 * every identifiability check except the one that matters: shifting it by a
 * whole period reproduces it exactly, so several lags fit it equally well.
 */
export function periodicEnvelope(frames: number, periodFrames: number, loudDb = -12, quietDb = -34): number[] {
  const onFrames = Math.max(1, Math.floor(periodFrames * 0.4));
  const out: number[] = [];
  for (let i = 0; i < frames; i++) out.push(i % periodFrames < onFrames ? loudDb : quietDb);
  return out;
}

export interface Room {
  frameMs: number;
  delayMs: number;
  couplingDb: number;
  tailMs: number;
  decayDbPerMs: number;
  noiseDb: number;
}

export const ROOM: Room = {
  frameMs: 10,
  delayMs: 150,
  couplingDb: -18,
  tailMs: 200,
  decayDbPerMs: 0.06,
  noiseDb: -62,
};

/** Level rendered at an instant, or -Infinity where nothing was rendered. */
export function refLookup(runs: readonly RenderRun[], frameMs: number): (ms: number) => number {
  const map = new Map<number, number>();
  for (const run of runs) {
    run.levelsDb.forEach((level, i) => {
      map.set(Math.round((run.startMs + i * frameMs) / frameMs), level);
    });
  }
  return (ms: number) => map.get(Math.round(ms / frameMs)) ?? Number.NEGATIVE_INFINITY;
}

export interface CaptureSpan {
  startMs: number;
  frames: number;
  /** Level of a human voice at the microphone at this instant, in dBFS. */
  user?: (ms: number) => number;
}

export function captureFrom(runs: readonly RenderRun[], span: CaptureSpan, room: Room = ROOM): CaptureFrame[] {
  const ref = refLookup(runs, room.frameMs);
  const tailFrames = Math.round(room.tailMs / room.frameMs);
  const out: CaptureFrame[] = [];
  for (let i = 0; i < span.frames; i++) {
    const t = span.startMs + i * room.frameMs;
    let echoDb = Number.NEGATIVE_INFINITY;
    for (let k = 0; k <= tailFrames; k++) {
      const level = ref(t - room.delayMs - k * room.frameMs);
      if (!Number.isFinite(level)) continue;
      const decayed = level + room.couplingDb - k * room.frameMs * room.decayDbPerMs;
      if (decayed > echoDb) echoDb = decayed;
    }
    const echoPow = Number.isFinite(echoDb) ? dbToPow(echoDb) : 0;
    const userDb = span.user ? span.user(t) : Number.NEGATIVE_INFINITY;
    const pow = echoPow + dbToPow(room.noiseDb) + (Number.isFinite(userDb) ? dbToPow(userDb) : 0);
    out.push({ startMs: t, levelDb: powToDb(pow) });
  }
  return out;
}

/** A human speaking at a steady level between two instants. */
export function speaks(fromMs: number, toMs: number, levelDb: number): (ms: number) => number {
  return (ms) => (ms >= fromMs && ms < toMs ? levelDb : Number.NEGATIVE_INFINITY);
}

/**
 * Feed a recorded session through the gate the way a live pipeline would:
 * render frames pushed as they reach the output device, interleaved with the
 * capture frames of the same instant.
 */
export function streamSession(
  runs: readonly RenderRun[],
  capture: readonly CaptureFrame[],
  options: EchoGateOptions = {},
): EchoWindowGate {
  const frameMs = options.frameMs ?? 10;
  const ref = refLookup(runs, frameMs);
  const gate = new EchoWindowGate(options);
  for (const frame of capture) {
    const level = ref(frame.startMs);
    if (Number.isFinite(level)) gate.pushRender(frame.startMs, [level]);
    gate.capture(frame.startMs, frame.levelDb);
  }
  return gate;
}

/**
 * The obvious implementation. The microphone is gated for exactly the interval
 * during which frames were sent to the output, and for not one millisecond
 * more.
 */
export function naiveExactWindow(
  runs: readonly RenderRun[],
  capture: readonly CaptureFrame[],
  frameMs = 10,
  silenceDb = -55,
): ('suppressed' | 'user' | 'silence')[] {
  const ref = refLookup(runs, frameMs);
  return capture.map((frame) => {
    if (ref(frame.startMs) >= silenceDb) return 'suppressed';
    return frame.levelDb >= silenceDb ? 'user' : 'silence';
  });
}

/**
 * The obvious fix for the obvious implementation. The gate stays shut for a
 * fixed pad after the last rendered frame, long enough to cover the tail.
 */
export function naivePaddedWindow(
  runs: readonly RenderRun[],
  capture: readonly CaptureFrame[],
  padMs: number,
  frameMs = 10,
  silenceDb = -55,
): ('suppressed' | 'user' | 'silence')[] {
  const ref = refLookup(runs, frameMs);
  const padFrames = Math.round(padMs / frameMs);
  return capture.map((frame) => {
    for (let k = 0; k <= padFrames; k++) {
      if (ref(frame.startMs - k * frameMs) >= silenceDb) return 'suppressed';
    }
    return frame.levelDb >= silenceDb ? 'user' : 'silence';
  });
}

export function count<T>(values: readonly T[], match: T): number {
  return values.filter((value) => value === match).length;
}
