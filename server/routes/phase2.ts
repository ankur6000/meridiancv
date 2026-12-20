import { Router } from 'express';
import { lookup } from 'node:dns/promises';
import { randomBytes, createHash } from 'node:crypto';
import { isIP } from 'node:net';
import https from 'node:https';
import { readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import mammoth from 'mammoth';
import pdfParse from 'pdf-parse';
import { z } from 'zod';
import { prisma } from '../index.js';
import { requireSession, type SessionRequest } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { generateCareerText } from '../services/ai.js';
import { canUseDailyAiTool, recordAiToolUsage } from '../services/aiUsageLimit.js';
import { hasMongoDatabaseUrl, mongoSetupMessage } from '../services/databaseConfig.js';

export const phase2Router = Router();

export const phase2Features = [
  'plainTextXray', 'bulletCoach', 'applicationTracker', 'multiJd', 'profileToolkit', 'skillRoadmap',
  'shareLinks', 'referrals', 'supportTickets', 'privacyControls', 'billingVault', 'paymentRecovery', 'funnelAnalytics',
  'promptStudio', 'abuseProtection', 'staffRoles', 'announcements', 'cms', 'campaigns', 'impersonation', 'telemetry',
] as const;
export type Phase2Feature = typeof phase2Features[number];
export const defaultFeatureFlags = Object.fromEntries(phase2Features.map((feature) => [feature, feature !== 'impersonation']));

export async function getPlatformSettings() {
  const settings = await prisma.platformSettings.upsert({ where: { id: 'default' }, create: { id: 'default', featureFlags: defaultFeatureFlags }, update: {} });
  return { ...settings, featureFlags: { ...defaultFeatureFlags, ...(settings.featureFlags as Record<string, boolean>), impersonation: false } };
}

function gate(feature: Phase2Feature) {
  return async (_req: SessionRequest, res: import('express').Response, next: import('express').NextFunction) => {
    if (!hasMongoDatabaseUrl()) return res.status(503).json({ error: mongoSetupMessage });
    try {
      const settings = await getPlatformSettings();
      const flags = settings.featureFlags as Record<string, unknown>;
      if (flags[feature] === false) return res.status(404).json({ error: 'This workspace feature is temporarily unavailable.' });
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

const userIdOf = (req: SessionRequest) => req.sessionUser!.id;
const safeRoot = () => path.resolve(process.env.UPLOAD_DIR ?? './storage/uploads');
function safeFile(key: string) {
  const root = safeRoot();
  const file = path.resolve(root, key);
  if (!file.startsWith(root + path.sep)) throw new Error('Invalid resume path.');
  return file;
}
async function readResume(analysisId: string, userId: string) {
  const analysis = await prisma.analysis.findFirst({ where: { id: analysisId, userId }, include: { asset: true } });
  if (!analysis?.asset) return null;
  const text = analysis.asset.correctedKey
    ? await readFile(safeFile(analysis.asset.correctedKey), 'utf8')
    : analysis.asset.mimeType === 'application/pdf'
      ? (await pdfParse(await readFile(safeFile(analysis.asset.storageKey)))).text
      : (await mammoth.extractRawText({ buffer: await readFile(safeFile(analysis.asset.storageKey)) })).value;
  return { analysis, text };
}

function privateAddress(address: string) {
  const kind = isIP(address);
  if (kind === 4) {
    const octets = address.split('.').map(Number);
    return octets[0] === 0 || octets[0] === 10 || octets[0] === 127 || octets[0] >= 224
      || (octets[0] === 169 && octets[1] === 254) || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
      || (octets[0] === 192 && octets[1] === 168) || (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127);
  }
  const value = address.toLowerCase();
  return kind === 6 && (value === '::1' || value === '::' || value.startsWith('fc') || value.startsWith('fd') || /^fe[89ab]/.test(value) || value.startsWith('::ffff:127.') || value.startsWith('::ffff:10.'));
}
async function resolvePublicHttps(url: URL) {
  if (url.protocol !== 'https:' || url.username || url.password || url.port && url.port !== '443' || !url.hostname) throw new Error('Enter a public HTTPS job posting URL.');
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || isIP(host) && privateAddress(host)) throw new Error('That URL is not a public job posting.');
  const addresses = await lookup(host, { all: true, verbatim: true });
  if (!addresses.length || addresses.some((item) => privateAddress(item.address))) throw new Error('That job posting host is not publicly routable.');
  return addresses[0];
}
function requestPinned(url: URL, pin: { address: string; family: number }) {
  return new Promise<{ status: number; location: string | null; contentType: string; body: string }>((resolve, reject) => {
    const request = https.request({ hostname: url.hostname, servername: url.hostname, port: 443, path: `${url.pathname}${url.search}`, method: 'GET', headers: { Accept: 'text/html,application/xhtml+xml', 'User-Agent': 'MeridianJobLinkImporter/1.0' }, timeout: 8_000, lookup: (_host, _options, callback) => callback(null, pin.address, pin.family) }, (response) => {
      if ([301,302,303,307,308].includes(response.statusCode ?? 0)) { response.resume(); return resolve({ status: response.statusCode ?? 0, location: response.headers.location ? String(response.headers.location) : null, contentType: '', body: '' }); }
      if (!(response.statusCode && response.statusCode >= 200 && response.statusCode < 300) || !/(text\/html|application\/xhtml\+xml)/i.test(String(response.headers['content-type'] ?? ''))) { response.resume(); return reject(new Error('This posting could not be imported. Paste the job description instead.')); }
      const chunks: Buffer[] = []; let length = 0;
      response.on('data', (chunk: Buffer) => { length += chunk.byteLength; if (length > 2_000_000) { request.destroy(new Error('The job posting is too large to import. Paste the job description instead.')); return; } chunks.push(chunk); });
      response.on('end', () => resolve({ status: response.statusCode ?? 200, location: null, contentType: String(response.headers['content-type'] ?? ''), body: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error('Job posting import timed out. Paste the job description instead.')));
    request.on('error', reject);
    request.end();
  });
}
async function fetchPublicHtml(start: URL) {
  let url = start;
  for (let hop = 0; hop < 4; hop++) {
    const pin = await resolvePublicHttps(url);
    const response = await requestPinned(url, pin);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const next = response.location;
      if (!next) throw new Error('The job site returned an invalid redirect.');
      url = new URL(next, url);
      continue;
    }
    if (!response.body) throw new Error('The job posting returned no content.');
    return { html: response.body, url: url.toString() };
  }
  throw new Error('The job posting redirected too many times. Paste the job description instead.');
}
function decodeHtml(value: string) { return value.replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&#(\d+);/g, (_all, n: string) => String.fromCharCode(Number(n))); }
function meta(html: string, name: string) {
  const tag = html.match(new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]+content=["']([^"']*)["']`, 'i')) ?? html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:name|property)=["']${name}["']`, 'i'));
  return decodeHtml(tag?.[1] ?? '');
}

phase2Router.get('/public/share/:token', async (req, res, next) => {
  try {
    const link = await prisma.sharedResumeLink.findUnique({ where: { token: String(req.params.token) }, include: { analysis: { include: { asset: true } } } });
    if (!link || !link.isActive || link.expiresAt && link.expiresAt <= new Date() || !link.analysis.asset) return res.status(404).json({ error: 'This resume link is unavailable or has expired.' });
    await prisma.sharedResumeLink.update({ where: { id: link.id }, data: { viewCount: { increment: 1 }, lastViewedAt: new Date() } });
    return res.json({ resumeName: link.analysis.asset.originalName, company: link.analysis.company, roleTitle: link.analysis.jobTitle, overallScore: link.analysis.overallScore, matchScore: link.analysis.matchScore, downloadUrl: `/api/phase2/public/share/${encodeURIComponent(link.token)}/download` });
  } catch (error) { next(error); }
});
phase2Router.get('/public/share/:token/download', async (req, res, next) => {
  try {
    const link = await prisma.sharedResumeLink.findUnique({ where: { token: String(req.params.token) }, include: { analysis: { include: { asset: true } } } });
    if (!link || !link.isActive || link.expiresAt && link.expiresAt <= new Date() || !link.analysis.asset) return res.status(404).json({ error: 'This resume link is unavailable or has expired.' });
    const asset = link.analysis.asset;
    await prisma.sharedResumeLink.update({ where: { id: link.id }, data: { downloadCount: { increment: 1 }, lastViewedAt: new Date() } });
    const isText = Boolean(asset.correctedKey);
    const file = safeFile(asset.correctedKey ?? asset.storageKey);
    res.setHeader('Content-Type', isText ? 'text/plain; charset=utf-8' : asset.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${(isText ? asset.originalName.replace(/\.[^.]+$/, '.txt') : asset.originalName).replace(/["\r\n]/g, '')}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(await readFile(file));
  } catch (error) { next(error); }
});

phase2Router.get('/features', requireSession, async (_req, res, next) => {
  try { const settings = await getPlatformSettings(); return res.json({ flags: settings.featureFlags, maintenanceMode: settings.maintenanceMode }); }
  catch (error) { next(error); }
});

phase2Router.get('/applications', requireSession, gate('applicationTracker'), async (req, res, next) => {
  try { const applications = await prisma.jobApplication.findMany({ where: { userId: userIdOf(req as SessionRequest) }, include: { analysis: { select: { overallScore: true, matchScore: true, asset: { select: { originalName: true } } } } }, orderBy: { updatedAt: 'desc' }, take: 200 }); return res.json({ applications }); }
  catch (error) { next(error); }
});
phase2Router.post('/applications', requireSession, gate('applicationTracker'), async (req, res, next) => {
  try {
    const input = z.object({ company: z.string().trim().min(1).max(160), roleTitle: z.string().trim().min(1).max(160), analysisId: z.string().optional(), stage: z.enum(['SAVED','APPLIED','ASSESSMENT','INTERVIEW','OFFER','REJECTED']).default('SAVED'), applicationUrl: z.string().url().max(1000).optional().or(z.literal('')), appliedAt: z.string().datetime().optional(), followUpAt: z.string().datetime().optional(), recruiterNote: z.string().max(3000).optional() }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Enter a company and role, then review the optional tracker details.' });
    const userId = userIdOf(req as SessionRequest);
    if (input.data.analysisId && !await prisma.analysis.findFirst({ where: { id: input.data.analysisId, userId }, select: { id: true } })) return res.status(404).json({ error: 'The selected resume analysis was not found.' });
    const application = await prisma.jobApplication.create({ data: { ...input.data, applicationUrl: input.data.applicationUrl || null, appliedAt: input.data.appliedAt ? new Date(input.data.appliedAt) : null, followUpAt: input.data.followUpAt ? new Date(input.data.followUpAt) : null, analysisId: input.data.analysisId || null, userId } });
    return res.status(201).json({ application });
  } catch (error) { next(error); }
});
phase2Router.patch('/applications/:id', requireSession, gate('applicationTracker'), async (req, res, next) => {
  try {
    const input = z.object({ company: z.string().trim().min(1).max(160).optional(), roleTitle: z.string().trim().min(1).max(160).optional(), stage: z.enum(['SAVED','APPLIED','ASSESSMENT','INTERVIEW','OFFER','REJECTED']).optional(), applicationUrl: z.string().url().max(1000).nullable().optional(), followUpAt: z.string().datetime().nullable().optional(), recruiterNote: z.string().max(3000).nullable().optional() }).safeParse(req.body);
    if (!input.success || !Object.keys(input.data).length) return res.status(400).json({ error: 'No valid application updates were provided.' });
    const id = String(req.params.id); const userId = userIdOf(req as SessionRequest);
    const exists = await prisma.jobApplication.findFirst({ where: { id, userId }, select: { id: true } }); if (!exists) return res.status(404).json({ error: 'Application not found.' });
    const application = await prisma.jobApplication.update({ where: { id }, data: { ...input.data, followUpAt: input.data.followUpAt === undefined ? undefined : input.data.followUpAt ? new Date(input.data.followUpAt) : null } });
    return res.json({ application });
  } catch (error) { next(error); }
});
phase2Router.delete('/applications/:id', requireSession, gate('applicationTracker'), async (req, res, next) => {
  try { await prisma.jobApplication.deleteMany({ where: { id: String(req.params.id), userId: userIdOf(req as SessionRequest) } }); return res.json({ ok: true }); }
  catch (error) { next(error); }
});

phase2Router.get('/tickets', requireSession, gate('supportTickets'), async (req, res, next) => {
  try { const tickets = await prisma.supportTicket.findMany({ where: { userId: userIdOf(req as SessionRequest) }, include: { messages: { orderBy: { createdAt: 'asc' } } }, orderBy: { updatedAt: 'desc' }, take: 100 }); return res.json({ tickets: tickets.map(({ staffNotes: _private, ...ticket }) => ticket) }); }
  catch (error) { next(error); }
});
phase2Router.post('/tickets', requireSession, gate('supportTickets'), async (req, res, next) => {
  try {
    const input = z.object({ category: z.enum(['PAYMENT_PENDING','AI_FAULT','ACCOUNT_APPEAL','GENERAL']), title: z.string().trim().min(3).max(180), message: z.string().trim().min(8).max(5000), scanId: z.string().optional(), txnId: z.string().regex(/^\d{10,18}$/).optional() }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Choose a category and enter a short description.' });
    const userId = userIdOf(req as SessionRequest);
    if (input.data.scanId && !await prisma.analysis.findFirst({ where: { id: input.data.scanId, userId }, select: { id: true } })) return res.status(404).json({ error: 'The selected scan was not found.' });
    if (input.data.txnId && !await prisma.payment.findFirst({ where: { clientTxnId: input.data.txnId, userId }, select: { id: true } })) return res.status(404).json({ error: 'The selected payment was not found.' });
    const ticket = await prisma.supportTicket.create({ data: { userId, category: input.data.category, title: input.data.title, scanId: input.data.scanId, txnId: input.data.txnId, messages: { create: { authorId: userId, body: input.data.message } } }, include: { messages: true } });
    return res.status(201).json({ ticket });
  } catch (error) { next(error); }
});
phase2Router.post('/tickets/:id/messages', requireSession, gate('supportTickets'), async (req, res, next) => {
  try {
    const input = z.object({ message: z.string().trim().min(1).max(5000) }).safeParse(req.body); if (!input.success) return res.status(400).json({ error: 'Enter a message.' });
    const userId = userIdOf(req as SessionRequest); const ticket = await prisma.supportTicket.findFirst({ where: { id: String(req.params.id), userId }, select: { id: true, status: true } });
    if (!ticket) return res.status(404).json({ error: 'Support ticket not found.' });
    const message = await prisma.ticketMessage.create({ data: { ticketId: ticket.id, authorId: userId, body: input.data.message } });
    await prisma.supportTicket.update({ where: { id: ticket.id }, data: { status: ticket.status === 'RESOLVED' ? 'OPEN' : ticket.status } });
    return res.status(201).json({ message });
  } catch (error) { next(error); }
});

phase2Router.get('/privacy', requireSession, gate('privacyControls'), async (req, res, next) => {
  try { const settings = await prisma.userPrivacySettings.upsert({ where: { userId: userIdOf(req as SessionRequest) }, create: { userId: userIdOf(req as SessionRequest), retentionDays: 30 }, update: {} }); return res.json({ retentionDays: settings.retentionDays }); }
  catch (error) { next(error); }
});
phase2Router.put('/privacy', requireSession, gate('privacyControls'), async (req, res, next) => {
  try {
    const input = z.object({ retentionDays: z.union([z.literal(1), z.literal(7), z.literal(30), z.null()]) }).safeParse(req.body); if (!input.success) return res.status(400).json({ error: 'Choose 24 hours, 7 days, 30 days, or keep until deleted.' });
    const settings = await prisma.userPrivacySettings.upsert({ where: { userId: userIdOf(req as SessionRequest) }, create: { userId: userIdOf(req as SessionRequest), retentionDays: input.data.retentionDays }, update: { retentionDays: input.data.retentionDays } });
    return res.json({ retentionDays: settings.retentionDays });
  } catch (error) { next(error); }
});
phase2Router.get('/privacy/export', requireSession, gate('privacyControls'), async (req, res, next) => {
  try {
    const userId = userIdOf(req as SessionRequest);
    const [user, analyses, assets, payments, applications, tickets, privacy] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { id: true, fullName: true, email: true, phone: true, street: true, city: true, state: true, postalCode: true, currentRole: true, targetIndustry: true, experienceYears: true, createdAt: true } }),
      prisma.analysis.findMany({ where: { userId }, orderBy: { createdAt: 'desc' } }), prisma.resumeAsset.findMany({ where: { userId }, select: { id: true, originalName: true, mimeType: true, sizeBytes: true, createdAt: true } }),
      prisma.payment.findMany({ where: { userId }, select: { clientTxnId: true, sabpaisaTxnId: true, baseAmountPaise: true, discountPaise: true, paidAmountPaise: true, status: true, createdAt: true } }),
      prisma.jobApplication.findMany({ where: { userId } }), prisma.supportTicket.findMany({ where: { userId }, include: { messages: true } }), prisma.userPrivacySettings.findUnique({ where: { userId } }),
    ]);
    res.setHeader('Content-Type', 'application/json'); res.setHeader('Content-Disposition', 'attachment; filename="meridian-personal-data.json"');
    return res.json({ exportedAt: new Date().toISOString(), user, analyses, assets, payments, applications, tickets, privacy });
  } catch (error) { next(error); }
});
phase2Router.get('/billing-profile', requireSession, gate('billingVault'), async (req, res, next) => {
  try { const profile = await prisma.billingProfile.findUnique({ where: { userId: userIdOf(req as SessionRequest) } }); return res.json({ profile }); } catch (error) { next(error); }
});
phase2Router.put('/billing-profile', requireSession, gate('billingVault'), async (req, res, next) => {
  try {
    const input = z.object({ billingName: z.string().trim().min(2).max(160), billingAddress: z.string().trim().min(8).max(800), gstin: z.string().trim().toUpperCase().regex(/^[0-9A-Z]{15}$/).optional().or(z.literal('')) }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Enter a billing name and full billing address. GSTIN is optional and must contain 15 characters.' });
    const userId = userIdOf(req as SessionRequest); const profile = await prisma.billingProfile.upsert({ where: { userId }, create: { userId, billingName: input.data.billingName, billingAddress: input.data.billingAddress, gstin: input.data.gstin || null }, update: { billingName: input.data.billingName, billingAddress: input.data.billingAddress, gstin: input.data.gstin || null } });
    return res.json({ profile });
  } catch (error) { next(error); }
});
phase2Router.delete('/privacy/resumes', requireSession, gate('privacyControls'), async (req, res, next) => {
  try {
    const userId = userIdOf(req as SessionRequest); const assets = await prisma.resumeAsset.findMany({ where: { userId }, select: { storageKey: true, correctedKey: true } });
    for (const asset of assets) for (const key of [asset.storageKey, asset.correctedKey].filter((item): item is string => Boolean(item))) { try { await unlink(safeFile(key)); } catch { /* Missing file bytes do not block record removal. */ } }
    const deleted = await prisma.resumeAsset.deleteMany({ where: { userId } });
    return res.json({ deletedAssets: deleted.count, message: 'Uploaded CV files were deleted. Payment and invoice records were kept.' });
  } catch (error) { next(error); }
});

phase2Router.get('/shares', requireSession, gate('shareLinks'), async (req, res, next) => {
  try { const links = await prisma.sharedResumeLink.findMany({ where: { userId: userIdOf(req as SessionRequest) }, include: { analysis: { include: { asset: { select: { originalName: true } } } } }, orderBy: { createdAt: 'desc' } }); return res.json({ links }); }
  catch (error) { next(error); }
});
phase2Router.post('/shares', requireSession, gate('shareLinks'), async (req, res, next) => {
  try {
    const input = z.object({ analysisId: z.string().min(1), expiresInDays: z.union([z.literal(7), z.literal(30), z.null()]).default(7) }).safeParse(req.body); if (!input.success) return res.status(400).json({ error: 'Select a resume and link expiry.' });
    const userId = userIdOf(req as SessionRequest); const report = await prisma.analysis.findFirst({ where: { id: input.data.analysisId, userId }, select: { id: true, assetId: true } });
    if (!report?.assetId) return res.status(404).json({ error: 'The selected resume was not found.' });
    const token = randomBytes(24).toString('base64url'); const link = await prisma.sharedResumeLink.create({ data: { token, userId, analysisId: report.id, expiresAt: input.data.expiresInDays ? new Date(Date.now() + input.data.expiresInDays * 86400_000) : null } });
    const origin = (process.env.PUBLIC_APP_URL ?? process.env.CLIENT_ORIGIN ?? `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    return res.status(201).json({ link, url: `${origin}/share/${token}` });
  } catch (error) { next(error); }
});
phase2Router.patch('/shares/:id/revoke', requireSession, gate('shareLinks'), async (req, res, next) => {
  try { const result = await prisma.sharedResumeLink.updateMany({ where: { id: String(req.params.id), userId: userIdOf(req as SessionRequest) }, data: { isActive: false } }); return result.count ? res.json({ ok: true }) : res.status(404).json({ error: 'Share link not found.' }); }
  catch (error) { next(error); }
});

phase2Router.get('/roadmap', requireSession, gate('skillRoadmap'), async (req, res, next) => {
  try {
    const userId = userIdOf(req as SessionRequest); let progress = await prisma.roadmapProgress.findUnique({ where: { userId } });
    if (!progress) {
      const reports = await prisma.analysis.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 8, select: { result: true } });
      const gaps = [...new Set(reports.flatMap((r) => ((r.result as { keywords?: { missing?: string[] } }).keywords?.missing ?? [])))].slice(0, 12);
      const tasks = (gaps.length ? gaps : ['Resume keyword strategy', 'Quantified impact statements', 'Role-specific project depth', 'Interview storytelling']).map((skill, i) => ({ id: `${i + 1}`, week: Math.floor(i / 3) + 1, title: `Build evidence in ${skill}`, detail: `Study the role requirements for ${skill}, then build a small project or practice example you can explain truthfully.`, done: false }));
      progress = await prisma.roadmapProgress.create({ data: { userId, tasks } });
    }
    return res.json({ tasks: progress.tasks, updatedAt: progress.updatedAt });
  } catch (error) { next(error); }
});
phase2Router.put('/roadmap', requireSession, gate('skillRoadmap'), async (req, res, next) => {
  try {
    const tasks = z.array(z.object({ id: z.string().max(30), week: z.number().int().min(1).max(4), title: z.string().max(200), detail: z.string().max(1000), done: z.boolean() })).max(24).safeParse(req.body?.tasks);
    if (!tasks.success) return res.status(400).json({ error: 'The roadmap update was not valid.' });
    const userId = userIdOf(req as SessionRequest); const progress = await prisma.roadmapProgress.upsert({ where: { userId }, create: { userId, tasks: tasks.data }, update: { tasks: tasks.data } }); return res.json({ tasks: progress.tasks, updatedAt: progress.updatedAt });
  } catch (error) { next(error); }
});

phase2Router.post('/multi-jd', requireSession, gate('multiJd'), rateLimit({ namespace: 'phase2-multi-jd', windowMs: 24 * 60 * 60 * 1000, max: 8 }), async (req, res, next) => {
  try {
    const input = z.object({ analysisId: z.string().min(1), jobs: z.array(z.object({ company: z.string().max(120).default(''), role: z.string().max(140).default(''), description: z.string().trim().min(80).max(12000) })).min(3).max(5) }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Select a saved CV and provide 3 to 5 job descriptions (at least 80 characters each).' });
    const source = await readResume(input.data.analysisId, userIdOf(req as SessionRequest)); if (!source) return res.status(404).json({ error: 'Saved resume not found.' });
    const key = createHash('sha256').update(source.text + JSON.stringify(input.data.jobs)).digest('hex');
    const globalThisWithCache = globalThis as typeof globalThis & { __meridianMultiJd?: Map<string, { at: number; data: unknown }> };
    globalThisWithCache.__meridianMultiJd ??= new Map(); const cache = globalThisWithCache.__meridianMultiJd; const cached = cache.get(key);
    if (cached && Date.now() - cached.at < 24 * 60 * 60 * 1000) return res.json({ ...cached.data as object, cacheHit: true });
    const quota = await canUseDailyAiTool(userIdOf(req as SessionRequest)); if (!quota.allowed) return res.status(429).json({ error: `Your daily AI career-tool limit (${quota.limit}) has been reached. Try again tomorrow.` });
    const raw = await generateCareerText(`Compare this one resume against each supplied job description independently. Return only JSON with shape {"results":[{"company":"","role":"","matchScore":0,"matchedKeywords":[],"missingKeywords":[],"topEdits":[]}],"sharedMissingKeywords":[],"crossJobEdits":[]} . Scores are 0-100. Include exactly one result per job. Edits must be supported by the candidate's real resume; do not invent facts or metrics. Keep lists concise.\nRESUME:\n${source.text.slice(0,22000)}\nJOBS JSON:\n${JSON.stringify(input.data.jobs)}`);
    await recordAiToolUsage(userIdOf(req as SessionRequest), 'MULTI_JD');
    let data: unknown; try { data = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, '').trim()); } catch { throw new Error('The AI returned an unreadable comparison. Please retry.'); }
    cache.set(key, { at: Date.now(), data }); if (cache.size > 300) cache.delete(cache.keys().next().value as string);
    return res.json({ ...(data as object), cacheHit: false });
  } catch (error) { next(error); }
});

phase2Router.post('/jd-import', requireSession, gate('multiJd'), rateLimit({ namespace: 'phase2-jd-import', windowMs: 60_000, max: 8 }), async (req, res) => {
  try {
    const input = z.object({ url: z.string().url().max(2000) }).safeParse(req.body); if (!input.success) return res.status(400).json({ error: 'Enter a valid public job posting URL.' });
    const { html, url } = await fetchPublicHtml(new URL(input.data.url));
    const visible = decodeHtml(html.replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')).slice(0, 30000);
    const title = decodeHtml((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').replace(/<[^>]+>/g, '').trim()).slice(0, 160);
    const company = meta(html, 'og:site_name') || meta(html, 'twitter:site');
    const description = meta(html, 'description') || visible.slice(0, 14000);
    if (description.length < 80) return res.status(422).json({ error: 'This site did not expose enough job detail. Paste the description manually.' });
    return res.json({ url, title, company, description, imported: true });
  } catch (error) { return res.status(422).json({ error: error instanceof Error ? `${error.message} Paste the job description instead.` : 'Could not import this posting. Paste the job description instead.' }); }
});

phase2Router.post('/profile-audit', requireSession, gate('profileToolkit'), rateLimit({ namespace: 'phase2-profile-audit', windowMs: 60_000, max: 5 }), async (req, res, next) => {
  try {
    const input = z.object({ analysisId: z.string().min(1), headline: z.string().max(1000).default(''), about: z.string().max(8000).default(''), githubUrl: z.string().url().max(1000).optional().or(z.literal('')) }).safeParse(req.body); if (!input.success) return res.status(400).json({ error: 'Enter your LinkedIn headline or About text.' });
    const source = await readResume(input.data.analysisId, userIdOf(req as SessionRequest)); if (!source) return res.status(404).json({ error: 'Saved resume not found.' });
    const key = createHash('sha256').update(`${source.text}\0${input.data.headline}\0${input.data.about}\0${input.data.githubUrl ?? ''}`).digest('hex');
    const cacheHost = globalThis as typeof globalThis & { __meridianProfileAuditCache?: Map<string, { at: number; result: string }> };
    cacheHost.__meridianProfileAuditCache ??= new Map(); const profileCache = cacheHost.__meridianProfileAuditCache; const cached = profileCache.get(key);
    if (cached && Date.now() - cached.at < 24 * 60 * 60 * 1000) return res.json({ result: cached.result, cacheHit: true });
    const quota = await canUseDailyAiTool(userIdOf(req as SessionRequest)); if (!quota.allowed) return res.status(429).json({ error: `Your daily AI career-tool limit (${quota.limit}) has been reached. Try again tomorrow.` });
    const result = await generateCareerText(`Review this LinkedIn profile against the resume. Return concise sections titled Consistency checks, Missing skills, Suggested headline, Suggested About. Flag only clear title/date discrepancies and do not claim unseen profile URL content. Do not invent facts, metrics, or qualifications.\nLINKEDIN HEADLINE:\n${input.data.headline}\nABOUT:\n${input.data.about}\nGITHUB URL (not fetched): ${input.data.githubUrl ?? 'none'}\nRESUME:\n${source.text.slice(0,16000)}`);
    profileCache.set(key, { at: Date.now(), result }); if (profileCache.size > 300) profileCache.delete(profileCache.keys().next().value as string);
    await recordAiToolUsage(userIdOf(req as SessionRequest), 'PROFILE_AUDIT');
    return res.json({ result });
  } catch (error) { next(error); }
});
phase2Router.post('/outreach', requireSession, gate('profileToolkit'), rateLimit({ namespace: 'phase2-outreach', windowMs: 60_000, max: 8 }), async (req, res, next) => {
  try {
    const input = z.object({ analysisId: z.string().min(1), kind: z.enum(['LINKEDIN_NOTE','HIRING_EMAIL','REFERRAL_REQUEST']), recipient: z.string().max(120).default(''), tone: z.enum(['DIRECT','WARM','FORMAL']).default('WARM') }).safeParse(req.body); if (!input.success) return res.status(400).json({ error: 'Choose an outreach format.' });
    const source = await readResume(input.data.analysisId, userIdOf(req as SessionRequest)); if (!source) return res.status(404).json({ error: 'Saved resume not found.' });
    const quota = await canUseDailyAiTool(userIdOf(req as SessionRequest)); if (!quota.allowed) return res.status(429).json({ error: `Your daily AI career-tool limit (${quota.limit}) has been reached. Try again tomorrow.` });
    const text = await generateCareerText(`Write one concise ${input.data.kind} in a ${input.data.tone.toLowerCase()} tone for ${input.data.recipient || 'a recruiter'}. Use only facts in the resume and saved job description. Do not imply a referral or relationship that is not stated. Return only the message.\nROLE: ${source.analysis.jobTitle ?? ''}\nCOMPANY: ${source.analysis.company ?? ''}\nJOB DESCRIPTION: ${(source.analysis.jobDescription ?? '').slice(0,5000)}\nRESUME: ${source.text.slice(0,10000)}`);
    await recordAiToolUsage(userIdOf(req as SessionRequest), 'OUTREACH');
    return res.json({ text });
  } catch (error) { next(error); }
});

phase2Router.get('/referrals', requireSession, gate('referrals'), async (req, res, next) => {
  try { const userId = userIdOf(req as SessionRequest); let user = await prisma.user.findUnique({ where: { id: userId }, select: { referralCode: true } }); if (!user) return res.status(404).json({ error: 'Account not found.' }); const code = user.referralCode ?? randomBytes(5).toString('hex').toUpperCase(); if (!user.referralCode) user = await prisma.user.update({ where: { id: userId }, data: { referralCode: code }, select: { referralCode: true } }); const events = await prisma.referralEvent.findMany({ where: { referrerId: userId }, orderBy: { createdAt: 'desc' } }); return res.json({ code: user.referralCode ?? code, events }); }
  catch (error) { next(error); }
});

phase2Router.get('/notifications', requireSession, gate('campaigns'), async (req, res, next) => {
  try { const userId = userIdOf(req as SessionRequest); const [items, unread] = await Promise.all([prisma.notification.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 30 }), prisma.notification.count({ where: { userId, readAt: null } })]); return res.json({ items, unread }); }
  catch (error) { next(error); }
});
phase2Router.patch('/notifications/read-all', requireSession, gate('campaigns'), async (req, res, next) => {
  try { const result = await prisma.notification.updateMany({ where: { userId: userIdOf(req as SessionRequest), readAt: null }, data: { readAt: new Date() } }); return res.json({ updated: result.count }); }
  catch (error) { next(error); }
});
phase2Router.patch('/notifications/:id/read', requireSession, gate('campaigns'), async (req, res, next) => {
  try { const result = await prisma.notification.updateMany({ where: { id: String(req.params.id), userId: userIdOf(req as SessionRequest) }, data: { readAt: new Date() } }); if (!result.count) return res.status(404).json({ error: 'Notification not found.' }); return res.json({ ok: true }); }
  catch (error) { next(error); }
});

phase2Router.get('/announcement', async (_req, res, next) => {
  try { const settings = await getPlatformSettings(); const now = new Date(); if (settings.maintenanceMode) return res.json({ maintenanceMode: true, announcement: null }); const announcement = await prisma.announcementBanner.findFirst({ where: { active: true, AND: [{ OR: [{ startsAt: null }, { startsAt: { lte: now } }] }, { OR: [{ endsAt: null }, { endsAt: { gt: now } }] }] }, orderBy: { createdAt: 'desc' } }); return res.json({ maintenanceMode: false, announcement }); }
  catch (error) { next(error); }
});
