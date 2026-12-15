// Before the call, the answer model studies the resume and job description once and writes a
// first-person fact sheet. Every live answer then reads those facts directly, so a question like
// "how many years of experience do you have?" gets a number, not "let me check my resume".

const BRIEFING_VERSION = 4;
const MATERIAL_LIMIT = 20000;

function hash(text) {
  let value = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value.toString(16).padStart(8, "0");
}

function clean(value, limit = MATERIAL_LIMIT) {
  return String(value || "").trim().slice(0, limit);
}

export function hasBriefingMaterials({ resume = "", jobDescription = "" } = {}) {
  return Boolean(clean(resume) || clean(jobDescription));
}

// Years of experience change with the calendar, so the month is part of the key.
export function briefingKey({ resume = "", jobDescription = "", context = "", now = new Date() } = {}) {
  const month = `${now.getFullYear()}-${now.getMonth() + 1}`;
  const material = [clean(resume), clean(jobDescription), clean(context, 4000)].join("\u0000");
  return `v${BRIEFING_VERSION}-${month}-${material.length}-${hash(material)}`;
}

const BRIEFING_INSTRUCTIONS = `You are preparing a job candidate for a live spoken interview that starts in a few minutes. Below are the candidate's resume, the job description, and any extra context. Study them closely and write the candidate's personal fact sheet. During the call, another assistant will read this sheet and speak as the candidate, with no time to look anything up. So every fact the candidate might be asked about must already be written out plainly, with numbers worked out, and framed for this specific job.

Write in the first person, as the candidate ("I have...", "At Acme I handled..."). Plain text only. Short labeled lines and short paragraphs. No markdown tables, no square brackets, no placeholders.

Include these sections, in this order:

TARGET ROLE
- The industry and kind of company in the job description, the role, its level, and its core responsibilities, in two or three lines.
- The words and terms people in that field use for this work, so answers sound like an insider of that industry, not a generic or software answer. Do not assume the job is in software unless the job description says so.
- What the interviewer will most want to hear evidence of.

QUICK FACTS
- Total years of professional experience: work it out from the earliest professional role to today's date and give one round number, such as "about 8 years". Also give the years in the area closest to this job if that differs.
- Current or most recent title and company, and how long I have been there.
- Location, education, licenses, and certifications, only if the materials state them.
- Industries I have worked in, and the countries or regions my companies served, based on what each company does and where it operates.
- My main tools, systems, methods, and skills that matter for this job, each with roughly how many years I used them, based on the roles where they appear.

ROLES (newest first, one block per company)
- Company, my title, start and end dates, and how long that was.
- What the company does and the product, service, clients, or program I worked on, in one or two sentences. Use what you reliably know about the company to describe its business, but do not invent internal details.
- Its industry, its customers (type and size), and the countries or regions it serves, plus where I was based if the materials say.
- The tools, systems, and processes I used, and the people I worked with.
- Two or three concrete things I did or owned there, each with how it worked and the result, told in the terms of the target role.
- One real challenge from that work and how I handled it.

FIT WITH THIS JOB
Every main requirement in the job description, one line each: the requirement, the real part of my background that matches it most closely (company and what I did), and the short positive answer I give if they ask "Do you have experience with this?". Never write "no experience" or "not covered". When the match is direct, the answer is a confident yes with the story. When the match is only close, the answer opens with the closest real work from my background, told as a concrete story, and says in a few words how it carries over.

READY ANSWERS
Short spoken answers, two to four sentences each, in a natural, relaxed American voice, framed for this job:
- Tell me about yourself.
- How many years of experience do you have?
- What are you working on right now?
- Why are you looking for a new role, and why this one?
- What are your strongest skills for this role?
- The hardest problem you solved.
- A mistake you made and what you learned.
- How you work with a team.
- Two thoughtful questions I can ask them at the end, about this role, team, or company.

Rules: Only use facts the materials support. Never invent employers, dates, titles, degrees, licenses, or metrics. If the materials do not give something an interviewer might ask, such as salary, notice period, or visa status, write one friendly line I can say that stays general without making up a number. Do not write anything about weekly hours or start date: those answers are fixed elsewhere. Keep the whole sheet under 1,600 words.`;

// The helper accepts at most 16,000 characters per message, so long material is split, never cut.
const MESSAGE_LIMIT = 15000;

function pieces(label, text) {
  if (!text) return [];
  const out = [];
  for (let start = 0, part = 1; start < text.length; start += MESSAGE_LIMIT, part += 1) {
    const heading = text.length > MESSAGE_LIMIT ? `${label} (part ${part}):` : `${label}:`;
    out.push(`${heading}\n${text.slice(start, start + MESSAGE_LIMIT)}`);
  }
  return out;
}

export function buildBriefingRequest({ resume = "", jobDescription = "", context = "", today = "" } = {}) {
  const resumeText = clean(resume);
  const contents = [
    ...(resumeText ? pieces("Resume", resumeText) : ["Resume: (not provided)"]),
    ...pieces("Job description", clean(jobDescription)),
    ...pieces("Extra context", clean(context, 4000)),
  ];
  const closing = `${today ? `Today's date: ${today}. ` : ""}Write the fact sheet now.`;
  return {
    instructions: BRIEFING_INSTRUCTIONS,
    messages: [...contents, closing].map((content) => ({ role: "user", content })),
  };
}

export function cleanBriefing(text) {
  return String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/\[[^\]\n]{1,80}\]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
