// Everything about getting text out of a PDF lives here.

function literalStrings(text) {
  const found = [];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== "(") continue;
    let value = "";
    let escaped = false;
    for (index += 1; index < text.length; index += 1) {
      const character = text[index];
      if (escaped) {
        const mapped = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "(": "(", ")": ")", "\\": "\\" };
        value += mapped[character] || character;
        escaped = false;
        continue;
      }
      if (character === "\\") {
        escaped = true;
        continue;
      }
      if (character === ")") break;
      value += character;
    }
    if (/[A-Za-z]{2}/.test(value)) found.push(value);
  }
  return found;
}

function findBytes(haystack, needle, from = 0) {
  for (let index = from; index <= haystack.length - needle.length; index += 1) {
    let matched = true;
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[index + offset] !== needle[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) return index;
  }
  return -1;
}

const STREAM = [115, 116, 114, 101, 97, 109];
const ENDSTREAM = [101, 110, 100, 115, 116, 114, 101, 97, 109];

function decodePdfHex(hex) {
  const clean = String(hex || "").replace(/[^0-9A-Fa-f]/g, "");
  if (clean.length < 2) return "";
  const bytes = new Uint8Array(Math.floor(clean.length / 2));
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = parseInt(clean.slice(index * 2, index * 2 + 2), 16);
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  let zeros = 0;
  for (let index = 0; index < bytes.length; index += 2) if (bytes[index] === 0) zeros += 1;
  if (bytes.length >= 4 && zeros >= bytes.length / 4) return new TextDecoder("utf-16be").decode(bytes);
  return new TextDecoder("latin1").decode(bytes);
}

function readLiteral(text, index) {
  let value = "";
  let escaped = false;
  for (let cursor = index + 1; cursor < text.length; cursor += 1) {
    const character = text[cursor];
    if (escaped) {
      const mapped = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "(": "(", ")": ")", "\\": "\\" };
      value += mapped[character] || character;
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (character === ")") return { value, next: cursor + 1 };
    value += character;
  }
  return null;
}

function readHex(text, index) {
  const end = text.indexOf(">", index + 1);
  if (end < 0) return null;
  return { value: decodePdfHex(text.slice(index + 1, end)), next: end + 1 };
}

function parseTjArray(text, start) {
  let cursor = start + 1;
  let value = "";
  while (cursor < text.length) {
    const character = text[cursor];
    if (character === " " || character === "\n" || character === "\r" || character === "\t") {
      cursor += 1;
      continue;
    }
    if (character === "]") {
      const rest = text.slice(cursor + 1).match(/^\s*TJ\b/);
      if (!rest) return null;
      return { text: value, next: cursor + 1 + rest[0].length };
    }
    if (character === "(") {
      const literal = readLiteral(text, cursor);
      if (!literal) return null;
      value += literal.value;
      cursor = literal.next;
      continue;
    }
    if (character === "<" && text[cursor + 1] !== "<") {
      const hex = readHex(text, cursor);
      if (!hex) return null;
      value += hex.value;
      cursor = hex.next;
      continue;
    }
    const number = text.slice(cursor).match(/^[+-]?(?:\d+\.\d+|\d+|\.\d+)/);
    if (!number) return null;
    if (Number(number[0]) <= -180) value += " ";
    cursor += number[0].length;
  }
  return null;
}

function collapseSpacedLetters(text) {
  return text.replace(/(^|\s)((?:[A-Za-z]\s+){2,}[A-Za-z])(?=\s|$)/g, (_, space, word) => space + word.replace(/\s+/g, ""));
}

function streamText(text) {
  const parts = [];
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === "[") {
      const array = parseTjArray(text, index);
      if (array) {
        if (array.text.trim()) parts.push(array.text.trim());
        index = array.next - 1;
        continue;
      }
    }
    if (character === "(") {
      const literal = readLiteral(text, index);
      if (literal && literal.value.trim()) {
        parts.push(literal.value.trim());
        index = literal.next - 1;
        continue;
      }
    }
    if (character === "<" && text[index + 1] !== "<") {
      const hex = readHex(text, index);
      if (hex && /[A-Za-z]/.test(hex.value)) {
        const marker = text.slice(hex.next).match(/^\s*Tj\b/);
        if (marker) {
          parts.push(hex.value.trim());
          index = hex.next + marker[0].length - 1;
        }
      }
    }
  }
  return collapseSpacedLetters(parts.join(" ").replace(/[ \t]{2,}/g, " ").trim());
}

function letterCount(text) {
  return (String(text || "").match(/[A-Za-z]/g) || []).length;
}

async function inflatePdf(bytes) {
  if (typeof DecompressionStream !== "function") return null;
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

// The small built-in parser: plain PDF text operators only. It cannot decode embedded (Type0/CID)
// fonts, which is what most resume PDFs use, so it is only the backup when pdf.js is unavailable.
export async function textFromPdfStreams(bytes) {
  const source = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const pieces = [];
  let cursor = 0;
  while (cursor < source.length) {
    const marker = findBytes(source, STREAM, cursor);
    if (marker < 0) break;
    let dataStart = marker + STREAM.length;
    if (source[dataStart] === 13 && source[dataStart + 1] === 10) dataStart += 2;
    else if (source[dataStart] === 10 || source[dataStart] === 13) dataStart += 1;
    else {
      cursor = marker + STREAM.length;
      continue;
    }
    const dict = new TextDecoder("latin1").decode(source.subarray(Math.max(0, marker - 240), marker));
    const length = Number((dict.match(/\/Length\s+(\d+)/) || [])[1]);
    const end = findBytes(source, ENDSTREAM, dataStart);
    const dataEnd = Number.isFinite(length) && length > 0 ? dataStart + length : Math.max(dataStart, end);
    const raw = source.subarray(dataStart, Math.min(source.length, dataEnd));
    const inflated = /FlateDecode/.test(dict) ? await inflatePdf(raw) : raw;
    const decoded = new TextDecoder("latin1").decode(inflated || raw);
    const operated = streamText(decoded);
    if (letterCount(operated) >= 8) pieces.push(operated);
    else pieces.push(...literalStrings(decoded));
    cursor = end > dataStart ? end + ENDSTREAM.length : dataEnd;
  }
  if (!pieces.length) pieces.push(...literalStrings(new TextDecoder("latin1").decode(source)));
  return pieces.join(" ");
}

// pdf.js (Mozilla's PDF engine, app/vendor/pdfjs) reads the embedded-font PDFs that Word, Google Docs
// and resume builders produce. It needs a browser page for its worker, so it is skipped elsewhere.
export async function textFromPdfjs(bytes) {
  if (typeof document === "undefined" || typeof Worker === "undefined") return "";
  const lib = await import("../vendor/pdfjs/pdf.min.js");
  lib.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdfjs/pdf.worker.min.js", import.meta.url).href;
  // pdf.js moves the buffer it is given into its worker, so it gets a copy.
  const task = lib.getDocument({ data: bytes.slice(), isEvalSupported: false });
  try {
    const doc = await task.promise;
    const pages = [];
    for (let number = 1; number <= doc.numPages; number += 1) {
      const content = await (await doc.getPage(number)).getTextContent();
      pages.push(content.items.map((item) => `${item.str || ""}${item.hasEOL ? "\n" : " "}`).join(""));
    }
    return pages.join("\n\n").replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").trim();
  } finally {
    // pdf.js 6 tears a document down through its loading task. A failed teardown must not discard text.
    await task.destroy().catch(() => {});
  }
}

function letterShare(text) {
  const value = String(text || "");
  return value ? (value.match(/[A-Za-z]/g) || []).length / value.length : 0;
}

// Reads the text out of a PDF: pdf.js first, the built-in parser as backup. Returns the better result
// and which reader produced it; errors from pdf.js are reported, not swallowed.
export async function readPdfText(bytes) {
  const source = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let pdfjsError = null;
  let text = "";
  try {
    text = await textFromPdfjs(source);
  } catch (error) {
    pdfjsError = error;
  }
  if (text && text.length >= 200 && letterShare(text) > 0.4) return { text, reader: "pdf.js", error: null };
  const backup = await textFromPdfStreams(source);
  const best = letterShare(backup) > letterShare(text) ? backup : (text || backup);
  return { text: best, reader: best === text && text ? "pdf.js" : "built-in", error: pdfjsError };
}
