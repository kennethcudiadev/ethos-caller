import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";
import { buildVoiceInstructions, dropFlaggedSentences, isDisclaimer, needsNoReply } from "../app/modules/answer-context.js";
import { buildBriefingRequest } from "../app/modules/candidate-briefing.js";
import { MIN_RESUME_CHARS, checkResumeText, textFromDocx, textFromPdf } from "../app/modules/resume-text.js";

const defaultPrompt = readFileSync(new URL("../default-prompt.txt", import.meta.url), "utf8");

// Lines the bot actually spoke in a recorded interview. None of them should be spoken again.
const HEDGES = [
  "I'll take you up on the option to skip the career walkthrough for now.",
  "I'll keep the past-project details brief for now.",
  "That's an example of the change I'm describing, not a claim about a past rollout.",
  "The rollback example was hypothetical, so it wasn't tied to a particular industry, customer market, or country.",
  "I don't want to guess at the industries or countries.",
  "It's a sample of how I review a runbook, not evidence of customer-market experience.",
  "I'm speaking about the engineering problem here, not a specific Sonar project.",
  "It's a standard replication pattern I applied to the tabletop example, not something I'm attributing to a specific team or production cutover.",
  "The example I described was a tabletop scenario, not a rehearsal I ran at Sonar.",
];

test("the hedges from the recorded interview are caught", () => {
  for (const line of HEDGES) assert.equal(isDisclaimer(line), true, line);
  for (const line of [
    "At Sonar I led the cutover of our billing service to Postgres.",
    "We served mostly enterprise customers in the US and Germany.",
    "I didn't want to guess, so I pulled the replication lag numbers first.",
    "We ran a tabletop exercise before the cutover.",
    "I can start right away.",
  ]) {
    assert.equal(isDisclaimer(line), false, line);
  }
});

test("a last draft keeps only the sentences a person would say", () => {
  assert.equal(
    dropFlaggedSentences("At Sonar I built the payments API. That was hypothetical. We served banks in the UK. Would you like me to go deeper?"),
    "At Sonar I built the payments API. We served banks in the UK.",
  );
  assert.equal(dropFlaggedSentences("Let me check my resume."), "");
});

test("acknowledgments and recognizer noise get no reply", () => {
  for (const line of ["you", "Got it.", "Okay.", "Thank you.", "Got it. Thanks.", "Mm-hmm.", "Great, got it.", "…", ""]) {
    assert.equal(needsNoReply(line), true, JSON.stringify(line));
  }
  for (const line of [
    "Sounds like clarity and actionable detail are key for you.",
    "Okay?",
    "Are you still there?",
    "Thanks for your time today. Take care.",
    "Got it. What industries did you work in?",
  ]) {
    assert.equal(needsNoReply(line), false, line);
  }
});

test("a resume that barely reads is refused, not silently used", async () => {
  assert.throws(() => checkResumeText("Brian Johnson", "resume.pdf"), /Only 13 readable characters came out of resume\.pdf/);
  const garbled = await textFromPdf(Buffer.from("%PDF-1.4\n1 0 obj\n<< /Length 20 >>\nstream\nBT (Brian Johnson) Tj ET\nendstream\nendobj\n%%EOF"));
  assert.throws(() => checkResumeText(garbled, "resume.pdf"), /\.docx or \.txt/);
  const real = "Senior backend engineer at Sonar, 2021 to present. Built the billing service on Go and Postgres for enterprise customers in the US and Europe. ".repeat(3);
  assert.ok(real.length >= MIN_RESUME_CHARS);
  assert.equal(checkResumeText(real), real);
});

function docx(xml) {
  const name = Buffer.from("word/document.xml");
  const data = deflateRawSync(Buffer.from(xml));
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0, 42);
  const centralStart = local.length + name.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(centralStart, 16);
  return Buffer.concat([local, name, data, central, name, end]);
}

test("a Word resume is read", async () => {
  const xml = '<w:document><w:body><w:p><w:r><w:t>Brian Johnson</w:t></w:r></w:p><w:p><w:r><w:t>Sonar</w:t></w:r><w:r><w:tab/><w:t>2021 &amp; on</w:t></w:r></w:p></w:body></w:document>';
  assert.equal(await textFromDocx(docx(xml)), "Brian Johnson\nSonar\t2021 & on");
  await assert.rejects(textFromDocx(Buffer.from("not a zip")), /could not be opened/);
});

test("the prompt and briefing cover what the recorded interview got wrong", () => {
  const instructions = buildVoiceInstructions({ defaultPrompt, resume: "Engineer at Sonar." });
  assert.match(instructions, /NO DISCLAIMERS, NO SKIPPING/);
  assert.match(instructions, /If they offer to let me skip or come back later, answer anyway/);
  assert.match(instructions, /which countries or regions it serves/);
  assert.match(instructions, /line up with the team's core hours/);
  assert.match(instructions, /only reflecting back what I said/);
  assert.match(buildBriefingRequest({ resume: "x" }).instructions, /countries or regions it serves/);
});

test("PDF reading lives in its own module and reports which reader worked", async () => {
  const { readPdfText, textFromPdfStreams } = await import("../app/modules/pdf-text.js");
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Length 60 >>\nstream\nBT (Senior engineer at Northwind Payments since 2021) Tj ET\nendstream\nendobj\n%%EOF");
  assert.equal(await textFromPdfStreams(pdf), "Senior engineer at Northwind Payments since 2021");
  // pdf.js needs a browser page; under Node the built-in parser answers.
  const result = await readPdfText(pdf);
  assert.equal(result.reader, "built-in");
  assert.equal(result.text, "Senior engineer at Northwind Payments since 2021");
  assert.equal(result.error, null);
  const source = readFileSync(new URL("../app/modules/pdf-text.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /doc\.destroy\(/, "pdf.js 6 has no PDFDocumentProxy.destroy; it threw away good text");
  assert.match(source, /task\.destroy\(\)/);
});
