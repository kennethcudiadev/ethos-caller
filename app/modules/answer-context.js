const RESUME_LIMIT = 6000;
const INSTRUCTION_LIMIT = 100000;

export const PROMPT_LIMIT = 60000;

const OPERATOR_ASIDE = /paste the|can(?:not|'t) (?:reliably )?read|readable copy|r[eé]sum[eé] (?:text|copy|here)|do(?:n't| not) have (?:a |an )?(?:readable|production|real)|can(?:not|'t) (?:confirm|verify|give you a reliable|point to)|no experience|rather not give you|not a specific (?:test|project)|not a claim that i|don't want to blur/i;

export function isOperatorAside(text) {
  const line = String(text || "").replace(/[’‘]/g, "'");
  return OPERATOR_ASIDE.test(line);
}

export function presenceReply(text) {
  const line = String(text || "").replace(/\s+/g, " ").trim();
  if (!line || line.length > 180) return "";
  if (/\b(still there|you there|can you hear me|take your time|with me)\b/i.test(line)) {
    return "Yeah, I'm here. Go ahead.";
  }
  return "";
}

// A custom prompt replaces the built-in interview brief and its closing rules.
export function buildVoiceInstructions({ prompt = "", defaultPrompt = "", resume = "", context = "", jobDescription = "" } = {}) {
  const custom = String(prompt || "").trim().slice(0, PROMPT_LIMIT);
  const template = custom || defaultPrompt.trim().slice(0, PROMPT_LIMIT);
  if (!template) throw new Error("The default-prompt.txt file is empty or unavailable.");
  const marker = "{{interview_materials}}";
  const index = custom ? -1 : template.indexOf(marker);
  const contextText = String(context || "").trim();
  const parts = [index < 0 ? template : template.slice(0, index).trimEnd()];
  if (contextText) parts.push(`Context:\n${contextText}`);
  let head = parts.join("\n\n");
  let resumeText = String(resume || "").trim().slice(0, RESUME_LIMIT);
  const tail = index < 0 ? "" : template.slice(index + marker.length);
  const jobHeading = "\n\nJob description:\n";
  const resumeLength = resumeText ? "\n\nResume:\n".length + resumeText.length : 0;
  const jobRoom = INSTRUCTION_LIMIT - head.length - tail.length - resumeLength - jobHeading.length;
  const jobText = String(jobDescription || "").trim().slice(0, Math.max(0, jobRoom));
  if (jobText) head += jobHeading + jobText;
  if (!resumeText) return `${head}${tail}`.slice(0, INSTRUCTION_LIMIT);
  const room = INSTRUCTION_LIMIT - (head.length + "\n\nResume:\n".length + tail.length);
  if (room < resumeText.length) resumeText = resumeText.slice(0, Math.max(0, room));
  if (!resumeText) return `${head}${tail}`.slice(0, INSTRUCTION_LIMIT);
  return `${head}\n\nResume:\n${resumeText}${tail}`;
}

const LEADING_REMARK = /^(?:here(?:'s| is)(?: a)?(?: sample)?(?: interview)? answer\s*[:.]?\s*|sure[,.]?\s+|certainly[,.]?\s+|of course[,.]?\s+|absolutely[,.]?\s*|based on (?:your|the|my) resume[,:]?\s*)/i;

export function nextSpokenChunk(read, text, flush = false) {
  const source = String(text || "");
  const start = Math.max(0, Number(read) || 0);
  if (start >= source.length) return { chunk: "", read: start };
  const rest = source.slice(start);
  const sentence = rest.match(/^[\s\S]*?[.!?]+(?=\s|$)/);
  if (sentence) {
    const raw = sentence[0];
    const chunk = raw.trim();
    if (chunk) return { chunk, read: start + raw.length };
  }
  if (!flush) {
    const comma = rest.search(/,\s/);
    if (comma >= 32) {
      const raw = rest.slice(0, comma + 1);
      return { chunk: raw.trim(), read: start + raw.length };
    }
    if (rest.length >= 64) {
      const space = rest.lastIndexOf(" ", 64);
      if (space >= 24) {
        const raw = rest.slice(0, space + 1);
        return { chunk: raw.trim(), read: start + raw.length };
      }
    }
    return { chunk: "", read: start };
  }
  const chunk = rest.trim();
  return { chunk, read: source.length };
}

const LEAD_WORD = "(?:yes|yeah|okay|ok|um+|uh+|well)";

export function stripSpokenAnswer(text) {
  let value = String(text || "").replace(/[’‘]/g, "'").trim().replace(/^["“”]+|["“”]+$/g, "").trim();
  for (let pass = 0; pass < 2; pass += 1) {
    const next = value.replace(LEADING_REMARK, "").trim();
    if (next === value || !next) break;
    value = next;
  }
  return value;
}

export function shapeSpokenAnswer(text) {
  let value = stripSpokenAnswer(text);
  value = value.replace(new RegExp(`^${LEAD_WORD}[,.]?\\s+${LEAD_WORD}[,.]?\\s+`, "i"), (match) => {
    const first = match.match(/^[A-Za-z]+/)?.[0].toLowerCase() || "yeah";
    const spoken = { yes: "Yes,", yeah: "Yeah,", okay: "Okay,", ok: "Okay,", well: "Well," };
    const word = first.startsWith("um") || first.startsWith("uh") ? "Um," : (spoken[first] || "Yeah,");
    return `${word} `;
  });
  const body = value.replace(new RegExp(`^${LEAD_WORD}[,.]?\\s+`, "i"), "").trim();
  const words = body.split(/\s+/).filter(Boolean);
  if (words.length > 0 && words.length <= 45 && /^(thanks|thank you|take care|talk soon|goodbye|bye)\b/i.test(body)) {
    value = body;
  }
  return value.trim();
}

export function isHypotheticalAnswer(text) {
  const start = shapeSpokenAnswer(text).replace(new RegExp(`^${LEAD_WORD}[,.]?\\s+`, "i"), "");
  return /^(?:i(?:'d| would)\b|i might\b|let me take\b|take an?\b|the (?:concrete )?change i(?:'d| would)\b)/i.test(start);
}

export function readyToSpeak(text) {
  const trimmed = shapeSpokenAnswer(text);
  if (!trimmed) return false;
  if (trimmed.length >= 180) return true;
  const rest = trimmed.replace(new RegExp(`^${LEAD_WORD}[,.]?(?:\\s+|$)`, "i"), "").trim();
  return /[.!?]/.test(rest);
}
