import { createHash } from 'node:crypto';
import { runtimeTelemetry } from './telemetry.js';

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
  private nextStartAt = 0;
  private get concurrency() { return Math.max(1, Number(process.env.AI_CONCURRENCY ?? 2)); }
  constructor(private readonly rateLimitVariable: string) {}
  private get intervalMs() {
    const limit = process.env[this.rateLimitVariable] ?? process.env.AI_REQUESTS_PER_MINUTE ?? '10';
    return Math.ceil(60_000 / Math.max(1, Number(limit)));
  }
  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.concurrency) await new Promise<void>((resolve) => this.pending.push(resolve));
    this.active++;
    try {
      const now = Date.now();
      const startAt = Math.max(now, this.nextStartAt);
      this.nextStartAt = startAt + this.intervalMs;
      const wait = Math.max(0, startAt - now);
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      return await task();
    } finally {
      this.active--;
      this.pending.shift()?.();
    }
  }
}

const providerQueues = { GEMINI: new RequestQueue('GEMINI_REQUESTS_PER_MINUTE'), GROK: new RequestQueue('GROK_REQUESTS_PER_MINUTE') };
type AIProvider = 'GEMINI' | 'GROK';
type ComparedModel = { provider: AIProvider; model: string; qualityScore: number };
type AIComparison = { mode: 'dual' | 'single' | 'fallback'; selectedProvider: AIProvider; selectedModel: string; candidates: ComparedModel[] };
type CachedAudit = { result: ResumeAudit; provider: AIProvider; model: string; comparison: AIComparison };
const memoryCache = new Map<string, CachedAudit>();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function configuredProviders(): AIProvider[] {
  const providers: AIProvider[] = [];
  if (process.env.GEMINI_API_KEY?.trim()) providers.push('GEMINI');
  if (process.env.GROK_API_KEY?.trim()) providers.push('GROK');
  return providers;
}

function preferredProvider(): AIProvider {
  return (process.env.AI_PROVIDER ?? 'gemini').toUpperCase() === 'GROK' ? 'GROK' : 'GEMINI';
}

function modelsFor(provider: AIProvider): string[] {
  const models = provider === 'GROK'
    ? [process.env.GROK_MODEL ?? 'grok-4.7', process.env.GROK_FALLBACK_MODEL ?? 'grok-4.7']
    : [process.env.GEMINI_MODEL ?? 'gemini-3.8-flash', process.env.GEMINI_FALLBACK_MODEL ?? 'gemini-3.5-flash-lite'];
  return [...new Set(models)];
}

function shouldRetry(error: unknown): boolean {
  const status = (error as Error & { status?: number })?.status;
  return status === undefined || status === 408 || status === 429 || status >= 500;
}

function providerSignal(): AbortSignal {
  const timeout = Math.max(5_000, Number(process.env.AI_PROVIDER_TIMEOUT_MS ?? 40_000));
  return AbortSignal.timeout(timeout);
}

async function requestGemini(prompt: string, model: string): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('Gemini API is not configured. Add GEMINI_API_KEY to the server environment.');
  runtimeTelemetry.geminiRequests++;
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.15 } }),
    signal: providerSignal(),
  });
  if (!response.ok) {
    if (response.status === 429) runtimeTelemetry.rateLimitHits++;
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

async function requestGrok(prompt: string, model: string): Promise<string> {
  if (!process.env.GROK_API_KEY) throw new Error('Grok is selected but GROK_API_KEY is not configured.');
  runtimeTelemetry.grokRequests++;
  const response = await fetch('https://api.x.ai/v1/chat/completions', {
    method: 'POST', headers: { Authorization: `Bearer ${process.env.GROK_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'system', content: 'Return valid JSON only.' }, { role: 'user', content: prompt }], temperature: 0.15, response_format: { type: 'json_object' } }),
    signal: providerSignal(),
  });
  if (!response.ok) {
    if (response.status === 429) runtimeTelemetry.rateLimitHits++;
    const error = new Error(`Grok ${response.status}: ${(await response.text()).slice(0, 300)}`) as Error & { status?: number };
    error.status = response.status;
    throw error;
  }
  const data = await response.json() as { choices?: { message?: { content?: string } }[] };
  const output = data.choices?.[0]?.message?.content;
  if (!output) throw new Error('Grok returned an empty response.');
  return output;
}

async function requestPlainText(prompt: string, provider: string, model: string): Promise<string> {
  if (provider === 'grok') {
    if (!process.env.GROK_API_KEY) throw new Error('Grok is selected but GROK_API_KEY is not configured.');
    runtimeTelemetry.grokRequests++;
    const response = await fetch('https://api.x.ai/v1/chat/completions', { method: 'POST', headers: { Authorization: `Bearer ${process.env.GROK_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model, messages: [{ role: 'system', content: 'Follow the user’s requested format. Do not invent resume facts.' }, { role: 'user', content: prompt }], temperature: 0.25 }), signal: providerSignal() });
    if (!response.ok) { if (response.status === 429) runtimeTelemetry.rateLimitHits++; const error = new Error(`Grok ${response.status}: ${(await response.text()).slice(0, 300)}`) as Error & { status?: number }; error.status = response.status; throw error; }
    const data = await response.json() as { choices?: { message?: { content?: string } }[] };
    const text = data.choices?.[0]?.message?.content?.trim(); if (!text) throw new Error('Grok returned an empty response.'); return text;
  }
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('Gemini API is not configured. Add GEMINI_API_KEY to the server environment.');
  runtimeTelemetry.geminiRequests++;
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature: 0.25 } }), signal: providerSignal() });
  if (!response.ok) { if (response.status === 429) runtimeTelemetry.rateLimitHits++; const error = new Error(`Gemini ${response.status}: ${(await response.text()).slice(0, 300)}`) as Error & { status?: number }; error.status = response.status; throw error; }
  const data = await response.json() as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
  const text = data.candidates?.[0]?.content?.parts?.map((part) => part.text ?? '').join('').trim(); if (!text) throw new Error('Gemini returned an empty response.'); return text;
}

export async function generateCareerText(prompt: string) {
  const configured = configuredProviders();
  if (!configured.length) throw new Error('AI is not configured. Add GEMINI_API_KEY or GROK_API_KEY to the server environment.');
  const preference = preferredProvider();
  const order = [preference, ...configured.filter((provider) => provider !== preference)].filter((provider) => configured.includes(provider));
  const models = order.flatMap((provider) => modelsFor(provider).map((model) => [provider, model] as const));
  let last: unknown;
  for (const [provider, model] of models) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try { return await providerQueues[provider].run(() => requestPlainText(prompt, provider.toLowerCase(), model)); }
      catch (error) { last = error; if (!shouldRetry(error)) break; if (attempt < 2) await sleep(Math.min(8_000, 500 * 2 ** attempt + Math.random() * 250)); }
    }
  }
  throw last instanceof Error ? last : new Error('AI generation failed.');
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

function parseAudit(text: string): ResumeAudit {
  let raw: unknown;
  try { raw = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, '').trim()); }
  catch { throw new Error('AI returned invalid JSON for the resume audit.'); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('AI returned an invalid resume audit.');
  const value = raw as Record<string, unknown>;
  const competency = value.competency as Record<string, unknown> | undefined;
  const keywords = value.keywords as Record<string, unknown> | undefined;
  const competencyFields = ['parseability', 'keywordMatch', 'quantifiedImpact', 'clarity', 'domainRelevance'];
  if (typeof value.overallScore !== 'number' || !Number.isFinite(value.overallScore)
    || !competency || competencyFields.some((field) => typeof competency[field] !== 'number' || !Number.isFinite(competency[field]))
    || !Array.isArray(value.sections) || !keywords || !Array.isArray(keywords.matched)
    || !Array.isArray(keywords.missing) || !Array.isArray(keywords.weakPhrases)
    || !Array.isArray(value.faults) || !Array.isArray(value.funnel) || !Array.isArray(value.companies)) {
    throw new Error('AI returned an incomplete resume audit.');
  }
  return normalize(raw);
}

async function analyzeWithGemini(prompt: string, maxAttempts = 3): Promise<{ provider: AIProvider; model: string; result: ResumeAudit }> {
  const models = modelsFor('GEMINI');
  let last: unknown;
  for (const model of models) {
    let text: string | undefined;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try { text = await providerQueues.GEMINI.run(() => requestGemini(prompt, model)); break; }
      catch (error) { last = error; if (!shouldRetry(error)) break; if (attempt < maxAttempts - 1) await sleep(Math.min(8_000, 500 * 2 ** attempt + Math.random() * 250)); }
    }
    if (!text) continue;
    try { return { provider: 'GEMINI', model, result: parseAudit(text) }; }
    catch (error) { last = error; }
  }
  throw last instanceof Error ? last : new Error('Gemini resume analysis failed.');
}

async function analyzeWithGrok(prompt: string, maxAttempts = 3): Promise<{ provider: AIProvider; model: string; result: ResumeAudit }> {
  let last: unknown;
  for (const model of modelsFor('GROK')) {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const text = await providerQueues.GROK.run(() => requestGrok(prompt, model));
        return { provider: 'GROK', model, result: parseAudit(text) };
      } catch (error) { last = error; if (!shouldRetry(error)) break; if (attempt < maxAttempts - 1) await sleep(Math.min(8_000, 500 * 2 ** attempt + Math.random() * 250)); }
    }
  }
  throw last instanceof Error ? last : new Error('Grok resume analysis failed.');
}

function rankAudit(result: ResumeAudit, hasJobDescription: boolean, rubricWeights?: Record<string, number>): number {
  const fallbackWeights = { formatting: 20, keywords: 30, quantifiedImpact: 20, actionVerbs: 15, domainFit: 15 };
  const weights = rubricWeights ?? fallbackWeights;
  const dimensions: [number, number][] = [
    [result.competency.parseability, weights.formatting ?? 20],
    [result.competency.keywordMatch, weights.keywords ?? 30],
    [result.competency.quantifiedImpact, weights.quantifiedImpact ?? 20],
    [result.competency.clarity, weights.actionVerbs ?? 15],
    [result.competency.domainRelevance, weights.domainFit ?? 15],
  ];
  const weightTotal = dimensions.reduce((sum, [, weight]) => sum + Math.max(0, weight), 0) || 100;
  const competencyAverage = dimensions.reduce((sum, [score, weight]) => sum + score * Math.max(0, weight), 0) / weightTotal;
  const core = hasJobDescription
    ? result.overallScore * .45 + (result.matchScore ?? result.overallScore) * .35 + competencyAverage * .20
    : result.overallScore * .65 + competencyAverage * .35;
  const coherencePenalty = Math.min(38, Math.abs(result.overallScore - competencyAverage) * .48
    + (hasJobDescription && result.matchScore !== null ? Math.abs(result.matchScore - result.competency.keywordMatch) * .18 : 0));
  const coverage = Math.min(100, Math.min(result.sections.length, 6) * 10
    + (result.keywords.matched.length + result.keywords.missing.length + result.keywords.weakPhrases.length > 0 ? 15 : 0)
    + (result.faults.length > 0 ? 10 : 0) + (result.funnel.length > 0 ? 10 : 0) + (result.companies.length > 0 ? 5 : 0)
    + (hasJobDescription && result.matchScore !== null ? 10 : 0));
  return Math.round(Math.max(0, Math.min(100, core * .78 + (100 - coherencePenalty) * .14 + coverage * .08)));
}

export function getAIProviderLabel(): string {
  const configured = configuredProviders();
  if (configured.length === 2 && process.env.AI_COMPARE_MODELS?.toLowerCase() !== 'false') return 'Gemini + Grok · compare and select';
  if (configured.length === 2) return `${preferredProvider()} primary · other provider fallback`;
  if (configured.length === 1) return `${configured[0]} · fallback enabled`;
  return 'No AI provider configured';
}

export async function analyzeResume(input: { resumeText: string; jobDescription?: string; company?: string; jobTitle?: string; evaluationPrompt?: string; strictness?: string; rubricWeights?: Record<string, number> }) {
  const auditStartedAt = Date.now();
  const configured = configuredProviders();
  if (!configured.length) throw new Error('AI is not configured. Add GEMINI_API_KEY or GROK_API_KEY to the server environment.');
  const compare = configured.length === 2 && process.env.AI_COMPARE_MODELS?.toLowerCase() !== 'false';
  const preference = preferredProvider();
  const ordered = [preference, ...configured.filter((provider) => provider !== preference)].filter((provider) => configured.includes(provider));
  const cacheKey = createHash('sha256').update([
    input.resumeText, input.jobDescription ?? '', input.company ?? '', input.jobTitle ?? '',
    input.evaluationPrompt ?? '', input.strictness ?? 'BALANCED', JSON.stringify(input.rubricWeights ?? {}),
    `compare:${compare}`, ...ordered.map((provider) => `${provider}:${modelsFor(provider).join(',')}`),
  ].join('\u0000')).digest('hex');
  const cached = memoryCache.get(cacheKey);
  if (cached) { runtimeTelemetry.cacheHits++; return { ...cached, cacheKey, cacheHit: true }; }
  runtimeTelemetry.cacheMisses++;

  const prompt = `${outputSpec}\n\n${input.evaluationPrompt?.slice(0, 12_000) ?? 'Audit this resume using evidence-based ATS standards.'}\nStrictness: ${input.strictness ?? 'BALANCED'}. Rubric weights: ${JSON.stringify(input.rubricWeights ?? { formatting: 20, keywords: 30, quantifiedImpact: 20, actionVerbs: 15, domainFit: 15 })}. Use these weights when assigning scores. Be careful to distinguish content analysis from layout analysis: extracted text cannot prove columns or visual font size. Overall ATS health should assess section conventions, contact readability, chronology, writing quality, measurable outcomes, and general role readiness. Match score is null when no job description is provided. ${input.company ? `Target company: ${input.company}.` : ''} ${input.jobTitle ? `Target role: ${input.jobTitle}.` : ''}\n\nJOB DESCRIPTION:\n${input.jobDescription?.slice(0, 18_000) || '[Not provided]'}\n\nRESUME TEXT:\n${input.resumeText.slice(0, 40_000)}`;
  const analyzeProvider = (provider: AIProvider, dualRun = compare) => provider === 'GEMINI'
    ? analyzeWithGemini(prompt, dualRun ? 1 : 3)
    : analyzeWithGrok(prompt, dualRun ? 1 : 3);
  const candidates: Awaited<ReturnType<typeof analyzeWithGemini>>[] = [];
  let mode: AIComparison['mode'] = 'single';

  if (compare) {
    const attempts = await Promise.allSettled(ordered.map((provider) => analyzeProvider(provider, true)));
    for (const attempt of attempts) if (attempt.status === 'fulfilled') candidates.push(attempt.value);
    if (candidates.length === 2) mode = 'dual';
  } else {
    for (const [index, provider] of ordered.entries()) {
      try { candidates.push(await analyzeProvider(provider, false)); mode = index === 0 ? 'single' : 'fallback'; break; }
      catch { /* Try the other configured provider. */ }
    }
  }
  if (!candidates.length) throw new Error('Both configured AI providers were unavailable or returned an invalid audit. Please try again shortly.');

  const ranked = candidates.map((candidate) => ({ ...candidate, qualityScore: rankAudit(candidate.result, Boolean(input.jobDescription?.trim()), input.rubricWeights) }));
  ranked.sort((left, right) => right.qualityScore - left.qualityScore || Number(right.provider === preference) - Number(left.provider === preference));
  const selected = ranked[0];
  const comparison: AIComparison = {
    mode, selectedProvider: selected.provider, selectedModel: selected.model,
    candidates: ranked.map(({ provider, model, qualityScore }) => ({ provider, model, qualityScore })),
  };
  const value: CachedAudit = { result: selected.result, provider: selected.provider, model: selected.model, comparison };
  runtimeTelemetry.auditRuns++;
  runtimeTelemetry.auditLatencyTotalMs += Date.now() - auditStartedAt;
  memoryCache.set(cacheKey, value);
  if (memoryCache.size > 500) memoryCache.delete(memoryCache.keys().next().value!);
  return { ...value, cacheKey, cacheHit: false };
}
