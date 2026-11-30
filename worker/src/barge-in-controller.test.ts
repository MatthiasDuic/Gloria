import assert from "node:assert/strict";
import test from "node:test";
import { BargeInGate, planBargeIn } from "./barge-in-controller.js";

test("does nothing when Gloria is neither generating nor playing audio", () => {
  assert.deepEqual(planBargeIn({ responseActive: false, playbackPending: false }), {
    interrupted: false,
    clearTelnyxPlayback: false,
    openAiEvents: [],
  });
});

test("cancels text generation and clears ElevenLabs playback", () => {
  assert.deepEqual(planBargeIn({
    responseActive: true,
    playbackPending: true,
  }), {
    interrupted: true,
    clearTelnyxPlayback: true,
    openAiEvents: [{ type: "response.cancel" }],
  });
});

test("clears remaining ElevenLabs playback after generation already finished", () => {
  const plan = planBargeIn({
    responseActive: false,
    playbackPending: true,
  });
  assert.equal(plan.clearTelnyxPlayback, true);
  assert.deepEqual(plan.openAiEvents, []);
});

test("ignores a brief VAD event when its transcript is only noise", async () => {
  let interruptions = 0;
  const gate = new BargeInGate({ confirmAfterMs: 20, onConfirm: () => { interruptions += 1; return true; } });
  gate.start("noise");
  gate.stop("noise");
  assert.equal(gate.isTentative(), true);
  assert.deepEqual(gate.complete("noise", false), { status: "noise", interrupted: false });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(interruptions, 0);
});

test("lets a meaningful short utterance interrupt immediately after transcription", () => {
  let interruptions = 0;
  const gate = new BargeInGate({ confirmAfterMs: 100, onConfirm: () => { interruptions += 1; return true; } });
  gate.start("answer");
  gate.stop("answer");
  assert.deepEqual(gate.complete("answer", true), { status: "speech", interrupted: true });
  assert.equal(interruptions, 1);
});

test("confirms a sustained interruption after the short noise grace period", async () => {
  let interruptions = 0;
  const gate = new BargeInGate({ confirmAfterMs: 10, onConfirm: () => { interruptions += 1; return true; } });
  gate.start("speech");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(interruptions, 1);
  assert.equal(gate.isTentative(), false);
  gate.stop("speech");
  assert.deepEqual(gate.complete("speech", true), { status: "speech", interrupted: true });
  assert.equal(interruptions, 1);
});