import { Router } from 'express';
import multer from 'multer';
import mammoth from 'mammoth';
import pdfParse from 'pdf-parse';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import PDFDocument from 'pdfkit';
import { Document, HeadingLevel, Packer, Paragraph } from 'docx';
import { z } from 'zod';
import { prisma } from '../index.js';
import { requireSession, type SessionRequest } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { analyzeResume, generateCareerText, rewriteResume } from '../services/ai.js';
import { sha256 } from '../services/crypto.js';
import { hasMongoDatabaseUrl, mongoSetupMessage } from '../services/databaseConfig.js';
import { isLocalDemoEnabled } from '../services/localDemo.js';
import { runtimeTelemetry } from '../services/telemetry.js';
import { blocklistReason } from '../services/blocklist.js';
import { canUseDailyAiTool, recordAiToolUsage } from '../services/aiUsageLimit.js';

export const analysisRouter = Router();
analysisRouter.use(async (req, res, next) => {
  if (!isLocalDemoEnabled() && hasMongoDatabaseUrl()) return next();
  await requireSession(req as SessionRequest, res, () => undefined);
  if (res.headersSent) return;
  if (isLocalDemoEnabled() && req.method === 'GET' && req.path === '/history') return next();
  return res.status(503).json({ error: isLocalDemoEnabled() ? 'Resume scans and saved changes need a connected MongoDB Atlas database. The demo workspace is read-only.' : mongoSetupMessage });
});
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 }, fileFilter: (_req, file, callback) => {
  const allowed = ['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'];
  callback(null, allowed.includes(file.mimetype));
} });

async function extractText(buffer: Buffer, mimeType: string) {
  runtimeTelemetry.parserAttempts++;
  try {
    if (mimeType === 'application/pdf') {
      const result = await pdfParse(buffer);
      return result.text;
    }
    const result = await mammoth.extractRawText({ buffer });
    return result.value;
  } catch (error) { runtimeTelemetry.parserFailures++; throw error; }
}

analysisRouter.post('/', rateLimit({ namespace: 'resume-analysis', windowMs: 5 * 60 * 1000, max: 12 }), requireSession, upload.single('resume'), async (req, res, next) => {
  try {
    const userId = (req as SessionRequest).sessionUser!.id;
    if (await blocklistReason({ ip: req.ip })) return res.status(403).json({ error: 'Resume analysis is unavailable for this network. Contact support if you need help.' });
    const file = req.file;
    if (!file) return res.status(400).json({ error: 'Choose a PDF or DOCX resume to continue.' });
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { scanCredits: true } });
    if (!user || user.scanCredits <= 0) return res.status(402).json({ error: 'Your analysis credits are used. Add an analysis credit to continue.' });
    const resumeText = await extractText(file.buffer, file.mimetype);
    if (resumeText.trim().length < 50) return res.status(422).json({ error: 'We could not read enough text from this file. Try a text-based PDF or DOCX.' });
    const resumeHash = sha256(file.buffer);
    const root = path.resolve(process.env.UPLOAD_DIR ?? './storage/uploads');
    await mkdir(root, { recursive: true });
    const storageKey = `${userId}/${resumeHash}-${Date.now()}${file.mimetype === 'application/pdf' ? '.pdf' : '.docx'}`;
    const destination = path.resolve(root, storageKey);
    if (!destination.startsWith(root + path.sep)) return res.status(400).json({ error: 'Invalid upload path.' });
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, file.buffer, { flag: 'wx', mode: 0o600 });
    const asset = await prisma.resumeAsset.create({ data: { userId, originalName: path.basename(file.originalname).slice(0, 240), storageKey, mimeType: file.mimetype, sizeBytes: file.size, sha256: resumeHash } });
    const jobDescription = String(req.body.jobDescription ?? '').slice(0, 18_000);
    const company = String(req.body.company ?? '').slice(0, 120);
    const jobTitle = String(req.body.jobTitle ?? '').slice(0, 120);
    const activePrompt = await prisma.promptVersion.findFirst({ where: { isActive: true }, orderBy: { version: 'desc' } });
    const ai = await analyzeResume({ resumeText, jobDescription, company, jobTitle,
      ...(activePrompt ? { evaluationPrompt: activePrompt.promptText, strictness: activePrompt.strictness, rubricWeights: activePrompt.rubricWeights as Record<string, number> } : {}),
    });
    const report = await prisma.$transaction(async (tx) => {
      const debit = await tx.user.updateMany({ where: { id: userId, scanCredits: { gt: 0 } }, data: { scanCredits: { decrement: 1 } } });
      if (!debit.count) return null;
      return tx.analysis.create({ data: {
        userId, assetId: asset.id, company: company || null, jobTitle: jobTitle || null, jobDescription: jobDescription || null,
        overallScore: ai.result.overallScore, matchScore: ai.result.matchScore, result: { ...ai.result, aiComparison: ai.comparison },
        cacheKey: ai.cacheKey, provider: ai.provider === 'GROK' ? 'GROK' : 'GEMINI', model: ai.model,
      } });
    });
    if (!report) return res.status(402).json({ error: 'Your analysis credits are used. Add an analysis credit to continue.' });
    void prisma.userEvent.create({ data: { userId, kind: 'CV_UPLOADED', metadata: { analysisId: report.id } } }).catch(() => undefined);
    return res.status(201).json({ id: report.id, assetId: asset.id, resumeName: asset.originalName, plainText: resumeText.slice(0, 40_000), ...ai.result, aiComparison: ai.comparison, cacheHit: ai.cacheHit, provider: ai.provider, model: ai.model, createdAt: report.createdAt });
  } catch (error) { next(error); }
});

analysisRouter.get('/history', requireSession, async (req, res, next) => {
  try {
    if (isLocalDemoEnabled()) return res.json({ items: [] });
    const userId = (req as SessionRequest).sessionUser!.id;
    const items = await prisma.analysis.findMany({ where: { userId }, include: { asset: { select: { originalName: true } } }, orderBy: { createdAt: 'desc' }, take: 100 });
    return res.json({ items: items.map((item) => ({ id: item.id, assetId: item.assetId ?? '', resume: item.asset?.originalName ?? 'Resume', company: item.company, jobTitle: item.jobTitle, overallScore: item.overallScore, matchScore: item.matchScore, createdAt: item.createdAt, result: item.result })) });
  } catch (error) { next(error); }
});

analysisRouter.get('/plain-text/:analysisId', requireSession, async (req, res, next) => {
  try {
    const flags = (await prisma.platformSettings.findUnique({ where: { id: 'default' }, select: { featureFlags: true } }))?.featureFlags as Record<string, boolean> | undefined;
    if (flags?.plainTextXray === false) return res.status(404).json({ error: 'The ATS text X-ray is temporarily unavailable.' });
    const userId = (req as SessionRequest).sessionUser!.id;
    const analysis = await prisma.analysis.findFirst({ where: { id: String(req.params.analysisId), userId }, include: { asset: true } });
    if (!analysis?.asset) return res.status(404).json({ error: 'Resume text is unavailable for this analysis.' });
    const root = path.resolve(process.env.UPLOAD_DIR ?? './storage/uploads');
    const key = analysis.asset.correctedKey ?? analysis.asset.storageKey;
    const filePath = path.resolve(root, key);
    if (!filePath.startsWith(root + path.sep)) return res.status(400).json({ error: 'Invalid resume path.' });
    const plainText = analysis.asset.correctedKey ? await readFile(filePath, 'utf8') : await extractText(await readFile(filePath), analysis.asset.mimeType);
    return res.json({ plainText: plainText.slice(0, 40_000) });
  } catch (error) { next(error); }
});

analysisRouter.post('/:analysisId/viewed', requireSession, async (req, res, next) => {
  try {
    const userId = (req as SessionRequest).sessionUser!.id;
    const report = await prisma.analysis.findFirst({ where: { id: String(req.params.analysisId), userId }, select: { id: true } });
    if (!report) return res.status(404).json({ error: 'Saved analysis not found.' });
    await prisma.userEvent.create({ data: { userId, kind: 'SCORE_VIEWED', metadata: { analysisId: report.id } } });
    return res.json({ ok: true });
  } catch (error) { next(error); }
});

analysisRouter.post('/rewrite', requireSession, async (req, res, next) => {
  try {
    const userId = (req as SessionRequest).sessionUser!.id;
    const analysisId = String(req.body?.analysisId ?? '');
    if (!analysisId) return res.status(400).json({ error: 'Select a saved analysis to improve.' });
    const analysis = await prisma.analysis.findFirst({ where: { id: analysisId, userId }, include: { asset: true } });
    if (!analysis?.asset) return res.status(404).json({ error: 'The resume linked to this report could not be found.' });
    const root = path.resolve(process.env.UPLOAD_DIR ?? './storage/uploads');
    const sourcePath = path.resolve(root, analysis.asset.storageKey);
    if (!sourcePath.startsWith(root + path.sep)) return res.status(400).json({ error: 'Invalid resume path.' });
    const sourceText = await extractText(await readFile(sourcePath), analysis.asset.mimeType);
    const correctedText = await rewriteResume(sourceText, analysis.jobDescription ?? '');
    const correctedKey = `${userId}/${analysis.asset.sha256}-optimized-${Date.now()}.txt`;
    const correctedPath = path.resolve(root, correctedKey);
    if (!correctedPath.startsWith(root + path.sep)) return res.status(400).json({ error: 'Invalid export path.' });
    await writeFile(correctedPath, correctedText, { flag: 'wx', mode: 0o600 });
    await prisma.resumeAsset.update({ where: { id: analysis.asset.id }, data: { correctedKey } });
    return res.json({ correctedText, analysisId, correctedKey, message: 'Review this draft carefully before using it.' });
  } catch (error) { next(error); }
});

analysisRouter.post('/bullet-coach', requireSession, rateLimit({ namespace: 'truth-first-bullet-coach', windowMs: 60_000, max: 8 }), async (req, res, next) => {
  try {
    const flags = (await prisma.platformSettings.findUnique({ where: { id: 'default' }, select: { featureFlags: true } }))?.featureFlags as Record<string, boolean> | undefined;
    if (flags?.bulletCoach === false) return res.status(404).json({ error: 'The bullet coach is temporarily unavailable.' });
    const userId = (req as SessionRequest).sessionUser!.id;
    const input = z.object({ analysisId: z.string().min(1), bullet: z.string().trim().min(8).max(1200), userFact: z.string().trim().min(3).max(500) }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Add one real detail you can verify before rewriting this bullet.' });
    const analysis = await prisma.analysis.findFirst({ where: { id: input.data.analysisId, userId }, select: { jobTitle: true, jobDescription: true } });
    if (!analysis) return res.status(404).json({ error: 'Saved analysis not found.' });
    const quota = await canUseDailyAiTool(userId); if (!quota.allowed) return res.status(429).json({ error: `Your daily AI career-tool limit (${quota.limit}) has been reached. Try again tomorrow.` });
    const suggestion = await generateCareerText(`Rewrite this single resume bullet to be clearer and relevant to ${analysis.jobTitle ?? 'the target role'}. Use the candidate's supplied detail exactly and do not infer any other metric, action, skill, or result. Keep it one bullet. If the detail does not support a metric, do not add a metric.\nORIGINAL BULLET: ${input.data.bullet}\nCANDIDATE-VERIFIED DETAIL: ${input.data.userFact}\nJOB REQUIREMENTS: ${(analysis.jobDescription ?? '').slice(0, 2500)}\nReturn only the rewritten bullet.`);
    await recordAiToolUsage(userId, 'BULLET_COACH');
    return res.json({ suggestion: suggestion.trim().replace(/^[-•*]\s*/, '') });
  } catch (error) { next(error); }
});

analysisRouter.post('/draft', requireSession, async (req, res, next) => {
  try {
    const userId = (req as SessionRequest).sessionUser!.id;
    const input = z.object({ analysisId: z.string().min(1), draftText: z.string().trim().min(50).max(40_000) }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'The draft is empty or too long to save.' });
    const analysis = await prisma.analysis.findFirst({ where: { id: input.data.analysisId, userId }, include: { asset: true } });
    if (!analysis?.asset) return res.status(404).json({ error: 'Saved analysis not found.' });
    const root = path.resolve(process.env.UPLOAD_DIR ?? './storage/uploads');
    const correctedKey = `${userId}/${analysis.asset.sha256}-reviewed-${Date.now()}.txt`;
    const filePath = path.resolve(root, correctedKey);
    if (!filePath.startsWith(root + path.sep)) return res.status(400).json({ error: 'Invalid draft path.' });
    await writeFile(filePath, input.data.draftText, { flag: 'wx', mode: 0o600 });
    await prisma.resumeAsset.update({ where: { id: analysis.asset.id }, data: { correctedKey } });
    return res.json({ ok: true, correctedKey });
  } catch (error) { next(error); }
});

analysisRouter.get('/preview/:assetId', requireSession, async (req, res, next) => {
  try {
    const asset = await prisma.resumeAsset.findFirst({ where: { id: String(req.params.assetId), userId: (req as SessionRequest).sessionUser!.id } });
    if (!asset || asset.mimeType !== 'application/pdf') return res.status(404).json({ error: 'PDF preview is unavailable for this resume.' });
    const root = path.resolve(process.env.UPLOAD_DIR ?? './storage/uploads');
    const filePath = path.resolve(root, asset.storageKey);
    if (!filePath.startsWith(root + path.sep)) return res.status(400).json({ error: 'Invalid resume path.' });
    res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', 'inline'); res.setHeader('Cache-Control', 'private, no-store');
    return res.send(await readFile(filePath));
  } catch (error) { next(error); }
});

analysisRouter.get('/original/:assetId', requireSession, async (req, res, next) => {
  try {
    const asset = await prisma.resumeAsset.findFirst({ where: { id: String(req.params.assetId), userId: (req as SessionRequest).sessionUser!.id } });
    if (!asset) return res.status(404).json({ error: 'Resume not found.' });
    const root = path.resolve(process.env.UPLOAD_DIR ?? './storage/uploads');
    const filePath = path.resolve(root, asset.storageKey);
    if (!filePath.startsWith(root + path.sep)) return res.status(400).json({ error: 'Invalid resume path.' });
    res.setHeader('Content-Type', asset.mimeType); res.setHeader('Content-Disposition', `attachment; filename="${asset.originalName.replace(/["\r\n]/g, '')}"`); res.setHeader('Cache-Control', 'private, no-store');
    return res.send(await readFile(filePath));
  } catch (error) { next(error); }
});

analysisRouter.get('/export/:analysisId', requireSession, async (req, res, next) => {
  try {
    const format = String(req.query.format ?? 'docx').toLowerCase();
    if (!['pdf', 'docx', 'original'].includes(format)) return res.status(400).json({ error: 'Choose PDF, DOCX or original.' });
    const analysis = await prisma.analysis.findFirst({ where: { id: String(req.params.analysisId), userId: (req as SessionRequest).sessionUser!.id }, include: { asset: true } });
    if (!analysis?.asset) return res.status(404).json({ error: 'Saved analysis not found.' });
    const root = path.resolve(process.env.UPLOAD_DIR ?? './storage/uploads');
    if (format === 'original') {
      const originalPath = path.resolve(root, analysis.asset.storageKey);
      if (!originalPath.startsWith(root + path.sep)) return res.status(400).json({ error: 'Invalid resume path.' });
      res.setHeader('Content-Type', analysis.asset.mimeType); res.setHeader('Content-Disposition', `attachment; filename="original-${analysis.asset.originalName.replace(/["\r\n]/g, '')}"`); res.setHeader('Cache-Control', 'private, no-store');
      return res.send(await readFile(originalPath));
    }
    const textKey = analysis.asset.correctedKey;
    const textPath = textKey ? path.resolve(root, textKey) : path.resolve(root, analysis.asset.storageKey);
    if (!textPath.startsWith(root + path.sep)) return res.status(400).json({ error: 'Invalid export path.' });
    const resumeText = textKey ? await readFile(textPath, 'utf8') : await extractText(await readFile(textPath), analysis.asset.mimeType);
    const lines = resumeText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 500);
    const filename = `meridian-resume-${analysis.id.slice(-8)}`;
    if (format === 'docx') {
      const children = lines.map((line) => {
        const heading = line.length < 45 && /^[A-Z][A-Z\s/&-]+$/.test(line);
        return new Paragraph({ text: line.replace(/^[-•*]\s*/, ''), bullet: /^[-•*]\s*/.test(line) ? { level: 0 } : undefined, heading: heading ? HeadingLevel.HEADING_2 : undefined, spacing: { after: heading ? 170 : 80 } });
      });
      const buffer = await Packer.toBuffer(new Document({ sections: [{ properties: {}, children }] }));
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'); res.setHeader('Content-Disposition', `attachment; filename="${filename}.docx"`); res.setHeader('Cache-Control', 'private, no-store');
      return res.send(buffer);
    }
    const chunks: Buffer[] = [];
    const document = new PDFDocument({ size: 'LETTER', margins: { top: 55, right: 58, bottom: 55, left: 58 }, info: { Title: 'Meridian ATS Resume', Author: 'Meridian' } });
    document.on('data', (chunk: Buffer) => chunks.push(chunk));
    const ended = new Promise<Buffer>((resolve, reject) => { document.on('end', () => resolve(Buffer.concat(chunks))); document.on('error', reject); });
    for (const line of lines) {
      const heading = line.length < 45 && /^[A-Z][A-Z\s/&-]+$/.test(line);
      document.font(heading ? 'Helvetica-Bold' : 'Helvetica').fontSize(heading ? 11 : 9.5).fillColor(heading ? '#8b744b' : '#292d33').text(line, { paragraphGap: heading ? 6 : 3 });
    }
    document.end();
    const buffer = await ended;
    res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', `attachment; filename="${filename}.pdf"`); res.setHeader('Cache-Control', 'private, no-store');
    return res.send(buffer);
  } catch (error) { next(error); }
});

analysisRouter.post('/cover-letter', requireSession, async (req, res, next) => {
  try {
    const userId = (req as SessionRequest).sessionUser!.id;
    const analysisId = String(req.body?.analysisId ?? '');
    const analysis = await prisma.analysis.findFirst({ where: { id: analysisId, userId }, include: { asset: true } });
    if (!analysis?.asset) return res.status(404).json({ error: 'Saved analysis not found.' });
    const root = path.resolve(process.env.UPLOAD_DIR ?? './storage/uploads');
    const filePath = path.resolve(root, analysis.asset.storageKey);
    if (!filePath.startsWith(root + path.sep)) return res.status(400).json({ error: 'Invalid resume path.' });
    const resumeText = analysis.asset.correctedKey ? await readFile(path.resolve(root, analysis.asset.correctedKey), 'utf8') : await extractText(await readFile(filePath), analysis.asset.mimeType);
    const coverLetter = await generateCareerText(`Write a concise, professional cover letter using only facts supported by this resume. Address the role ${analysis.jobTitle ?? 'provided role'} at ${analysis.company ?? 'the target company'}. Avoid invented achievements, metrics, or personal history. If no job description was supplied, write a flexible, truthful letter. Return only the letter.\n\nJOB DESCRIPTION:\n${analysis.jobDescription ?? '[Not provided]'}\n\nRESUME:\n${resumeText.slice(0,20000)}`);
    return res.json({ coverLetter });
  } catch (error) { next(error); }
});

analysisRouter.post('/mock-interview', requireSession, async (req, res, next) => {
  try {
    const userId = (req as SessionRequest).sessionUser!.id;
    const analysisId = String(req.body?.analysisId ?? '');
    const analysis = await prisma.analysis.findFirst({ where: { id: analysisId, userId } });
    if (!analysis) return res.status(404).json({ error: 'Saved analysis not found.' });
    const result = analysis.result as { faults?: { issue: string; section: string }[]; keywords?: { missing: string[] } };
    const questions = await generateCareerText(`Create 8 focused mock interview questions for ${analysis.jobTitle ?? 'the target role'} based on the resume gaps below. For each question provide a short sample answer outline that never invents experience; use placeholders where the candidate must add their own example. Return concise numbered items.\n\nResume gaps: ${JSON.stringify(result.faults ?? [])}\nMissing job keywords: ${(result.keywords?.missing ?? []).join(', ')}\nJob description: ${(analysis.jobDescription ?? '').slice(0,8000)}`);
    return res.json({ questions });
  } catch (error) { next(error); }
});
