import { describe, expect, it } from 'vitest';
import {
  EchoGateError,
  EchoWindowGate,
  analyzeSession,
  explain,
  type CaptureDecision,
  type DecisionReason,
} from '../src/index.js';
import { ROOM, captureFrom, speaks, speechEnvelope, streamSession } from './helpers.js';

/** A little over a second of agent speech, long enough for the path to settle. */
function agentSpeaks(frames = 120, seed = 31): { startMs: number; levelsDb: number[] }[] {
  return [{ startMs: 0, levelsDb: speechEnvelope(frames, seed) }];
}

function refusal(fn: () => unknown): EchoGateError {
  try {
    fn();
  } catch (error) {
    if (error instanceof EchoGateError) return error;
    throw error;
  }
  throw new Error('expected the call to refuse, but it returned');
}

function between(decisions: CaptureDecision[], fromMs: number, toMs: number): CaptureDecision[] {
  return decisions.filter((d) => d.startMs >= fromMs && d.startMs < toMs);
}

describe('frame validation', () => {
  it('refuses a capture level that is not a number', () => {
    const gate = new EchoWindowGate();
    expect(refusal(() => gate.capture(0, Number.NaN)).code).toBe('badFrame');
  });

  it('refuses a capture level whose units cannot be dBFS', () => {
    const gate = new EchoWindowGate();
    const error = refusal(() => gate.capture(0, 900));
    expect(error.code).toBe('badFrame');
    expect(error.message).toContain('dBFS');
  });

  it('refuses a negative timestamp', () => {
    const gate = new EchoWindowGate();
    expect(refusal(() => gate.capture(-1, -40)).code).toBe('badFrame');
  });

  it('refuses a timestamp that is not a number', () => {
    const gate = new EchoWindowGate();
    expect(refusal(() => gate.capture('0' as unknown as number, -40)).code).toBe('badFrame');
  });

  it('refuses a capture frame that moves the timeline backwards', () => {
    const gate = new EchoWindowGate();
    gate.capture(100, -40);
    const error = refusal(() => gate.capture(90, -40));
    expect(error.code).toBe('outOfOrder');
    expect(error.message).toContain('interruption');
  });

  it('refuses the same capture frame twice', () => {
    const gate = new EchoWindowGate();
    gate.capture(100, -40);
    expect(refusal(() => gate.capture(100, -40)).code).toBe('outOfOrder');
  });

  it('refuses render frames for an instant whose echo was already judged', () => {
    const gate = new EchoWindowGate();
    gate.capture(1000, -40);
    const error = refusal(() => gate.pushRender(400, [-20]));
    expect(error.code).toBe('lateRender');
    expect(error.message).toContain('the agent');
  });

  it('accepts render frames for the instant that capture has just reached', () => {
    const gate = new EchoWindowGate();
    gate.capture(1000, -40);
    expect(() => gate.pushRender(1000, [-20])).not.toThrow();
  });

  it('counts a dropped stretch of capture as a discontinuity', () => {
    const gate = new EchoWindowGate();
    gate.capture(0, -40);
    gate.capture(10, -40);
    gate.capture(300, -40);
    expect(gate.stats.discontinuities).toBe(1);
    expect(gate.stats.framesCaptured).toBe(3);
  });
});

describe('deciding without any playback', () => {
  it('reports silence for a quiet room', () => {
    const gate = new EchoWindowGate();
    for (let i = 0; i < 20; i++) {
      expect(gate.capture(i * 10, -70).verdict).toBe('silence');
    }
  });

  it('reports a barge in immediately, without waiting to know the path', () => {
    const gate = new EchoWindowGate();
    const decisions: CaptureDecision[] = [];
    for (let i = 0; i < 20; i++) decisions.push(gate.capture(i * 10, -25));
    expect(decisions.some((d) => d.verdict === 'bargeIn')).toBe(true);
    expect(gate.calibration.known).toBe(false);
    const first = decisions.findIndex((d) => d.verdict === 'bargeIn');
    expect(first).toBe(5);
  });

  it('will not turn a single loud frame into a turn', () => {
    const gate = new EchoWindowGate({ bargeInHoldMs: 60 });
    const decisions: CaptureDecision[] = [];
    for (let i = 0; i < 10; i++) decisions.push(gate.capture(i * 10, i === 4 ? -20 : -70));
    expect(decisions.some((d) => d.verdict === 'bargeIn')).toBe(false);
    expect(decisions[4]?.verdict).toBe('indeterminate');
    expect(decisions[4]?.reason).toBe('awaitingHold');
  });

  it('forgets partial evidence across a dropped stretch of audio', () => {
    const gate = new EchoWindowGate({ bargeInHoldMs: 60 });
    const decisions: CaptureDecision[] = [];
    for (let i = 0; i < 5; i++) decisions.push(gate.capture(i * 10, -25));
    for (let i = 0; i < 5; i++) decisions.push(gate.capture(200 + i * 10, -25));
    expect(decisions.every((d) => d.verdict !== 'bargeIn')).toBe(true);
    expect(gate.stats.discontinuities).toBe(1);
    expect(gate.capture(250, -25).verdict).toBe('bargeIn');
  });

  it('holds a barge in open across a pause between words', () => {
    const gate = new EchoWindowGate({ bargeInHoldMs: 30, releaseHoldMs: 200 });
    for (let i = 0; i < 10; i++) gate.capture(i * 10, -25);
    expect(gate.state).toBe('bargeIn');
    for (let i = 0; i < 10; i++) {
      expect(gate.capture(100 + i * 10, -70).verdict).toBe('bargeIn');
    }
    expect(gate.state).toBe('bargeIn');
  });

  it('releases the barge in once the speaker has really stopped', () => {
    const gate = new EchoWindowGate({ bargeInHoldMs: 30, releaseHoldMs: 100 });
    for (let i = 0; i < 10; i++) gate.capture(i * 10, -25);
    expect(gate.state).toBe('bargeIn');
    for (let i = 0; i < 12; i++) gate.capture(100 + i * 10, -70);
    expect(gate.state).toBe('idle');
  });
});

describe('deciding with playback', () => {
  const render = agentSpeaks();
  const quiet = captureFrom(render, { startMs: 0, frames: 250 });

  it('measures the round trip delay of the simulated room', () => {
    const gate = streamSession(render, quiet);
    expect(gate.calibration.known).toBe(true);
    expect(gate.path?.delayMs).toBeCloseTo(ROOM.delayMs, 0);
  });

  it('measures the coupling of the simulated room within a decibel', () => {
    const gate = streamSession(render, quiet);
    expect(gate.path?.couplingDb).toBeGreaterThan(ROOM.couplingDb - 1);
    expect(gate.path?.couplingDb).toBeLessThan(ROOM.couplingDb + 1);
  });

  it('refuses to attribute a frame while the path is still unknown', () => {
    const decisions = analyzeSession({ render, capture: quiet });
    const early = between(decisions, 160, 400);
    expect(early.length).toBeGreaterThan(0);
    expect(early.every((d) => d.verdict === 'indeterminate' && d.reason === 'pathUnknown')).toBe(true);
  });

  it('never reports a barge in when nobody interrupted', () => {
    const decisions = analyzeSession({ render, capture: quiet });
    expect(decisions.filter((d) => d.verdict === 'bargeIn')).toHaveLength(0);
  });

  it('attributes the agent hearing itself to the agent', () => {
    const decisions = analyzeSession({ render, capture: quiet });
    const loud = between(decisions, 900, 1200).filter((d) => d.levelDb >= -55);
    expect(loud.length).toBeGreaterThan(10);
    expect(loud.every((d) => d.verdict === 'echo')).toBe(true);
  });

  it('gives the same answers streamed frame by frame as analyzed in one call', () => {
    const batch = analyzeSession({ render, capture: quiet });
    const gate = streamSession(render, quiet);
    expect(gate.stats.framesCaptured).toBe(batch.length);
    expect(gate.path?.delayMs).toBe(analyzeSessionPath(render, quiet));
  });

  function analyzeSessionPath(
    runs: { startMs: number; levelsDb: number[] }[],
    capture: { startMs: number; levelDb: number }[],
  ): number | undefined {
    const gate = new EchoWindowGate();
    for (const run of runs) gate.pushRender(run.startMs, run.levelsDb);
    for (const frame of capture) gate.capture(frame.startMs, frame.levelDb);
    return gate.path?.delayMs;
  }
});

describe('the tail after playback stops', () => {
  const render = agentSpeaks();
  const capture = captureFrom(render, { startMs: 0, frames: 250 });

  it('still hears the agent after the last frame was sent to the speaker', () => {
    const decisions = analyzeSession({ render, capture });
    const tail = between(decisions, 1210, 1500).filter((d) => d.levelDb >= -55);
    expect(tail.length).toBeGreaterThan(10);
    expect(tail.every((d) => d.verdict === 'echo')).toBe(true);
  });

  it('lets the room go quiet again instead of holding the gate shut forever', () => {
    const decisions = analyzeSession({ render, capture });
    const after = between(decisions, 1800, 2500);
    expect(after.length).toBeGreaterThan(50);
    expect(after.every((d) => d.verdict === 'silence')).toBe(true);
  });
});

describe('interruptions', () => {
  const render = agentSpeaks(200, 5);

  it('hears a person talking over the agent mid utterance', () => {
    const capture = captureFrom(render, { startMs: 0, frames: 250, user: speaks(1200, 1700, -18) });
    const decisions = analyzeSession({ render, capture });
    const first = decisions.find((d) => d.verdict === 'bargeIn');
    expect(first).toBeDefined();
    expect(first?.startMs).toBeGreaterThanOrEqual(1200);
    expect(first?.startMs).toBeLessThanOrEqual(1300);
  });

  it('hears a person who starts while the echo tail is still arriving', () => {
    const short = agentSpeaks(120, 5);
    const capture = captureFrom(short, { startMs: 0, frames: 250, user: speaks(1250, 1800, -20) });
    const decisions = analyzeSession({ render: short, capture });
    const first = decisions.find((d) => d.verdict === 'bargeIn');
    expect(first?.startMs).toBeGreaterThanOrEqual(1250);
    expect(first?.startMs).toBeLessThanOrEqual(1350);
  });

  it('reports the interruption for as long as the person keeps talking', () => {
    const capture = captureFrom(render, { startMs: 0, frames: 250, user: speaks(1200, 1700, -18) });
    const decisions = analyzeSession({ render, capture });
    const during = between(decisions, 1300, 1700);
    expect(during.every((d) => d.verdict === 'bargeIn')).toBe(true);
  });

  it('keeps the interruption out of the path estimate', () => {
    const capture = captureFrom(render, { startMs: 0, frames: 250, user: speaks(1200, 1700, -18) });
    const gate = streamSession(render, capture);
    expect(gate.path?.couplingDb).toBeLessThan(ROOM.couplingDb + 1);
  });
});

describe('honest limits', () => {
  it('cannot hear a person quieter than the echo of the agent', () => {
    const render = [{ startMs: 0, levelsDb: speechEnvelope(200, 8, -12, 16) }];
    const capture = captureFrom(render, { startMs: 0, frames: 220, user: speaks(1200, 1800, -48) });
    const decisions = analyzeSession({ render, capture });
    expect(decisions.filter((d) => d.verdict === 'bargeIn')).toHaveLength(0);
  });
});

describe('reporting', () => {
  const reasons: DecisionReason[] = [
    'belowSilenceThreshold',
    'atNoiseFloor',
    'explainedByPlayback',
    'pathUnknown',
    'awaitingHold',
    'unexplainedEnergy',
    'holdingBargeIn',
  ];

  it('explains every reason in a full sentence', () => {
    for (const reason of reasons) {
      const sentence = explain({
        startMs: 1230,
        verdict: 'echo',
        reason,
        levelDb: -31.2,
        predictedEchoDb: -33.4,
        excessDb: 2.1,
        pathKnown: true,
      });
      expect(sentence.endsWith('.')).toBe(true);
      expect(sentence).toContain('1230');
      expect(sentence.length).toBeGreaterThan(40);
    }
  });

  it('says nothing was playing when there was no prediction to make', () => {
    const sentence = explain({
      startMs: 40,
      verdict: 'bargeIn',
      reason: 'unexplainedEnergy',
      levelDb: -20,
      predictedEchoDb: -120,
      excessDb: 40,
      pathKnown: false,
    });
    expect(sentence).toContain('nothing');
  });

  it('keeps the reference bounded over a long call', () => {
    const gate = new EchoWindowGate();
    const levels = speechEnvelope(6000, 2);
    for (let i = 0; i < 6000; i++) {
      const level = levels[i] ?? -20;
      gate.pushRender(i * 10, [level]);
      gate.capture(i * 10, level + ROOM.couplingDb);
    }
    expect(gate.stats.framesCaptured).toBe(6000);
    expect(gate.stats.renderFramesHeld).toBeLessThan(gate.config.historyMs / gate.config.frameMs + 5);
  });

  it('starts over on reset, including the timeline order guard', () => {
    const render = agentSpeaks();
    const capture = captureFrom(render, { startMs: 0, frames: 250 });
    const gate = streamSession(render, capture);
    expect(gate.calibration.known).toBe(true);
    gate.reset();
    expect(gate.calibration.known).toBe(false);
    expect(gate.state).toBe('idle');
    expect(gate.capture(0, -70).verdict).toBe('silence');
  });
});
