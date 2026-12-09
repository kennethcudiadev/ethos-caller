import assert from "node:assert/strict";
import test from "node:test";
import { createTurnTracker } from "../app/modules/speech-turns.js";

test("interim hypotheses do not become turns", () => {
  const tracker = createTurnTracker();
  assert.equal(tracker.observe({ type: "hypothesis", text: "can you remind" }).kind, "interim");
  assert.equal(tracker.observe({ type: "hypothesis", text: "can you remind me to buy milk" }).kind, "interim");
  assert.deepEqual(tracker.snapshot(), []);
});

test("a final is delivered once and the next final is a new turn", () => {
  const tracker = createTurnTracker();
  const first = tracker.observe({ type: "recognized", text: "can you remind me to buy milk on the way home", resultId: 1, endpointLatencyMs: 420 });
  const duplicate = tracker.observe({ type: "recognized", text: "can you remind me to buy milk on the way home", resultId: 1, endpointLatencyMs: 420 });
  const second = tracker.observe({ type: "recognized", text: "the Internet dropped again how do I restart the router", resultId: 2, endpointLatencyMs: 510 });
  assert.equal(first.kind, "turn");
  assert.equal(first.turn, 1);
  assert.equal(duplicate.kind, "duplicate");
  assert.equal(second.kind, "turn");
  assert.equal(second.turn, 2);
  assert.deepEqual(tracker.snapshot().map((item) => item.text), [
    "can you remind me to buy milk on the way home",
    "the Internet dropped again how do I restart the router",
  ]);
});

test("silence and empty results do not create a question", () => {
  const tracker = createTurnTracker();
  assert.equal(tracker.observe({ type: "rejected", text: "" }).kind, "ignored");
  assert.equal(tracker.observe({ type: "recognized", text: "   ", resultId: 3 }).kind, "ignored");
  assert.equal(tracker.observe({ type: "speech-detected" }).kind, "ignored");
  assert.equal(tracker.observe({ type: "completed" }).kind, "ignored");
  assert.deepEqual(tracker.snapshot(), []);
});
