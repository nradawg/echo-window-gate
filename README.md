# echo-window-gate

Decide whether inbound speech is the agent's own audio coming back through the room, or a person interrupting.

```ts
import { EchoWindowGate } from 'echo-window-gate';

const gate = new EchoWindowGate({ frameMs: 10 });

// Push the level of every frame as it is handed to the output device.
tts.on('frame', (frame) => gate.pushRender(frame.startMs, [frame.levelDb]));

// Judge every captured frame.
mic.on('frame', (frame) => {
  const { verdict, excessDb } = gate.capture(frame.startMs, frame.levelDb);

  if (verdict === 'bargeIn') stopSpeaking();       // the user is talking
  if (verdict === 'echo') dropFrame();             // this is us, do not transcribe it
  if (verdict === 'indeterminate') holdFrame();    // the module will not guess
});
```

Levels are dBFS, one number per frame, from whatever meter the pipeline already has. There are no runtime dependencies and no audio buffers involved: this module reasons about envelopes, not samples.

## The obvious implementation is wrong in two directions at once

Gate the microphone for exactly the interval during which text to speech frames were sent to the output:

```
render   |###############|
mic      |###############|~~~~~~~~~|
                          ^ gate reopens here
```

The acoustic round trip delivers the agent's own tail to the microphone 100 to 300 ms after playback stopped. The gate is already open, so the agent's final syllable arrives as fresh microphone audio, gets transcribed, and the agent answers a phrase nobody said. In a real deployment this shows up as the assistant replying to itself once or twice a minute.

The obvious fix is a pad:

```
render   |###############|
gate     |###############|=========|
mic      |###############|~~~~~~~~~|
                          ^ user interrupts here, into a closed gate
```

Now the tail is covered and every interruption inside the pad is gone. That window is not a random slice of the conversation. It is the end of the agent's sentence, which is exactly when people interrupt.

There is no pad that fixes both. The test `leaves no pad that gets both scenarios right` sweeps every pad from 0 to 600 ms across two recordings, one with a tail and one with an interruption starting in it, and finds that none of them passes both. Meanwhile both variants agree with a correct implementation on any recording where the two speakers never overlap, which is every recording anyone writes by hand.

## Stop asking a question about time

The question is not "is the microphone inside the interval during which we were playing". It is "is there more energy at the microphone right now than the audio we played can account for". Answering that requires knowing what the agent's own audio should measure at the microphone at this instant, which takes two numbers, and both of them are properties of a particular speaker in a particular room at a particular volume:

**The round trip delay** is found by correlating the microphone envelope against the reference envelope over every candidate lag. Two details matter. The correlation runs on the frame to frame change rather than the level, because both streams share the same slow rise and fall through an utterance and that shared shape produces a peak twenty frames wide. And it runs only over frames the microphone actually heard, because the reference is metered before the room attenuates it: while the microphone sits flat on its noise floor the reference is still visibly modulating, and correlating those regions rewards whichever lag best aligns a real modulation with a flat line. That single mistake produced a confident delay 50 ms wrong from a window recorded one second after playback ended.

**The coupling** is a low percentile of the per frame difference between the microphone and the shifted reference, not a mean or a median. Energy adds, so contamination (a talking human, a chair, a door) can only push that difference up. The low tail of the distribution is the only part guaranteed to be echo and nothing else, which is what makes the estimate survive being computed during a conversation rather than during a calibration tone.

The prediction is then a decaying maximum over the reference: the loudest of the copies the room is still returning, each attenuated by how long ago it left. The tail is inside the model rather than bolted onto the edge of a window, so the allowance shrinks as the room quiets down instead of holding the gate shut for a fixed pad. A person louder than the fading tail clears the margin and is reported, at a point in time where the padded gate is still deaf.

Because the test is a comparison and not a window, it keeps running during the echo. The tail never has to be traded against the interruption.

## Refusing rather than guessing

A delay is not always identifiable, and the failure is silent: a bad correlation peak looks exactly as confident as a good one. Four cases are refused outright, and while a refusal stands, frames that could contain echo come back as `indeterminate` instead of being attributed to either party.

- **A flat reference.** A hold tone or a music bed with no dynamic range fits every lag equally well. Reported as `referenceTooFlat`.
- **A periodic reference.** A repeating pattern fits at the true delay and at the true delay plus a whole period. The winning lag has to beat every lag outside the tolerance bracket by a margin, not just win. Reported as `ambiguousDelay`.
- **A peak on the edge of the search range.** That is evidence about the search, not about the room: the true delay is probably just outside it, or the two streams are timestamped by clocks that do not share an origin. Reported as `delayAtSearchEdge`.
- **An implausible coupling.** A room does not return audio louder than it left. This mostly catches one stream being metered in linear amplitude while the other is in dBFS. Reported as `couplingImplausible`.

`indeterminate` also covers the frames before a barge in has lasted long enough to be speech. Calling those echo would be a claim the model cannot support, and calling them a barge in would make every cough a new turn.

Integration mistakes are hard errors rather than in band verdicts, because they are bugs and not conditions. Pushing render frames for an instant whose echo has already been judged raises `lateRender`, since those capture frames were compared against a reference this module believed was silent and may already have been reported as a barge in that was really the agent. Two render runs claiming the same instant raise `overlappingRender` rather than being averaged into a level that was never played.

## Known limitations

**The tail is modelled as a decaying maximum of the reference envelope, not as an energy convolution.** In a room whose reverberant field is comparable to its direct path, the real return is louder than the prediction and the gate becomes trigger happy. Raise `bargeInMarginDb`, or `reverbTailMs` and `reverbDecayDbPerMs` to match the room.

**A person quieter than the agent's own echo cannot be heard.** This is not a tuning problem, it is what an envelope carries: one number per frame cannot separate two sources that overlap in time. There is a test asserting this failure honestly rather than pretending otherwise. If you need to hear under the agent's voice, you need a sample level acoustic echo canceller, and this module is a reasonable consumer of its residual rather than a replacement for it.

**The delay tolerance costs sensitivity.** Predicting the echo takes the loudest reference frame across the tolerance bracket, because any lag inside it could be the true one. On a strongly modulated reference that over predicts by several dB at some instants. Narrowing `delayToleranceMs` sharpens the gate and makes it more sensitive to a delay that drifts.

**Both streams must be timestamped on one monotonic clock.** Separate render and capture clocks that drift will move the estimated delay, and if they do not share an origin the estimate lands wherever the offset puts it. The search edge check catches the gross version of this and nothing catches slow drift except recalibration.

**The coupling is assumed roughly stationary.** It is re estimated every 250 ms of audio, so a change in volume or a phone moved from a table to an ear is tracked within a second or so, not instantly.

**A held estimate is never discarded.** A later window that happens to be uninformative leaves the previous estimate in place, so that the gate does not drop back to `indeterminate` in the middle of a sentence. `calibration.reason` reports the most recent attempt, which is how you notice the estimate has gone stale.

## Test

```bash
npm install
npm test   # 94 tests: room simulation, delay identifiability, tails, overlaps, refusals
```

The adversarial suite runs every scenario through three implementations: the exact playback window, the padded playback window, and this module. The first two are not straw men and they are asserted to fail, so a change that quietly reduces this module to either of them cannot pass.

## License

MIT
