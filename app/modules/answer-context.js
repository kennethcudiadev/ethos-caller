// The whole extracted resume reaches the model: older roles at the bottom decide answers like
// "how many years of experience do you have", so cutting the resume in half loses them.
export const RESUME_LIMIT = 20000;
const BRIEFING_LIMIT = 12000;
const INSTRUCTION_LIMIT = 100000;

export const PROMPT_LIMIT = 60000;

const OPERATOR_ASIDE = /paste the|can(?:not|'t) (?:reliably )?read|readable copy|r[eé]sum[eé] (?:text|copy|here)|do(?:n't| not) have (?:a |an )?(?:readable|production|real)|can(?:not|'t) (?:confirm|verify|give you a reliable|point to)|no experience|rather not give you|not a specific (?:test|project)|not a claim that i|don't want to blur/i;

export function isOperatorAside(text) {
  const line = String(text || "").replace(/[’‘]/g, "'");
  return OPERATOR_ASIDE.test(line);
}

const DOCUMENT = "(?:r[eé]sum[eé]s?|cv|notes|documents?|records|files|materials|linkedin(?: profile)?|profile|background (?:document|info(?:rmation)?))";
const DEFERRAL = [
  // "I will answer after checking my resume", "let me look at my notes", "based on the resume"
  new RegExp(`\\b(?:check|checking|checked|review|reviewing|look(?:ing)? (?:at|over|through|into)|go(?:ing)? (?:through|over)|refer(?:ring)? (?:to|back to)|consult(?:ing)?|pull(?:ing)? up|open(?:ing)? up|scan(?:ning)?|read(?:ing)? (?:through|over)?)\\s+(?:my|the|your)\\s+${DOCUMENT}\\b`, "i"),
  /\b(?:the|your|this) r[eé]sum[eé]\b/i,
  /\bget back to you\b/i,
  /\b(?:let me|i(?:'ll| will| need to| have to| would need to|'d need to|'d have to)|allow me to|give me a (?:sec(?:ond)?|moment|minute)(?: to)?)\s+(?:quickly\s+|just\s+|first\s+|go\s+)?(?:check|double[- ]check|look (?:that|this|it) up|look into (?:that|this|it)|confirm|verify|think about (?:that|this|it) and)(?:\s+(?:that|this|it|on that|real quick|first|quickly)){0,2}\s*(?:[.!,;]|and\b|before\b|then\b|$)/i,
  /\b(?:answer|respond|tell you|get to (?:that|this)|share (?:that|this|the details))\b[^.!?]{0,40}\b(?:after|once|when) i\b(?! (?:was|joined|worked|started|led|built|moved))/i,
  /\bas an ai\b|\blanguage model\b|\bi (?:don't|do not|can't|cannot) (?:have )?access\b/i,
  /\bi (?:don't|do not) have (?:that|the|this|those|your|my|enough) (?:info(?:rmation)?|details?|data|numbers?|specifics|exact (?:number|figure|dates?))\b/i,
];

// A live interview never waits for the candidate to "check the resume". Such a draft is sent back.
export function isDeferral(text) {
  const line = String(text || "").replace(/[’‘]/g, "'");
  return DEFERRAL.some((pattern) => pattern.test(line));
}

// Hedges that make a candidate sound like an AI keeping its claims safe: "that was hypothetical",
// "not a claim about a past rollout", "I don't want to guess at the industries", "I'll skip that".
const DISCLAIMER = [
  /\b(?:was|is|it's|that's|this is|just) (?:a |an )?(?:purely )?hypothetical\b|\bhypothetical (?:example|scenario|case)\b/i,
  /\bnot a claim\b|\bnot (?:evidence|proof) of\b|\bnot (?:something )?(?:i'm |i am )?(?:attributing|claiming)\b|\bnot (?:attributing|tying) (?:it|that|this)\b/i,
  /\b(?:don't|do not|won't|would rather not) (?:want to )?(?:guess|speculate|overstate|claim|make up)\b/i,
  /\bnot (?:a |any )?(?:specific|particular|real) [a-z ]{0,30}(?:project|rollout|team|customer|client|company|product|market)\b/i,
  /\bcan(?:not|'t) (?:tie|attribute|name|point to|speak to (?:a|the|which|specific))\b/i,
  /\b(?:a sample|an illustration) of how i\b|\bhow i(?:'d| would) review\b/i,
  /\b(?:option to skip|take you up on (?:the|that|your) (?:option|offer)|i'll skip|skip (?:the|that|this) (?:part|question|walkthrough|one)|pass on (?:that|this))\b/i,
  /\bkeep (?:the )?(?:past[- ]?project |project |work )?details (?:brief|light|high[- ]level) for now\b/i,
  /\bnot (?:a|an|the|one) [a-z ]{0,25}\b(?:i|we) (?:actually )?(?:ran|did|led|built|shipped|owned|worked on|handled)\b/i,
  /\b(?:tabletop|thought|made-up|illustrative) (?:scenario|experiment|example)\b/i,
];

export function isDisclaimer(text) {
  const line = String(text || "").replace(/[’‘]/g, "'");
  return DISCLAIMER.some((pattern) => pattern.test(line));
}

// A real candidate never offers to "elaborate if you'd like" or hopes "that helps".
const ASSISTANT_SPEAK = /\b(?:would you like me to|do you want me to|want me to (?:go|dive|walk|expand|elaborate)|let me know if you(?:'d| would)? (?:like|want)|(?:i'm |i am )?happy to (?:go deeper|elaborate|expand|dive deeper|share more)|i can (?:also )?(?:go deeper|elaborate|expand|dive deeper)|(?:i )?hope (?:that|this) helps|feel free to ask)\b/i;

export function isAssistantSpeak(text) {
  return ASSISTANT_SPEAK.test(String(text || "").replace(/[’‘]/g, "'"));
}

function firstSentence(text) {
  const value = shapeSpokenAnswer(text).replace(new RegExp(`^${LEAD_WORD}[,.]?\\s+`, "i"), "");
  return (value.match(/^[\s\S]*?[.!?](?=\s|$)/) || [value])[0];
}

// "No, I haven't worked with that" is a dead end. The answer must open with the closest real work.
// A plain no to a logistics question ("No, I don't need sponsorship") is fine.
export function opensWithNo(text) {
  const shaped = shapeSpokenAnswer(text).replace(/[’‘]/g, "'");
  let sentence = firstSentence(shaped);
  // "Honestly, no." carries its meaning into the next sentence.
  if (sentence.split(/\s+/).length <= 3) {
    const next = firstSentence(shaped.slice(shaped.indexOf(sentence) + sentence.length).trim());
    if (next) sentence = `${sentence} ${next}`;
  }
  const experience = /\b(?:experience|exposure|worked (?:with|on|in)|work(?:ed)? with|used|done (?:that|this|it)|chance|opportunity|hands-on|background in|familiar)\b/i;
  const hedge = /^(?:(?:honestly|well|so),?\s+)?(?:not (?:directly|really|yet|exactly|personally|much)|unfortunately|sadly)\b/i;
  if (hedge.test(sentence) && (/,?\s+but\b/i.test(sentence) || experience.test(sentence))) return true;
  const negative = /^(?:(?:honestly|well|so),?\s+)?(?:no|nope)\b|\b(?:i haven't|i have not|i've never|i have never|i never|i don't have|i do not have|i didn't (?:get|have)|not something i've|i lack)\b/i;
  // Only the opening clause counts: "At Acme I ran Oracle, and I haven't used SAP itself, but..." leads with real work.
  const opening = sentence.split(/,\s+(?:and|but|so|which|where)\b|;\s+/i)[0];
  return negative.test(opening) && experience.test(opening);
}

export function invitesQuestions(text) {
  return /\b(?:any|some|other|more) questions?\b[^.?!]{0,30}\b(?:for (?:us|me|the team)|about)\b|\bwhat questions do you have\b|\bquestions? (?:you have|for us|for me)\b|\banything you(?:'d| would) like to ask\b/i.test(String(text || "").replace(/[’‘]/g, "'"));
}

// Keep only the sentences a person would actually say: no stalling, hedging or assistant habits.
export function dropFlaggedSentences(text) {
  const sentences = shapeSpokenAnswer(text).match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g) || [];
  return sentences
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence && !isDeferral(sentence) && !isDisclaimer(sentence) && !isAssistantSpeak(sentence))
    .join(" ")
    .trim();
}

// Speech recognition hears "you" or "thank you" in silence, and interviewers say "Got it." between
// questions. A person stays quiet and waits for the next question instead of replying.
export function needsNoReply(text) {
  const line = String(text || "").replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim();
  if (!line) return true;
  if (/\?\s*$/.test(line) || line.split(" ").length > 6) return false;
  const filler = "(?:you|thank you|thanks|thanks for watching|bye|uh+|um+|hmm+|mm+|mm-?hmm|uh-?huh)";
  const ack = "(?:got it|okay|ok|sure|great|right|alright|all right|cool|perfect|nice|i see|understood|makes sense|that makes sense|yeah|yes|good|awesome|excellent|wonderful|sounds good|fair enough|interesting|thank you|thanks)";
  const word = `(?:${filler}|${ack})`;
  return new RegExp(`^(?:${word}[,.!]*\\s*){1,3}$`, "i").test(line) || /^[.\s…]*$/.test(line);
}

// Sign-in, permission and quota problems need the user; anything else is worth another try.
const PERMANENT_FAILURE = /sign in again|not signed in|connect (?:your )?chatgpt|plan usage is not available|not enabled for this connection|usage limit was reached|plan permission|authorization was declined|registration was rejected|did not accept (?:the signed-in|this sign-in)|no chatgpt model|unsupported for plan usage|not available for chatgpt plan usage|blocked the request because of a permission/i;

export function isTransientFailure(message) {
  const text = String(message || "");
  if (!text) return true;
  return !PERMANENT_FAILURE.test(text);
}

export function presenceReply(text) {
  const line = String(text || "").replace(/\s+/g, " ").trim();
  if (!line || line.length > 180) return "";
  if (/\b(still there|you there|can you hear me|take your time|with me)\b/i.test(line)) {
    return "Yeah, I'm here. Go ahead.";
  }
  return "";
}

export function todayLabel(now = new Date()) {
  const date = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  return date.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
}

// A custom prompt replaces the built-in interview brief and its closing rules.
export function buildVoiceInstructions({ prompt = "", defaultPrompt = "", resume = "", context = "", jobDescription = "", briefing = "", today = "" } = {}) {
  const custom = String(prompt || "").trim().slice(0, PROMPT_LIMIT);
  const template = custom || defaultPrompt.trim().slice(0, PROMPT_LIMIT);
  if (!template) throw new Error("The default-prompt.txt file is empty or unavailable.");
  const marker = "{{interview_materials}}";
  const index = custom ? -1 : template.indexOf(marker);
  const contextText = String(context || "").trim();
  const todayText = String(today || "").trim();
  const parts = [index < 0 ? template : template.slice(0, index).trimEnd()];
  if (todayText) parts.push(`Today's date is ${todayText}. Work out years and durations from the dates in my background against today's date.`);
  if (contextText) parts.push(`Context:\n${contextText}`);
  let head = parts.join("\n\n");
  let resumeText = String(resume || "").trim().slice(0, RESUME_LIMIT);
  const briefingText = String(briefing || "").trim().slice(0, BRIEFING_LIMIT);
  const briefingBlock = briefingText
    ? `\n\nMy background, prepared before the call. These are my own facts. Answer from them right away:\n${briefingText}`
    : "";
  const tail = index < 0 ? "" : template.slice(index + marker.length);
  const jobHeading = "\n\nJob description:\n";
  const resumeLength = resumeText ? "\n\nResume:\n".length + resumeText.length : 0;
  const jobRoom = INSTRUCTION_LIMIT - head.length - tail.length - resumeLength - briefingBlock.length - jobHeading.length;
  const jobText = String(jobDescription || "").trim().slice(0, Math.max(0, jobRoom));
  if (jobText) head += jobHeading + jobText;
  if (briefingBlock && head.length + briefingBlock.length + tail.length <= INSTRUCTION_LIMIT) head += briefingBlock;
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
