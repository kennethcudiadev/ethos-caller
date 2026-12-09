import test from "node:test";
import assert from "node:assert/strict";
import { chooseAnswerModel } from "../app/modules/assistant-client.js";

test("answers use the latest fast everyday model, not the most capable one", () => {
  const slug = chooseAnswerModel([
    { slug: "gpt-6.2-astra", description: "Our most capable model for complex coding and professional work." },
    { slug: "gpt-6.2-sol", description: "Fast, go-to model for coding and everyday work." },
    { slug: "gpt-6.1-sol", description: "Previous generation model for coding and everyday work." },
    { slug: "gpt-6-luna", description: "Fast and affordable model for easier tasks." },
  ]);
  assert.equal(slug, "gpt-6.2-sol");
});

test("a plan without the everyday line uses the newest fast model", () => {
  const slug = chooseAnswerModel([
    { slug: "gpt-6.2-astra", description: "Our most capable model." },
    { slug: "gpt-6-luna", description: "Fast and affordable model for easier tasks." },
    { slug: "gpt-5.6-luna", description: "Legacy fast model for simpler tasks." },
  ]);
  assert.equal(slug, "gpt-6-luna");
});

test("an empty catalog selects nothing", () => {
  assert.equal(chooseAnswerModel([]), "");
});
