import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { test } from "node:test";

const files = [
  "app/scripts/offscreen.js",
  "app/background.js",
  "helper/public/connect.js",
];

test("browser surfaces do not call OpenAI directly", async () => {
  for (const file of files) {
    const source = await fs.readFile(file, "utf8");
    assert.equal(source.includes("api.openai.com"), false, file);
    assert.equal(source.includes("auth.openai.com"), false, file);
    assert.equal(source.includes("innerHTML"), false, file);
  }
});
