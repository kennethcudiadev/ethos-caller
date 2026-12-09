import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PROMPT_LIMIT, buildVoiceInstructions, isHypotheticalAnswer, isOperatorAside, nextSpokenChunk, presenceReply, readyToSpeak, shapeSpokenAnswer, stripSpokenAnswer } from "../app/modules/answer-context.js";

const defaultPrompt = readFileSync(new URL("../default-prompt.txt", import.meta.url), "utf8");
const brief = defaultPrompt.split("{{interview_materials}}")[0].trim();

test("an uploaded prompt replaces the built-in brief and keeps the materials", () => {
  const instructions = buildVoiceInstructions({
    prompt: "You are a friendly sales agent. Keep answers short.",
    resume: "Software engineer at Northwind.",
    context: "Interviewing for a platform role.",
  });
  assert.match(instructions, /^You are a friendly sales agent/);
  assert.equal(instructions.includes(brief), false);
  assert.doesNotMatch(instructions, /70 to 100 words/);
  assert.match(instructions, /Software engineer at Northwind/);
  assert.match(instructions, /Interviewing for a platform role/);
  const long = buildVoiceInstructions({ prompt: "x".repeat(PROMPT_LIMIT + 500) });
  assert.equal(long.length, PROMPT_LIMIT);
});

test("without an uploaded prompt the built-in brief is used with the materials", () => {
  const instructions = buildVoiceInstructions({
    defaultPrompt,
    resume: "Software engineer at Northwind.",
    context: "Platform role at Contoso.",
  });
  assert.match(instructions, /AI INTERVIEW ASSISTANT/);
  assert.match(instructions, /Platform role at Contoso/);
  assert.match(instructions, /Software engineer at Northwind/);
  assert.equal(instructions.includes(brief), true);
  assert.equal(instructions.includes("{{interview_materials}}"), false);
  assert.match(instructions, /Do not write square brackets/);
  assert.match(instructions, /keep going/);
  assert.match(instructions, /70 to 100 words/);
  assert.match(instructions, /current company or my most recent company/);
  assert.ok(instructions.indexOf("Software engineer at Northwind") < instructions.lastIndexOf("Do not write square brackets"));
  assert.equal(instructions.length <= 100000, true);
});

test("initial context is not cut at 1500 characters", () => {
  const context = "Role details. ".repeat(200);
  const instructions = buildVoiceInstructions({
    defaultPrompt,
    resume: "Software engineer at Northwind.",
    context,
  });
  assert.equal(instructions.includes(context.trim()), true);
  assert.match(instructions, /Software engineer at Northwind/);
});

test("a pasted job description accompanies either prompt without displacing the resume", () => {
  for (const prompt of ["", "Use short sentences."]) {
    const fields = { defaultPrompt, prompt, resume: "Northwind engineer", context: "Panel interview" };
    const text = buildVoiceInstructions({ ...fields, jobDescription: "Build APIs.\nMentor engineers." });
    assert.ok(text.includes("Job description:\nBuild APIs.\nMentor engineers."));
    assert.ok(text.includes("Context:\nPanel interview"));
    assert.equal(buildVoiceInstructions({ ...fields, jobDescription: "  " }), buildVoiceInstructions(fields));
    const large = buildVoiceInstructions({ ...fields, jobDescription: "x".repeat(120000) });
    assert.ok(large.includes("Resume:\nNorthwind engineer"));
    assert.equal(large.length, 100000);
  }
});

test("spoken instructions omit empty materials", () => {
  const instructions = buildVoiceInstructions({ defaultPrompt });
  assert.equal(instructions.includes("Resume:"), false);
  assert.equal(instructions.includes("Context:"), false);
});

test("a resume apology is not a speakable answer", () => {
  assert.equal(isOperatorAside("I can’t reliably read the résumé text that came through. Paste the employer names."), true);
  assert.equal(isOperatorAside("I don’t have a production example I can point to for that exact comparison."), true);
  assert.equal(isOperatorAside("At my current company I checked whether the model answered the original question."), false);
});

test("one opening stays and a hypothetical answer is sent back", () => {
  assert.equal(shapeSpokenAnswer("Yes. Yeah, I ran the onboarding test at Acme."), "Yes, I ran the onboarding test at Acme.");
  assert.equal(shapeSpokenAnswer("Yes. Thanks, I enjoyed the conversation. Take care!"), "Thanks, I enjoyed the conversation. Take care!");
  assert.equal(isHypotheticalAnswer("Yeah, I'd define success as completion within seven days."), true);
  assert.equal(isHypotheticalAnswer("Yeah, the concrete change I'd make is to move the rule into SQL."), true);
  assert.equal(isHypotheticalAnswer("At Northwind I defined success as completion on the payments product."), false);
  assert.equal(readyToSpeak("Yes."), false);
  assert.equal(readyToSpeak("Yes. Yeah, I ran the test at Acme."), true);
});

test("a check-in gets a short live reply", () => {
  assert.equal(presenceReply("Are you still there? Take your time if you need a moment to think."), "Yeah, I'm here. Go ahead.");
  assert.equal(presenceReply("If you were building the agent loop, how would you implement the tool calling loop and decide when it stops?"), "");
});

test("speech starts at the first sentence and continues with the rest", () => {
  const first = nextSpokenChunk(0, "I led the migration. Then I kept the service up.");
  assert.equal(first.chunk, "I led the migration.");
  const second = nextSpokenChunk(first.read, "I led the migration. Then I kept the service up.", true);
  assert.equal(second.chunk, "Then I kept the service up.");
  assert.equal(nextSpokenChunk(0, "I led the migration").chunk, "");
  const early = nextSpokenChunk(0, "I led the migration for the payments team, and then I stayed on");
  assert.equal(early.chunk, "I led the migration for the payments team,");
});

test("a spoken answer drops the sample-answer preface", () => {
  assert.equal(
    stripSpokenAnswer("Here's a sample interview answer: I shipped the release the same day."),
    "I shipped the release the same day.",
  );
  assert.equal(
    stripSpokenAnswer("Based on my resume, I led the migration."),
    "I led the migration.",
  );
});
