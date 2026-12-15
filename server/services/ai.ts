import { createHash } from 'node:crypto';

export type ResumeAudit = {
  overallScore: number;
  matchScore: number | null;
  grade: string;
  summary: string;
  competency: { parseability: number; keywordMatch: number; quantifiedImpact: number; clarity: number; domainRelevance: number };
  sections: { name: string; score: number; notes: string }[];
  keywords: { matched: string[]; missing: string[]; weakPhrases: string[] };
  faults: { severity: 'Critical' | 'Warning' | 'Polish'; section: string; location: string; issue: string; suggestion: string }[];
  funnel: { stage: string; probability: number }[];
  companies: { name: string; roleTier: string; rationale: string }[];
};

const outputSpec = `Return only a valid JSON object with this exact shape: {
"overallScore": integer 0-100, "matchScore": integer 0-100 or null, "grade": string, "summary": string,
"competency":{"parseability":integer,"keywordMatch":integer,"quantifiedImpact":integer,"clarity":integer,"domainRelevance":integer},
"sections":[{"name":string,"score":integer,"notes":string}],
"keywords":{"matched":string[],"missing":string[],"weakPhrases":string[]},
"faults":[{"severity":"Critical"|"Warning"|"Polish","section":string,"location":string,"issue":string,"suggestion":string}],
"funnel":[{"stage":string,"probability":integer}],
"companies":[{"name":string,"roleTier":string,"rationale":string}]
}. Be specific and evidence-based. Never invent experience or claim verification. Flag formatting only when the supplied extracted text supports it. Limit faults to 12 and companies to 6. Scores are directional and are not hiring predictions.`;

class RequestQueue {
  private pending: Array<() => void> = [];
  private active = 0;
  private lastStarted = 0;
  private get concurrency() { return Math.max(1, Number(process.env.AI_CONCURRENCY ?? 2)); }
  private get intervalMs() { return Math.ceil(60_000 / Math.max(1, Number(process.env.AI_REQUESTS_PER_MINUTE ?? 10))); }
  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.concurrency) await new Promise<void>((resolve) => this.pending.push(resolve));
    this.active++;
    try {
      const wait = Math.max(0, this.lastStarted + this.intervalMs - Date.now());
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      this.lastStarted = Date.now();
      return await task();
    } finally {
      this.active--;
      this.pending.shift()?.();
    }
  }
}

const queue = new RequestQueue();
const memoryCache = new Map<string, ResumeAudit>();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function requestGemini(prompt: string, model: string): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('Gemini API is not configured. Add GEMINI_API_KEY to the server environment.');
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.15 } }),
  });
  if (!response.ok) {
    const detail = await response.text();
    const error = new Error(`Gemini ${response.status}: ${detail.slice(0, 400)}`) as Error & { status?: number };
    error.status = response.status;
    throw error;
  }
  const data = await response.json() as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
  const output = data.candidates?.[0]?.content?.parts?.map((part) => part.text ?? '').join('');
  if (!output) throw new Error('Gemini returned an empty response.');
  return output;
}

async function requestGrok(prompt: string): Promise<string> {
  if (!process.env.GROK_API_KEY) throw new Error('Grok is selected but GROK_API_KEY is not configured.');
  const response = await fetch('https://api.x.ai/v1/chat/completions', {
    method: 'POST', headers: { Authorization: `Bearer ${process.env.GROK_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: process.env.GROK_MODEL ?? 'grok-3-mini', messages: [{ role: 'system', content: 'Return valid JSON only.' }, { role: 'user', content: prompt }], temperature: 0.15, response_format: { type: 'json_object' } }),
  });
  if (!response.ok) throw new Error(`Grok request failed (${response.status}).`);
  const data = await response.json() as { choices?: { message?: { content?: string } }[] };
  const output = data.choices?.[0]?.message?.content;
  if (!output) throw new Error('Grok returned an empty response.');
  return output;
}

async function requestPlainText(prompt: string, provider: string, model: string): Promise<string> {
  if (provider === 'grok') {
    if (!process.env.GROK_API_KEY) throw new Error('Grok is selected but GROK_API_KEY is not configured.');
    const response = await fetch('https://api.x.ai/v1/chat/completions', { method: 'POST', headers: { Authorization: `Bearer ${process.env.GROK_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model, messages: [{ role: 'system', content: 'Follow the user’s requested format. Do not invent resume facts.' }, { role: 'user', content: prompt }], temperature: 0.25 }) });
    if (!response.ok) throw new Error(`Grok request failed (${response.status}).`);
    const data = await response.json() as { choices?: { message?: { content?: string } }[] };
    const text = data.choices?.[0]?.message?.content?.trim(); if (!text) throw new Error('Grok returned an empty response.'); return text;
  }
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('Gemini API is not configured. Add GEMINI_API_KEY to the server environment.');
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature: 0.25 } }) });
  if (!response.ok) throw new Error(`Gemini request failed (${response.status}).`);
  const data = await response.json() as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
  const text = data.candidates?.[0]?.content?.parts?.map((part) => part.text ?? '').join('').trim(); if (!text) throw new Error('Gemini returned an empty response.'); return text;
}

export async function generateCareerText(prompt: string) {
  const provider = (process.env.AI_PROVIDER ?? 'gemini').toLowerCase();
  return queue.run(async () => {
    if (provider === 'grok') return requestPlainText(prompt, 'grok', process.env.GROK_MODEL ?? 'grok-3-mini');
    const primary = process.env.GEMINI_MODEL ?? 'gemini-3.8-flash';
    const fallback = process.env.GEMINI_FALLBACK_MODEL ?? 'gemini-3.5-flash-lite';
    let last: unknown;
    for (const model of [primary, fallback]) for (let attempt = 0; attempt < 3; attempt++) {
      try { return await requestPlainText(prompt, 'gemini', model); }
      catch (error) { last = error; if (attempt < 2) await sleep(Math.min(8_000, 500 * 2 ** attempt + Math.random() * 250)); }
    }
    throw last instanceof Error ? last : new Error('AI generation failed.');
  });
}

export async function rewriteResume(resumeText: string, jobDescription: string) {
  return generateCareerText(`Rewrite the provided resume as a polished, ATS-readable, single-column plain-text draft. Preserve all names, employers, dates, qualifications, tools, and outcomes exactly as supplied. Do not fabricate metrics, skills, projects, or experience. Improve clarity and active phrasing only where supported. Keep standard section headings and concise bullets. If information is missing, retain the original wording instead of guessing. Return only the rewritten resume text.\n\n${jobDescription ? `TARGET JOB DESCRIPTION:\n${jobDescription.slice(0,12000)}\n\n` : ''}SOURCE RESUME:\n${resumeText.slice(0,35000)}`);
}

function normalize(raw: unknown): ResumeAudit {
  const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
  const obj = (isRecord(raw) ? raw : {}) as Partial<ResumeAudit>;
  const records = (value: unknown) => Array.isArray(value) ? value.filter(isRecord) : [];
  const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(0, 40).map((item) => item.slice(0, 120)) : [];
  const n = (v: unknown, fallback = 0) => Math.max(0, Math.min(100, Math.round(Number(v) || fallback)));
  const score = n(obj.overallScore, 60);
  const competency: Record<string, unknown> = isRecord(obj.competency) ? obj.competency : {};
  const keywords: Record<string, unknown> = isRecord(obj.keywords) ? obj.keywords : {};
  return {
    overallScore: score, matchScore: obj.matchScore == null ? null : n(obj.matchScore), grade: String(obj.grade ?? (score > 84 ? 'Strong' : score > 69 ? 'Competitive' : 'Developing')),
    summary: String(obj.summary ?? 'Review the recommended improvements below.'),
    competency: { parseability: n(competency.parseability), keywordMatch: n(competency.keywordMatch), quantifiedImpact: n(competency.quantifiedImpact), clarity: n(competency.clarity), domainRelevance: n(competency.domainRelevance) },
    sections: records(obj.sections).slice(0, 12).map((section) => ({ name: String(section.name ?? 'Resume section').slice(0, 100), score: n(section.score), notes: String(section.notes ?? '').slice(0, 500) })),
    keywords: { matched: strings(keywords.matched), missing: strings(keywords.missing), weakPhrases: strings(keywords.weakPhrases) },
    faults: records(obj.faults).slice(0, 12).map((fault) => ({ severity: fault.severity === 'Critical' || fault.severity === 'Warning' ? fault.severity : 'Polish', section: String(fault.section ?? 'Resume').slice(0, 100), location: String(fault.location ?? 'Not specified').slice(0, 120), issue: String(fault.issue ?? 'Review this resume detail.').slice(0, 500), suggestion: String(fault.suggestion ?? 'Review this item carefully.').slice(0, 500) })),
    funnel: records(obj.funnel).slice(0, 3).map((stage) => ({ stage: String(stage.stage ?? 'Review').slice(0, 100), probability: n(stage.probability) })),
    companies: records(obj.companies).slice(0, 6).map((company) => ({ name: String(company.name ?? 'Possible employer').slice(0, 100), roleTier: String(company.roleTier ?? 'Role fit').slice(0, 100), rationale: String(company.rationale ?? 'Compare your experience with the role requirements.').slice(0, 500) })),
  };
}

export async function analyzeResume(input: { resumeText: string; jobDescription?: string; company?: string; jobTitle?: string }) {
  const provider = (process.env.AI_PROVIDER ?? 'gemini').toLowerCase();
  const model = provider === 'grok' ? process.env.GROK_MODEL ?? 'grok-3-mini' : process.env.GEMINI_MODEL ?? 'gemini-3.8-flash';
  const cacheKey = createHash('sha256').update([input.resumeText, input.jobDescription ?? '', input.company ?? '', input.jobTitle ?? '', provider, model].join('\u0000')).digest('hex');
  const cached = memoryCache.get(cacheKey);
  if (cached) return { result: cached, cacheKey, provider, model, cacheHit: true };
  const prompt = `${outputSpec}\n\nAudit this resume. Be careful to distinguish content analysis from layout analysis: extracted text cannot prove columns or visual font size. Overall ATS health should assess section conventions, contact readability, chronology, writing quality, measurable outcomes, and general role readiness. Match score is null when no job description is provided. ${input.company ? `Target company: ${input.company}.` : ''} ${input.jobTitle ? `Target role: ${input.jobTitle}.` : ''}\n\nJOB DESCRIPTION:\n${input.jobDescription?.slice(0, 18_000) || '[Not provided]'}\n\nRESUME TEXT:\n${input.resumeText.slice(0, 40_000)}`;
  const text = await queue.run(async () => {
    if (provider === 'grok') return requestGrok(prompt);
    const primary = process.env.GEMINI_MODEL ?? 'gemini-3.8-flash';
    const fallback = process.env.GEMINI_FALLBACK_MODEL ?? 'gemini-3.5-flash-lite';
    let failure: unknown;
    for (const currentModel of [primary, fallback]) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try { return await requestGemini(prompt, currentModel); }
        catch (error) {
          failure = error;
          const status = (error as Error & { status?: number }).status;
          if (status && status !== 429 && status < 500) break;
          if (attempt < 2) await sleep(Math.min(8_000, 500 * 2 ** attempt + Math.random() * 250));
        }
      }
    }
    throw failure instanceof Error ? failure : new Error('AI analysis failed.');
  });
  let parsed: unknown;
  try { parsed = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, '')); }
  catch { throw new Error('The AI provider returned an unreadable report. Please try again.'); }
  const result = normalize(parsed);
  memoryCache.set(cacheKey, result);
  if (memoryCache.size > 500) memoryCache.delete(memoryCache.keys().next().value!);
  return { result, cacheKey, provider: provider.toUpperCase(), model, cacheHit: false };
}
