import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { textFromPdf } from "../app/modules/resume-text.js";

test("resume text comes out of a literal PDF string", async () => {
  const pdf = "%PDF-1.1\n1 0 obj\n<< /Length 44 >>\nstream\nBT (Software engineer) Tj ET\nendstream\nendobj\n%%EOF";
  assert.equal(await textFromPdf(Buffer.from(pdf)), "Software engineer");
});

test("resume text comes out of a compressed PDF stream", async () => {
  const body = deflateSync(Buffer.from("BT (Deadline project) Tj ET"));
  const header = Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode /Length ${body.length} >>\nstream\n`);
  const footer = Buffer.from("\nendstream\nendobj\n%%EOF");
  const text = await textFromPdf(Buffer.concat([header, body, footer]));
  assert.equal(text, "Deadline project");
});

test("resume text keeps words split across a PDF text array", async () => {
  const pdf = "%PDF-1.4\n1 0 obj\n<< /Length 48 >>\nstream\n[(Data) -220 (scientist) -220 (Acme)] TJ\nendstream\nendobj\n%%EOF";
  assert.equal(await textFromPdf(Buffer.from(pdf)), "Data scientist Acme");
});

test("resume text reads a hex PDF string", async () => {
  const pdf = "%PDF-1.4\n1 0 obj\n<< /Length 24 >>\nstream\n<536F667477617265> Tj\nendstream\nendobj\n%%EOF";
  assert.equal(await textFromPdf(Buffer.from(pdf)), "Software");
});
