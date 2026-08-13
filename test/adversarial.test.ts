/**
 * The tests the two obvious implementations fail.
 *
 * Every scenario here is run through three gates: the exact playback window,
 * the padded playback window, and this module. The first two are not straw men,
 * they are what a voice agent ships with, and both of them agree with the right
 * answer on any recording where the two speakers never overlap.
 */
import { describe, expect, it } from 'vitest';
import { EchoWindowGate, analyzeSession } from '../src/index.js';
import {
  ROOM,
  captureFrom,
  count,
  flatEnvelope,
  naiveExactWindow,
  naivePaddedWindow,
  periodicEnvelope,
  speaks,
  speechEnvelope,
} from './helpers.js';

const AGENT = [{ startMs: 0, levelsDb: speechEnvelope(120, 31) }];
/** The last frame leaves the speaker at 1190 ms and lands at the mic at 1340. */
const PLAYBACK_ENDS_MS = 1200;
const TAIL_ENDS_MS = PLAYBACK_ENDS_MS + ROOM.delayMs + ROOM.tailMs;

describe('the tail the exact window misses', () => {
  const capture = captureFrom(AGENT, { startMs: 0, frames: 250 });

  it('is real: the microphone is still loud after playback stopped', () => {
    const after = capture.filter((f) => f.startMs >= PLAYBACK_ENDS_MS && f.startMs < TAIL_ENDS_MS);
    expect(after.filter((f) => f.levelDb >= -55).length).toBeGreaterThan(20);
  });

  it('makes the exact window transcribe the agent as a new user turn', () => {
    const labels = naiveExactWindow(AGENT, capture);
    const inTail = capture
      .map((frame, i) => ({ frame, label: labels[i] }))
      .filter((row) => row.frame.startMs >= PLAYBACK_ENDS_MS && row.frame.startMs < TAIL_ENDS_MS);
    expect(inTail.filter((row) => row.label === 'user').length).toBeGreaterThan(20);
  });

  it('does not fool this module', () => {
    const decisions = analyzeSession({ render: AGENT, capture });
    const inTail = decisions.filter((d) => d.startMs >= PLAYBACK_ENDS_MS && d.startMs < TAIL_ENDS_MS);
    expect(inTail.filter((d) => d.verdict === 'bargeIn')).toHaveLength(0);
    expect(inTail.filter((d) => d.verdict === 'echo').length).toBeGreaterThan(20);
  });
});

describe('the interruption the padded window swallows', () => {
  const BARGE_START_MS = 1250;
  const capture = captureFrom(AGENT, {
    startMs: 0,
    frames: 250,
    user: speaks(BARGE_START_MS, 1900, -20),
  });

  it('makes a pad long enough for the tail suppress the interruption', () => {
    const labels = naivePaddedWindow(AGENT, capture, 350);
    const inBarge = capture
      .map((frame, i) => ({ frame, label: labels[i] }))
      .filter((row) => row.frame.startMs >= BARGE_START_MS && row.frame.startMs < TAIL_ENDS_MS);
    expect(inBarge.length).toBeGreaterThan(0);
    expect(inBarge.every((row) => row.label === 'suppressed')).toBe(true);
  });

  it('does not fool this module', () => {
    const decisions = analyzeSession({ render: AGENT, capture });
    const first = decisions.find((d) => d.verdict === 'bargeIn');
    expect(first).toBeDefined();
    expect(first?.startMs).toBeLessThan(TAIL_ENDS_MS);
    expect(first?.startMs).toBeGreaterThanOrEqual(BARGE_START_MS);
  });

  it('leaves no pad that gets both scenarios right', () => {
    const quiet = captureFrom(AGENT, { startMs: 0, frames: 250 });
    const surviving: number[] = [];
    for (let padMs = 0; padMs <= 600; padMs += 10) {
      const tailLabels = naivePaddedWindow(AGENT, quiet, padMs);
      const tailLeaks = quiet.filter(
        (frame, i) => tailLabels[i] === 'user' && frame.startMs >= PLAYBACK_ENDS_MS,
      ).length;
      const bargeLabels = naivePaddedWindow(AGENT, capture, padMs);
      const bargeMissed = capture.filter(
        (frame, i) => bargeLabels[i] === 'suppressed' && frame.startMs >= BARGE_START_MS,
      ).length;
      if (tailLeaks === 0 && bargeMissed === 0) surviving.push(padMs);
    }
    expect(surviving).toHaveLength(0);
  });

  it('gets both scenarios right with one configuration', () => {
    const quiet = captureFrom(AGENT, { startMs: 0, frames: 250 });
    const quietDecisions = analyzeSession({ render: AGENT, capture: quiet });
    const bargeDecisions = analyzeSession({ render: AGENT, capture });
    expect(quietDecisions.filter((d) => d.verdict === 'bargeIn')).toHaveLength(0);
    expect(bargeDecisions.filter((d) => d.verdict === 'bargeIn').length).toBeGreaterThan(20);
  });
});

describe('the overlap the exact window cannot see at all', () => {
  const LONG = [{ startMs: 0, levelsDb: speechEnvelope(200, 5) }];
  const capture = captureFrom(LONG, { startMs: 0, frames: 250, user: speaks(1200, 1700, -18) });

  it('is invisible to the exact window, which suppresses the whole utterance', () => {
    const labels = naiveExactWindow(LONG, capture);
    const during = capture
      .map((frame, i) => ({ frame, label: labels[i] }))
      .filter((row) => row.frame.startMs >= 1200 && row.frame.startMs < 1700);
    expect(count(during.map((row) => row.label), 'user')).toBe(0);
  });

  it('is invisible to every padded window too, for the same reason', () => {
    for (const padMs of [0, 100, 300, 500]) {
      const labels = naivePaddedWindow(LONG, capture, padMs);
      const during = capture
        .map((frame, i) => ({ frame, label: labels[i] }))
        .filter((row) => row.frame.startMs >= 1200 && row.frame.startMs < 1700);
      expect(count(during.map((row) => row.label), 'user')).toBe(0);
    }
  });

  it('does not fool this module', () => {
    const decisions = analyzeSession({ render: LONG, capture });
    const during = decisions.filter((d) => d.startMs >= 1300 && d.startMs < 1700);
    expect(during.every((d) => d.verdict === 'bargeIn')).toBe(true);
  });
});

describe('why hand written tests do not catch any of this', () => {
  it('has all three implementations agree when the speakers never overlap', () => {
    // Playback, then a clean gap longer than any tail, then the user speaks.
    const capture = captureFrom(AGENT, { startMs: 0, frames: 300, user: speaks(2000, 2600, -22) });
    const exact = naiveExactWindow(AGENT, capture);
    const padded = naivePaddedWindow(AGENT, capture, 350);
    const decisions = analyzeSession({ render: AGENT, capture });

    const userWindow = capture
      .map((frame, i) => ({ frame, exact: exact[i], padded: padded[i], decision: decisions[i] }))
      .filter((row) => row.frame.startMs >= 2100 && row.frame.startMs < 2600);
    expect(userWindow.every((row) => row.exact === 'user')).toBe(true);
    expect(userWindow.every((row) => row.padded === 'user')).toBe(true);
    expect(userWindow.every((row) => row.decision?.verdict === 'bargeIn')).toBe(true);
  });
});

describe('refusing rather than guessing', () => {
  it('will not pin a delay against a hold tone', () => {
    const tone = [{ startMs: 0, levelsDb: flatEnvelope(300, -14) }];
    const capture = captureFrom(tone, { startMs: 0, frames: 320 });
    const gate = new EchoWindowGate();
    for (const run of tone) gate.pushRender(run.startMs, run.levelsDb);
    const decisions = capture.map((f) => gate.capture(f.startMs, f.levelDb));
    expect(gate.calibration.known).toBe(false);
    expect(gate.calibration.reason).toBe('referenceTooFlat');
    const loud = decisions.filter((d) => d.levelDb >= -55);
    expect(loud.length).toBeGreaterThan(100);
    expect(loud.every((d) => d.verdict === 'indeterminate')).toBe(true);
    expect(decisions.filter((d) => d.verdict === 'echo')).toHaveLength(0);
    expect(decisions.filter((d) => d.verdict === 'bargeIn')).toHaveLength(0);
  });

  it('will not pick one of several equally good delays', () => {
    // A 200 ms cycle, so a delay of 150 ms fits exactly as well as one of 350.
    const loop = [{ startMs: 0, levelsDb: periodicEnvelope(600, 20) }];
    const capture = captureFrom(loop, { startMs: 2000, frames: 200 });
    const gate = new EchoWindowGate();
    for (const run of loop) gate.pushRender(run.startMs, run.levelsDb);
    for (const frame of capture) gate.capture(frame.startMs, frame.levelDb);
    expect(gate.calibration.known).toBe(false);
    expect(gate.calibration.reason).toBe('ambiguousDelay');
  });

  it('will not report a delay that sat on the edge of its own search range', () => {
    // The true round trip is 150 ms and the search starts there, so the winning
    // lag is the first one tried. That is a fact about the search, not the room.
    const capture = captureFrom(AGENT, { startMs: 0, frames: 250 });
    const gate = new EchoWindowGate({ minDelayMs: 150 });
    for (const run of AGENT) gate.pushRender(run.startMs, run.levelsDb);
    for (const frame of capture) gate.capture(frame.startMs, frame.levelDb);
    expect(gate.calibration.known).toBe(false);
    expect(gate.calibration.reason).toBe('delayAtSearchEdge');
  });

  it('will not treat an unmeasured path as an absent one', () => {
    const capture = captureFrom(AGENT, { startMs: 0, frames: 60 });
    const decisions = analyzeSession({ render: AGENT, capture });
    const heard = decisions.filter((d) => d.levelDb >= -55);
    expect(heard.length).toBeGreaterThan(10);
    expect(heard.every((d) => d.verdict === 'indeterminate')).toBe(true);
    expect(decisions.filter((d) => d.verdict === 'bargeIn')).toHaveLength(0);
  });

  it('does report a barge in with no playback, where no path is needed', () => {
    const capture = captureFrom([], { startMs: 0, frames: 60, user: speaks(200, 500, -25) });
    const decisions = analyzeSession({ render: [], capture });
    expect(decisions.filter((d) => d.verdict === 'bargeIn').length).toBeGreaterThan(20);
    expect(decisions.filter((d) => d.reason === 'pathUnknown')).toHaveLength(0);
  });
});
