function cleanResume(text) {
  return String(text || "")
    .replace(/\u0000/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, 20000);
}

// PDFs with embedded (CID) fonts often come out as symbol soup. Feeding that to the answer model
// leaves it with nothing to answer from, so such a file is refused with a clear way forward.
export function looksReadable(text) {
  const tokens = String(text || "").split(/\s+/).filter(Boolean);
  if (tokens.length < 30) return tokens.some((token) => /[A-Za-z]{2,}/.test(token));
  const words = tokens.filter((token) => /^[^A-Za-z]{0,3}[A-Za-z][A-Za-z'’.\-/&+#]*[^A-Za-z]{0,3}$/.test(token) && /[A-Za-z]{2,}/.test(token));
  return words.length / tokens.length >= 0.4;
}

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

export async function textFromPdf(bytes) {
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
  return cleanResume(pieces.join(" "));
}

// A real resume has a few hundred characters at the very least. Less than that means the reader
// failed (often a PDF with embedded fonts) and the answer model would know nothing about my work.
export const MIN_RESUME_CHARS = 300;

async function inflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// A .docx file is a zip archive; the text lives in word/document.xml.
export async function textFromDocx(bytes) {
  const source = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
  let end = -1;
  for (let index = source.length - 22; index >= Math.max(0, source.length - 66000); index -= 1) {
    if (view.getUint32(index, true) === 0x06054b50) { end = index; break; }
  }
  if (end < 0) throw new Error("That Word file could not be opened. Save it again as .docx or upload a .txt copy.");
  const count = view.getUint16(end + 10, true);
  let entry = view.getUint32(end + 16, true);
  for (let item = 0; item < count && entry + 46 <= source.length; item += 1) {
    if (view.getUint32(entry, true) !== 0x02014b50) break;
    const method = view.getUint16(entry + 10, true);
    const compressed = view.getUint32(entry + 20, true);
    const nameLength = view.getUint16(entry + 28, true);
    const extraLength = view.getUint16(entry + 30, true);
    const commentLength = view.getUint16(entry + 32, true);
    const local = view.getUint32(entry + 42, true);
    const name = new TextDecoder().decode(source.subarray(entry + 46, entry + 46 + nameLength));
    entry += 46 + nameLength + extraLength + commentLength;
    if (name !== "word/document.xml") continue;
    const dataStart = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const raw = source.subarray(dataStart, dataStart + compressed);
    const xml = new TextDecoder().decode(method === 8 ? await inflateRaw(raw) : raw);
    const text = xml
      .replace(/<w:tab\/>/g, "\t")
      .replace(/<w:br\/>|<\/w:p>/g, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&amp;/g, "&");
    return cleanResume(text);
  }
  throw new Error("That Word file had no document text. Upload a .txt copy.");
}

// pdf.js (Mozilla's PDF engine) reads the embedded-font PDFs that Word, Google Docs and resume
// builders produce. It is used when app/vendor/pdfjs is present; otherwise the small parser runs.
async function textFromPdfjs(bytes) {
  if (typeof document === "undefined") return "";
  let lib;
  try {
    lib = await import("../vendor/pdfjs/pdf.min.js");
  } catch {
    return "";
  }
  lib.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdfjs/pdf.worker.min.js", import.meta.url).href;
  const doc = await lib.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise;
  const pages = [];
  for (let number = 1; number <= doc.numPages; number += 1) {
    const content = await (await doc.getPage(number)).getTextContent();
    pages.push(content.items.map((item) => `${item.str || ""}${item.hasEOL ? "\n" : " "}`).join(""));
  }
  await doc.destroy();
  return cleanResume(pages.join("\n\n").replace(/[ \t]+/g, " "));
}

export function checkResumeText(text, name = "that file") {
  const value = String(text || "");
  if (!value.trim()) throw new Error(`No text could be read from ${name}. Upload the resume as a .docx or .txt file.`);
  if (value.length < MIN_RESUME_CHARS || !looksReadable(value)) {
    throw new Error(`Only ${value.length} readable characters came out of ${name}, so the answers would know nothing about your work. Upload the resume as a .docx or .txt file instead.`);
  }
  return value;
}

export async function textFromResumeFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const name = String(file.name || "");
  let text;
  if (/\.pdf$/i.test(name) || file.type === "application/pdf") {
    text = await textFromPdfjs(bytes).catch(() => "");
    if (text.length < MIN_RESUME_CHARS || !looksReadable(text)) text = await textFromPdf(bytes);
  } else if (/\.docx$/i.test(name) || /officedocument\.wordprocessingml/.test(file.type || "")) {
    text = await textFromDocx(bytes);
  } else {
    text = cleanResume(new TextDecoder("utf-8", { fatal: false }).decode(bytes));
  }
  return checkResumeText(text, name || "that file");
}
