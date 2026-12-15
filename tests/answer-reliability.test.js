import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { RESUME_LIMIT, buildVoiceInstructions, invitesQuestions, isAssistantSpeak, isDeferral, isHypotheticalAnswer, isTransientFailure, opensWithNo, todayLabel } from "../app/modules/answer-context.js";
import { briefingKey, buildBriefingRequest, cleanBriefing, hasBriefingMaterials } from "../app/modules/candidate-briefing.js";
import { createAssistantClient } from "../app/modules/assistant-client.js";
import { chatNeedsConnect } from "../app/modules/voice-session.js";
import { looksReadable } from "../app/modules/resume-text.js";
import { normalizeInput } from "../helper/lib/responses.js";

const defaultPrompt = readFileSync(new URL("../default-prompt.txt", import.meta.url), "utf8");

test("a stalling draft is caught before it is spoken", () => {
  for (const line of [
    "I will answer after checking my resume.",
    "Yeah, let me check my resume real quick.",
    "Let me check and get back to you.",
    "Let me check.",
    "Give me a second to look at my notes.",
    "I'll answer that once I review my CV.",
    "Based on the resume, I have about eight years.",
    "I don't have that information in front of me.",
    "As an AI, I don't have personal experience.",
    "I need to verify that first.",
    "Sure, I can tell you after I go through my resume.",
  ]) {
    assert.equal(isDeferral(line), true, line);
  }
});

test("ordinary past-tense stories are not mistaken for stalling", () => {
  for (const line of [
    "I have about eight years of professional experience, mostly in backend work.",
    "At Stripe I checked the logs and found the retry loop.",
    "After checking the query plan, I added an index on the orders table.",
    "Let me walk you through how I built it.",
    "I verified the fix in staging before rollout.",
    "Once I joined Acme, I took over the billing service.",
    "I reviewed the pull request and caught a race condition.",
    "I check the error budget every week.",
  ]) {
    assert.equal(isDeferral(line), false, line);
  }
});

test("only sign-in and plan problems are treated as permanent failures", () => {
  assert.equal(isTransientFailure("ChatGPT request failed."), true);
  assert.equal(isTransientFailure("ChatGPT could not check plan usage. Try again later."), true);
  assert.equal(isTransientFailure("The response stream ended before completion."), true);
  assert.equal(isTransientFailure("ChatGPT took too long to start the answer."), true);
  assert.equal(isTransientFailure("The ChatGPT session is no longer valid. Sign in again."), false);
  assert.equal(isTransientFailure("ChatGPT plan usage is not available for this account. Generation stays off."), false);
  assert.equal(isTransientFailure("The ChatGPT plan usage limit was reached. Review usage in ChatGPT settings."), false);
});

test("a transient failure does not mark ChatGPT as disconnected", () => {
  assert.equal(chatNeedsConnect("ChatGPT request failed."), false);
  assert.equal(chatNeedsConnect("ChatGPT could not check plan usage. Try again later."), false);
  assert.equal(chatNeedsConnect("ChatGPT did not finish the answer."), false);
  assert.equal(chatNeedsConnect("ChatGPT plan usage is not available for this account. Generation stays off."), true);
});

test("the whole resume, the briefing and today's date reach the answer model", () => {
  const resume = `${"Senior engineer at Northwind, 2020 to present. ".repeat(200)}First job: Contoso, June 2012.`;
  assert.ok(resume.length > 6000 && resume.length < RESUME_LIMIT);
  const instructions = buildVoiceInstructions({
    defaultPrompt,
    resume,
    briefing: "QUICK FACTS\nTotal years of professional experience: about 14 years.",
    today: "December 15, 2026",
  });
  assert.ok(instructions.includes("First job: Contoso, June 2012."));
  assert.ok(instructions.includes("about 14 years"));
  assert.ok(instructions.includes("Today's date is December 15, 2026."));
  assert.ok(instructions.indexOf("about 14 years") < instructions.indexOf("Resume:\n"));
  assert.match(instructions, /Never say you need to check/);
  assert.doesNotMatch(instructions, /If internet research is available/);
  assert.match(todayLabel(new Date(2026, 11, 15)), /December 15, 2026/);
});

test("the briefing is keyed to the materials and the month", () => {
  const base = { resume: "Engineer at Acme since 2018.", jobDescription: "Build APIs.", now: new Date(2026, 11, 15) };
  assert.equal(briefingKey(base), briefingKey({ ...base, now: new Date(2026, 11, 28) }));
  assert.notEqual(briefingKey(base), briefingKey({ ...base, now: new Date(2027, 0, 2) }));
  assert.notEqual(briefingKey(base), briefingKey({ ...base, resume: "Engineer at Acme since 2017." }));
  assert.equal(hasBriefingMaterials({}), false);
  assert.equal(hasBriefingMaterials({ resume: " x " }), true);
});

test("a long resume is split across messages the helper accepts", () => {
  const resume = "~".repeat(19000);
  const jobDescription = "^".repeat(17000);
  const request = buildBriefingRequest({ resume, jobDescription, context: "Panel interview", today: "December 15, 2026" });
  const messages = normalizeInput(request.messages);
  const joined = messages.map((message) => message.content).join("");
  assert.equal(joined.split("~").length - 1, 19000);
  assert.equal(joined.split("^").length - 1, 17000);
  assert.match(messages.at(-1).content, /December 15, 2026/);
  assert.match(request.instructions, /Total years of professional experience/);
  assert.equal(cleanBriefing("## QUICK FACTS\n**Title:** Engineer [unknown]\n\n\n\nDone"), "QUICK FACTS\nTitle: Engineer \n\nDone");
});

test("garbled PDF text is refused", () => {
  assert.equal(looksReadable("Jane Doe, Senior Software Engineer at Acme Corp since 2019. Built Node.js APIs on AWS. ".repeat(3)), true);
  assert.equal(looksReadable(Array.from({ length: 120 }, (_, index) => `#${index % 9}$%&`).join(" ")), false);
});

function sseResponse(chunks, { hang = false } = {}) {
  const encoder = new TextEncoder();
  return (signal) => new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      signal?.addEventListener("abort", () => controller.error(new DOMException("Aborted", "AbortError")));
      if (!hang) controller.close();
    },
  }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function fakeHelper(stream) {
  return async (url, options = {}) => {
    if (url.endsWith("/api/models")) {
      return new Response(JSON.stringify({ models: [{ slug: "gpt-6.2-sol" }] }), { status: 200 });
    }
    return stream(options.signal);
  };
}

test("a stream that goes quiet is stopped quickly and keeps what arrived", async () => {
  const client = createAssistantClient({
    token: "t",
    fetchImpl: fakeHelper(sseResponse(['event: delta\ndata: {"type":"delta","text":"I have about eight years."}\n\n'], { hang: true })),
  });
  const started = Date.now();
  await assert.rejects(
    client.streamAnswer({ messages: [{ role: "user", content: "Years?" }], instructions: "x", firstTokenMs: 2000, idleMs: 150 }),
    (error) => /stopped in the middle/.test(error.message) && error.partial === "I have about eight years.",
  );
  assert.ok(Date.now() - started < 1500);
});

test("a stream that never starts times out instead of hanging the call", async () => {
  const client = createAssistantClient({ token: "t", fetchImpl: fakeHelper(sseResponse([], { hang: true })) });
  await assert.rejects(
    client.streamAnswer({ messages: [{ role: "user", content: "Hi" }], instructions: "x", firstTokenMs: 150, idleMs: 150 }),
    (error) => /took too long/.test(error.message) && isTransientFailure(error.message),
  );
});

test("an answer that opens with a no about experience is sent back", () => {
  for (const line of [
    "No, I haven't worked with Salesforce.",
    "Honestly, no. I don't have experience in healthcare billing.",
    "Yeah, I haven't had the chance to use SAP.",
    "Not directly, but at Acme I ran vendor contracts.",
    "I don't have hands-on experience with Epic.",
  ]) {
    assert.equal(opensWithNo(line), true, line);
  }
  for (const line of [
    "No, I don't need visa sponsorship.",
    "No, that works fine for me.",
    "Not yet. I'm open to relocating for the right team.",
    "Not really, I'm flexible on the start date.",
    "Yeah, at Acme I ran our vendor onboarding for two years.",
    "Yeah, at Acme I ran Oracle ERP close for two years, and I haven't used SAP itself, but the switch was quick.",
    "I never missed a quarterly close in four years at Acme.",
  ]) {
    assert.equal(opensWithNo(line), false, line);
  }
});

test("assistant habits are not spoken, and an invitation to ask questions is answered with questions", () => {
  assert.equal(isAssistantSpeak("Would you like me to go deeper on that?"), true);
  assert.equal(isAssistantSpeak("I hope that helps."), true);
  assert.equal(isAssistantSpeak("I was happy to see churn drop by half."), false);
  assert.equal(invitesQuestions("Do you have any questions for us?"), true);
  assert.equal(invitesQuestions("What questions do you have?"), true);
  assert.equal(invitesQuestions("How many years of experience do you have?"), false);
  // The candidate's own questions often start with "I'd love to know", which the past-tense filter would reject.
  assert.equal(isHypotheticalAnswer("I'd love to know what success looks like in the first ninety days."), true);
});

test("the built-in prompt and briefing follow the job description's industry", async () => {
  const { buildBriefingRequest: request } = await import("../app/modules/candidate-briefing.js");
  const instructions = buildVoiceInstructions({ defaultPrompt, resume: "Operations manager at Acme Logistics.", jobDescription: "Hospital supply chain manager." });
  assert.match(instructions, /THE JOB DESCRIPTION SETS THE FIELD/);
  assert.match(instructions, /Do not default to software or IT/);
  assert.match(instructions, /NEVER A FLAT NO/);
  assert.match(instructions, /framed for the role and industry in the job description/);
  assert.doesNotMatch(instructions, /software engineer having a conversation/);
  assert.doesNotMatch(instructions, /experienced engineer who understands the business/);
  const briefing = request({ resume: "x", jobDescription: "y" });
  assert.match(briefing.instructions, /TARGET ROLE/);
  assert.match(briefing.instructions, /Do not assume the job is in software/);
  assert.match(briefing.instructions, /Never write "no experience"/);
});

test("weekly hours and start date have fixed answers", () => {
  const instructions = buildVoiceInstructions({ defaultPrompt, resume: "Analyst at Acme." });
  assert.match(instructions, /30 to 40 hours a week/);
  assert.match(instructions, /I can start right away/);
  assert.match(buildBriefingRequest({ resume: "x" }).instructions, /weekly hours or start date: those answers are fixed/);
  assert.equal(opensWithNo("I can start right away."), false);
  assert.equal(isHypotheticalAnswer("I can put in 30 to 40 hours a week."), false);
  assert.equal(isDeferral("I can start right away."), false);
});
