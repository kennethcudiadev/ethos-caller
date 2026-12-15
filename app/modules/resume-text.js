import { readPdfText, textFromPdfStreams } from "./pdf-text.js";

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


// Kept for callers that want the built-in parser's cleaned output.
export async function textFromPdf(bytes) {
  return cleanResume(await textFromPdfStreams(bytes));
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
    const result = await readPdfText(bytes);
    if (result.error) console.warn("pdf.js could not read the resume:", result.error);
    text = cleanResume(result.text);
  } else if (/\.docx$/i.test(name) || /officedocument\.wordprocessingml/.test(file.type || "")) {
    text = await textFromDocx(bytes);
  } else {
    text = cleanResume(new TextDecoder("utf-8", { fatal: false }).decode(bytes));
  }
  return checkResumeText(text, name || "that file");
}
