import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../index.js';
import { requireAdmin, type SessionRequest } from '../middleware/auth.js';
import { verifyAndSettle } from './payments.js';
import { defaultFeatureFlags, getPlatformSettings, phase2Features } from './phase2.js';
import { telemetrySnapshot } from '../services/telemetry.js';

export const phase2AdminRouter = Router();
phase2AdminRouter.use(requireAdmin);

async function audit(req: SessionRequest, action: string, targetType: string, targetId?: string, detail?: unknown) {
  await prisma.auditLog.create({ data: { actorId: req.sessionUser!.id, action, targetType, targetId, detail: detail as object ?? undefined, ipAddress: req.ip } });
}
async function superAdminOnly(req: SessionRequest, res: import('express').Response) {
  const staff = await prisma.adminStaffRole.findUnique({ where: { userId: req.sessionUser!.id } });
  if (staff && staff.role !== 'SUPER_ADMIN') { res.status(403).json({ error: 'This action requires Super Admin permission.' }); return false; }
  return true;
}
async function allowStaff(req: SessionRequest, res: import('express').Response, roles: Array<'SUPER_ADMIN'|'SUPPORT_AGENT'|'FINANCE_ANALYST'>, scope?: string) {
  const staff = await prisma.adminStaffRole.findUnique({ where: { userId: req.sessionUser!.id } });
  const role = staff?.role ?? 'SUPER_ADMIN';
  if (role === 'SUPER_ADMIN') return true;
  const scopes = Array.isArray(staff?.scopes) ? staff.scopes.filter((item): item is string => typeof item === 'string') : [];
  if (roles.includes(role) && (!scope || scopes.includes(scope))) return true;
  res.status(403).json({ error: `${role.replace(/_/g, ' ')} scope does not allow this operation.` });
  return false;
}
async function requireFeature(feature: string, res: import('express').Response) {
  const settings = await getPlatformSettings();
  if ((settings.featureFlags as Record<string, boolean>)[feature] === false) { res.status(404).json({ error: 'This admin capability is paused.' }); return false; }
  return true;
}

phase2AdminRouter.get('/access', async (req, res, next) => {
  try { const staff = await prisma.adminStaffRole.findUnique({ where: { userId: (req as SessionRequest).sessionUser!.id } }); return res.json({ role: staff?.role ?? 'SUPER_ADMIN', scopes: staff?.scopes ?? ['*'] }); } catch (error) { next(error); }
});

phase2AdminRouter.get('/settings', async (req, res, next) => {
  try { if (!await superAdminOnly(req as SessionRequest, res)) return; const settings = await getPlatformSettings(); return res.json({ featureFlags: { ...defaultFeatureFlags, ...(settings.featureFlags as Record<string, boolean>) }, maintenanceMode: settings.maintenanceMode, referralEnabled: settings.referralEnabled, signupReward: settings.signupReward, paidScanReward: settings.paidScanReward, monthlyRewardCap: settings.monthlyRewardCap, aiDailyCap: settings.aiDailyCap }); }
  catch (error) { next(error); }
});
phase2AdminRouter.put('/settings', async (req, res, next) => {
  try {
    const session = req as SessionRequest; if (!await superAdminOnly(session, res)) return;
    const input = z.object({ featureFlags: z.record(z.string(), z.boolean()).optional(), maintenanceMode: z.boolean().optional(), referralEnabled: z.boolean().optional(), signupReward: z.number().int().min(0).max(20).optional(), paidScanReward: z.number().int().min(0).max(20).optional(), monthlyRewardCap: z.number().int().min(0).max(100).optional(), aiDailyCap: z.number().int().min(1).max(100).optional() }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Review the platform settings.' });
    const patch = input.data;
    if (patch.featureFlags) {
      const unknown = Object.keys(patch.featureFlags).filter((key) => !(phase2Features as readonly string[]).includes(key));
      if (unknown.length) return res.status(400).json({ error: `Unknown feature flag: ${unknown[0]}` });
      if (patch.featureFlags.impersonation) return res.status(409).json({ error: 'Read-only impersonation is not available for rollout yet.' });
      patch.featureFlags = { ...patch.featureFlags, impersonation: false };
      const current = await getPlatformSettings(); patch.featureFlags = { ...defaultFeatureFlags, ...(current.featureFlags as object), ...patch.featureFlags };
    }
    const settings = await prisma.platformSettings.upsert({ where: { id: 'default' }, create: { id: 'default', featureFlags: patch.featureFlags ?? defaultFeatureFlags, ...patch }, update: patch });
    await audit(session, 'PLATFORM_SETTINGS_UPDATED', 'PlatformSettings', settings.id, patch);
    return res.json({ settings: { featureFlags: settings.featureFlags, maintenanceMode: settings.maintenanceMode, referralEnabled: settings.referralEnabled, signupReward: settings.signupReward, paidScanReward: settings.paidScanReward, monthlyRewardCap: settings.monthlyRewardCap, aiDailyCap: settings.aiDailyCap } });
  } catch (error) { next(error); }
});

phase2AdminRouter.get('/tickets', async (req, res, next) => {
  try {
    if (!await requireFeature('supportTickets', res)) return;
    if (!await allowStaff(req as SessionRequest, res, ['SUPER_ADMIN','SUPPORT_AGENT'], 'tickets')) return;
    const q = String(req.query.q ?? '').slice(0, 100); const status = String(req.query.status ?? '');
    const tickets = await prisma.supportTicket.findMany({ where: { ...(status && ['OPEN','IN_PROGRESS','RESOLVED'].includes(status) ? { status: status as 'OPEN'|'IN_PROGRESS'|'RESOLVED' } : {}), ...(q ? { OR: [{ title: { contains: q, mode: 'insensitive' } }, { txnId: { contains: q } }, { user: { email: { contains: q, mode: 'insensitive' } } }] } : {}) }, include: { user: { select: { id: true, fullName: true, email: true } }, messages: { orderBy: { createdAt: 'asc' } } }, orderBy: [{ priority: 'desc' }, { updatedAt: 'desc' }], take: 300 });
    return res.json({ tickets });
  } catch (error) { next(error); }
});
phase2AdminRouter.patch('/tickets/:id', async (req, res, next) => {
  try {
    if (!await requireFeature('supportTickets', res)) return;
    if (!await allowStaff(req as SessionRequest, res, ['SUPER_ADMIN','SUPPORT_AGENT'], 'tickets')) return;
    const input = z.object({ status: z.enum(['OPEN','IN_PROGRESS','RESOLVED']).optional(), priority: z.enum(['LOW','NORMAL','HIGH']).optional(), staffNotes: z.string().max(3000).nullable().optional() }).safeParse(req.body);
    if (!input.success || !Object.keys(input.data).length) return res.status(400).json({ error: 'No valid ticket updates were provided.' });
    const id = String(req.params.id); const ticket = await prisma.supportTicket.update({ where: { id }, data: input.data }); await audit(req as SessionRequest, 'SUPPORT_TICKET_UPDATED', 'SupportTicket', id, input.data); return res.json({ ticket });
  } catch (error) { next(error); }
});
phase2AdminRouter.post('/tickets/:id/messages', async (req, res, next) => {
  try {
    if (!await requireFeature('supportTickets', res)) return;
    if (!await allowStaff(req as SessionRequest, res, ['SUPER_ADMIN','SUPPORT_AGENT'], 'tickets')) return;
    const input = z.object({ message: z.string().trim().min(1).max(5000) }).safeParse(req.body); if (!input.success) return res.status(400).json({ error: 'Enter a reply.' });
    const id = String(req.params.id); const ticket = await prisma.supportTicket.findUnique({ where: { id }, select: { id: true } }); if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    const message = await prisma.ticketMessage.create({ data: { ticketId: id, authorId: (req as SessionRequest).sessionUser!.id, body: input.data.message, isStaff: true } });
    await prisma.supportTicket.update({ where: { id }, data: { status: 'IN_PROGRESS' } }); await audit(req as SessionRequest, 'SUPPORT_REPLY_SENT', 'SupportTicket', id);
    return res.status(201).json({ message });
  } catch (error) { next(error); }
});

phase2AdminRouter.get('/announcements', async (req, res, next) => {
  try { if (!await requireFeature('announcements', res) || !await superAdminOnly(req as SessionRequest, res)) return; return res.json({ announcements: await prisma.announcementBanner.findMany({ orderBy: { createdAt: 'desc' }, take: 100 }) }); } catch (error) { next(error); }
});
phase2AdminRouter.post('/announcements', async (req, res, next) => {
  try {
    const session = req as SessionRequest; if (!await superAdminOnly(session, res)) return;
    const input = z.object({ message: z.string().trim().min(3).max(500), audience: z.enum(['ALL_VISITORS','FREE_USERS','DASHBOARD_ONLY']).default('ALL_VISITORS'), startsAt: z.string().datetime().nullable().optional(), endsAt: z.string().datetime().nullable().optional(), active: z.boolean().default(true), dismissible: z.boolean().default(true) }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Enter an announcement and valid schedule.' });
    const item = await prisma.announcementBanner.create({ data: { ...input.data, startsAt: input.data.startsAt ? new Date(input.data.startsAt) : null, endsAt: input.data.endsAt ? new Date(input.data.endsAt) : null } }); await audit(session, 'ANNOUNCEMENT_CREATED', 'AnnouncementBanner', item.id); return res.status(201).json({ announcement: item });
  } catch (error) { next(error); }
});
phase2AdminRouter.patch('/announcements/:id', async (req, res, next) => {
  try {
    const session = req as SessionRequest; if (!await superAdminOnly(session, res)) return;
    const input = z.object({ active: z.boolean().optional(), message: z.string().trim().min(3).max(500).optional(), audience: z.enum(['ALL_VISITORS','FREE_USERS','DASHBOARD_ONLY']).optional() }).safeParse(req.body); if (!input.success || !Object.keys(input.data).length) return res.status(400).json({ error: 'Set an announcement state or message.' });
    const item = await prisma.announcementBanner.update({ where: { id: String(req.params.id) }, data: input.data }); await audit(session, 'ANNOUNCEMENT_UPDATED', 'AnnouncementBanner', item.id, input.data); return res.json({ announcement: item });
  } catch (error) { next(error); }
});
phase2AdminRouter.delete('/announcements/:id', async (req, res, next) => {
  try { const session = req as SessionRequest; if (!await superAdminOnly(session, res)) return; const id = String(req.params.id); await prisma.announcementBanner.delete({ where: { id } }); await audit(session, 'ANNOUNCEMENT_DELETED', 'AnnouncementBanner', id); return res.json({ ok: true }); } catch (error) { next(error); }
});

phase2AdminRouter.post('/campaigns', async (req, res, next) => {
  try {
    if (!await requireFeature('campaigns', res)) return;
    const session = req as SessionRequest; if (!await superAdminOnly(session, res)) return;
    const input = z.object({ segment: z.enum(['NEVER_SCANNED','UNUSED_CREDITS','INACTIVE_30_DAYS','PAID_POWER_USERS']), title: z.string().trim().min(3).max(120), body: z.string().trim().min(3).max(1200) }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Choose a user segment and enter a short notification.' });
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const where = input.data.segment === 'NEVER_SCANNED' ? { role: 'USER' as const, analyses: { none: {} } }
      : input.data.segment === 'UNUSED_CREDITS' ? { role: 'USER' as const, scanCredits: { gt: 0 } }
        : input.data.segment === 'INACTIVE_30_DAYS' ? { role: 'USER' as const, events: { none: { createdAt: { gte: since } } } }
          : { role: 'USER' as const, payments: { some: { status: 'SUCCESS' as const } } };
    const recipients = await prisma.user.findMany({ where, select: { id: true }, take: 5000 });
    if (recipients.length) await prisma.notification.createMany({ data: recipients.map(({ id }) => ({ userId: id, title: input.data.title, body: input.data.body })) });
    await audit(session, 'IN_APP_CAMPAIGN_SENT', 'Notification', undefined, { segment: input.data.segment, recipients: recipients.length });
    return res.status(201).json({ recipients: recipients.length, channel: 'IN_APP' });
  } catch (error) { next(error); }
});

phase2AdminRouter.get('/cms', async (req, res, next) => {
  try { if (!await requireFeature('cms', res) || !await superAdminOnly(req as SessionRequest, res)) return; return res.json({ entries: await prisma.cmsContent.findMany({ orderBy: { key: 'asc' } }) }); } catch (error) { next(error); }
});
phase2AdminRouter.put('/cms/:key', async (req, res, next) => {
  try {
    const session = req as SessionRequest; if (!await superAdminOnly(session, res)) return;
    const key = String(req.params.key).toUpperCase(); if (!/^[A-Z0-9_-]{2,60}$/.test(key)) return res.status(400).json({ error: 'Invalid content key.' });
    const input = z.object({ body: z.string().max(30000), effectiveAt: z.string().datetime().optional() }).safeParse(req.body); if (!input.success) return res.status(400).json({ error: 'Invalid content body.' });
    const previous = await prisma.cmsContent.findUnique({ where: { key } });
    const entry = await prisma.cmsContent.upsert({ where: { key }, create: { key, body: input.data.body, version: 1, authorId: session.sessionUser!.id, effectiveAt: input.data.effectiveAt ? new Date(input.data.effectiveAt) : new Date() }, update: { body: input.data.body, version: { increment: 1 }, authorId: session.sessionUser!.id, effectiveAt: input.data.effectiveAt ? new Date(input.data.effectiveAt) : new Date() } });
    await audit(session, 'CMS_CONTENT_PUBLISHED', 'CmsContent', entry.id, { key, oldVersion: previous?.version ?? 0, version: entry.version }); return res.json({ entry });
  } catch (error) { next(error); }
});

phase2AdminRouter.get('/prompts', async (req, res, next) => {
  try { if (!await requireFeature('promptStudio', res) || !await superAdminOnly(req as SessionRequest, res)) return; return res.json({ prompts: await prisma.promptVersion.findMany({ orderBy: { version: 'desc' }, take: 100 }) }); } catch (error) { next(error); }
});
phase2AdminRouter.post('/prompts/sandbox', async (req, res, next) => {
  try {
    if (!await requireFeature('promptStudio', res)) return;
    const input = z.object({ promptText: z.string().trim().min(10).max(12000), sampleResume: z.string().trim().min(80).max(12000), strictness: z.enum(['STARTUP','BALANCED','STRICT_ENTERPRISE']).default('BALANCED'), rubricWeights: z.record(z.string(), z.number().min(0).max(100)) }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Provide a sample resume, prompt, and rubric weights.' });
    const total = Object.values(input.data.rubricWeights).reduce((sum, value) => sum + value, 0); if (Math.abs(total - 100) > .01) return res.status(400).json({ error: 'Rubric weights must total 100%.' });
    const result = await (await import('../services/ai.js')).generateCareerText(`${input.data.promptText}\nStrictness: ${input.data.strictness}. Rubric weights: ${JSON.stringify(input.data.rubricWeights)}.\nSample resume:\n${input.data.sampleResume}\nReturn a concise evaluation plus JSON with qualityScore 0-100.`);
    return res.json({ result, testedAt: new Date().toISOString() });
  } catch (error) { next(error); }
});
phase2AdminRouter.post('/prompts', async (req, res, next) => {
  try {
    if (!await requireFeature('promptStudio', res)) return;
    const session = req as SessionRequest; if (!await superAdminOnly(session, res)) return;
    const input = z.object({ promptText: z.string().trim().min(10).max(12000), rubricWeights: z.record(z.string(), z.number().min(0).max(100)), strictness: z.enum(['STARTUP','BALANCED','STRICT_ENTERPRISE']).default('BALANCED'), provider: z.enum(['GEMINI','GROK','AUTO']).default('AUTO'), activate: z.boolean().default(false) }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Review the prompt configuration.' }); const total = Object.values(input.data.rubricWeights).reduce((sum, value) => sum + value, 0); if (Math.abs(total - 100) > .01) return res.status(400).json({ error: 'Rubric weights must total 100%.' });
    const version = await prisma.promptVersion.count() + 1;
    if (input.data.activate) await prisma.promptVersion.updateMany({ where: { isActive: true }, data: { isActive: false } });
    const prompt = await prisma.promptVersion.create({ data: { version, provider: input.data.provider, rubricWeights: input.data.rubricWeights, strictness: input.data.strictness, promptText: input.data.promptText, isActive: input.data.activate, authorId: session.sessionUser!.id } });
    await audit(session, input.data.activate ? 'PROMPT_PUBLISHED' : 'PROMPT_SAVED', 'PromptVersion', prompt.id, { version }); return res.status(201).json({ prompt });
  } catch (error) { next(error); }
});
phase2AdminRouter.post('/prompts/:id/activate', async (req, res, next) => {
  try { const session = req as SessionRequest; if (!await superAdminOnly(session, res)) return; const id = String(req.params.id); const prompt = await prisma.promptVersion.findUnique({ where: { id } }); if (!prompt) return res.status(404).json({ error: 'Prompt version not found.' }); await prisma.promptVersion.updateMany({ where: { isActive: true }, data: { isActive: false } }); await prisma.promptVersion.update({ where: { id }, data: { isActive: true } }); await audit(session, 'PROMPT_ROLLBACK_OR_ACTIVATED', 'PromptVersion', id, { version: prompt.version }); return res.json({ ok: true, activeVersion: prompt.version }); } catch (error) { next(error); }
});

phase2AdminRouter.get('/blocklist', async (req, res, next) => {
  try { if (!await requireFeature('abuseProtection', res) || !await superAdminOnly(req as SessionRequest, res)) return; return res.json({ rules: await prisma.blocklistRule.findMany({ orderBy: { createdAt: 'desc' } }) }); } catch (error) { next(error); }
});
phase2AdminRouter.post('/blocklist', async (req, res, next) => {
  try { const session = req as SessionRequest; if (!await superAdminOnly(session, res)) return; const input = z.object({ type: z.enum(['IP','EMAIL_DOMAIN','REFERRAL_CODE']), value: z.string().trim().min(2).max(255), reason: z.string().trim().min(3).max(500) }).safeParse(req.body); if (!input.success) return res.status(400).json({ error: 'Enter a block rule and reason.' }); const rule = await prisma.blocklistRule.create({ data: input.data }); await audit(session, 'BLOCKLIST_RULE_CREATED', 'BlocklistRule', rule.id, input.data); return res.status(201).json({ rule }); } catch (error) { next(error); }
});
phase2AdminRouter.patch('/blocklist/:id', async (req, res, next) => {
  try { const session = req as SessionRequest; if (!await superAdminOnly(session, res)) return; const input = z.object({ active: z.boolean() }).safeParse(req.body); if (!input.success) return res.status(400).json({ error: 'Set active state.' }); const rule = await prisma.blocklistRule.update({ where: { id: String(req.params.id) }, data: input.data }); await audit(session, 'BLOCKLIST_RULE_UPDATED', 'BlocklistRule', rule.id, input.data); return res.json({ rule }); } catch (error) { next(error); }
});

phase2AdminRouter.get('/staff', async (req, res, next) => {
  try { if (!await superAdminOnly(req as SessionRequest, res)) return; const staff = await prisma.adminStaffRole.findMany({ include: { user: { select: { fullName: true, email: true } } }, orderBy: { createdAt: 'desc' } }); return res.json({ staff }); } catch (error) { next(error); }
});
phase2AdminRouter.put('/staff/:userId', async (req, res, next) => {
  try {
    const session = req as SessionRequest; if (!await superAdminOnly(session, res)) return;
    const input = z.object({ role: z.enum(['SUPER_ADMIN','SUPPORT_AGENT','FINANCE_ANALYST']), scopes: z.array(z.string().max(50)).max(30) }).safeParse(req.body); if (!input.success) return res.status(400).json({ error: 'Invalid staff role.' });
    const userId = String(req.params.userId); const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true } }); if (!user || user.role !== 'ADMIN') return res.status(400).json({ error: 'Staff access can only be assigned to an existing administrator account.' });
    const staff = await prisma.adminStaffRole.upsert({ where: { userId }, create: { userId, role: input.data.role, scopes: input.data.scopes }, update: { role: input.data.role, scopes: input.data.scopes } }); await audit(session, 'STAFF_ROLE_UPDATED', 'AdminStaffRole', staff.id, input.data); return res.json({ staff });
  } catch (error) { next(error); }
});
phase2AdminRouter.delete('/staff/:userId', async (req, res, next) => {
  try { const session = req as SessionRequest; if (!await superAdminOnly(session, res)) return; const userId = String(req.params.userId); await prisma.adminStaffRole.deleteMany({ where: { userId } }); await audit(session, 'STAFF_ROLE_REMOVED', 'User', userId); return res.json({ ok: true }); } catch (error) { next(error); }
});

phase2AdminRouter.post('/reconciliation', async (req, res, next) => {
  try {
    if (!await requireFeature('paymentRecovery', res)) return;
    const session = req as SessionRequest; if (!await allowStaff(session, res, ['SUPER_ADMIN','FINANCE_ANALYST'], 'reconciliation')) return;
    const input = z.object({ clientTxnId: z.string().regex(/^\d{10,18}$/).optional(), limit: z.number().int().min(1).max(100).default(25) }).safeParse(req.body); if (!input.success) return res.status(400).json({ error: 'Enter a valid transaction ID or reconciliation batch size.' });
    const pending = await prisma.payment.findMany({ where: input.data.clientTxnId ? { clientTxnId: input.data.clientTxnId } : { status: { in: ['CREATED','PENDING'] } }, orderBy: { createdAt: 'asc' }, take: input.data.clientTxnId ? 1 : input.data.limit });
    const results = [] as { clientTxnId: string; gatewayStatus: string; amountMismatch: boolean; gatewayFeePaise: number|null; netSettlementPaise: number|null; note?: string }[];
    for (const payment of pending) {
      try {
        const result = await verifyAndSettle(payment.clientTxnId); const mismatch = result.status === 'AMOUNT_MISMATCH';
        const gatewayFeePaise = 'gatewayFeePaise' in result ? result.gatewayFeePaise ?? null : null;
        const netSettlementPaise = 'netSettlementPaise' in result ? result.netSettlementPaise ?? null : null;
        const note = mismatch ? 'Gateway amount did not match the checkout amount.' : gatewayFeePaise === null ? 'Gateway fee and net settlement were not returned by the enquiry API.' : null;
        await prisma.paymentReconciliation.upsert({ where: { paymentId: payment.id }, create: { paymentId: payment.id, gatewayStatus: result.status, amountMismatch: mismatch, gatewayFeePaise, netSettlementPaise, checkedBy: session.sessionUser!.id, note }, update: { gatewayStatus: result.status, amountMismatch: mismatch, gatewayFeePaise, netSettlementPaise, checkedBy: session.sessionUser!.id, note, checkedAt: new Date() } });
        results.push({ clientTxnId: payment.clientTxnId, gatewayStatus: result.status, amountMismatch: mismatch, gatewayFeePaise, netSettlementPaise, ...(note ? { note } : {}) });
      } catch (error) {
        const note = error instanceof Error ? error.message : 'Enquiry failed.'; await prisma.paymentReconciliation.upsert({ where: { paymentId: payment.id }, create: { paymentId: payment.id, gatewayStatus: 'ERROR', checkedBy: session.sessionUser!.id, note }, update: { gatewayStatus: 'ERROR', checkedBy: session.sessionUser!.id, note, checkedAt: new Date() } }); results.push({ clientTxnId: payment.clientTxnId, gatewayStatus: 'ERROR', amountMismatch: /amount does not match/i.test(note), gatewayFeePaise: null, netSettlementPaise: null, note });
      }
    }
    await audit(session, 'PAYMENT_RECONCILIATION_RUN', 'Payment', input.data.clientTxnId, { count: results.length }); return res.json({ results });
  } catch (error) { next(error); }
});
phase2AdminRouter.post('/payments/:clientTxnId/compensate', async (req, res, next) => {
  try {
    const session = req as SessionRequest; if (!await superAdminOnly(session, res)) return;
    const input = z.object({ credits: z.number().int().min(1).max(10), reason: z.string().trim().min(10).max(1000) }).safeParse(req.body); if (!input.success) return res.status(400).json({ error: 'Enter a compensation amount and an audit reason of at least 10 characters.' });
    const payment = await prisma.payment.findUnique({ where: { clientTxnId: String(req.params.clientTxnId) }, select: { id: true, userId: true } }); if (!payment) return res.status(404).json({ error: 'Payment transaction not found.' });
    await prisma.$transaction([prisma.user.update({ where: { id: payment.userId }, data: { scanCredits: { increment: input.data.credits } } }), prisma.auditLog.create({ data: { actorId: session.sessionUser!.id, action: 'PAYMENT_CREDIT_COMPENSATION', targetType: 'Payment', targetId: String(req.params.clientTxnId), detail: { credits: input.data.credits, reason: input.data.reason }, ipAddress: req.ip } })]);
    return res.json({ ok: true, creditsAdded: input.data.credits });
  } catch (error) { next(error); }
});

phase2AdminRouter.get('/analytics', async (req, res, next) => {
  try {
    if (!await requireFeature('funnelAnalytics', res)) return;
    if (!await allowStaff(req as SessionRequest, res, ['SUPER_ADMIN','FINANCE_ANALYST'], 'ledger-read')) return;
    const [eventRows, users, repeatCustomers, promoTotals, promos] = await Promise.all([
      prisma.userEvent.findMany({ where: { kind: { in: ['REGISTERED','CV_UPLOADED','SCORE_VIEWED','UPGRADE_CLICKED','PAYMENT_COMPLETED','REPEAT_CUSTOMER'] } }, select: { userId: true, kind: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take: 100_000 }),
      prisma.user.findMany({ select: { id: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take: 20_000 }),
      prisma.payment.groupBy({ by: ['userId'], where: { status: 'SUCCESS' }, _count: { id: true } }),
      prisma.payment.groupBy({ by: ['promoCodeId'], where: { status: 'SUCCESS', promoCodeId: { not: null } }, _sum: { paidAmountPaise: true, discountPaise: true }, _count: { id: true } }),
      prisma.promoCode.findMany({ select: { id: true, code: true } }),
    ]);
    const counts = (kind: string) => new Set(eventRows.filter((event) => event.kind === kind).map((event) => event.userId)).size;
    const paidRepeat = repeatCustomers.filter((item) => item._count.id > 1).length;
    const funnel = [{ stage: 'Registered', count: counts('REGISTERED') }, { stage: 'Uploaded CV', count: counts('CV_UPLOADED') }, { stage: 'Viewed score', count: counts('SCORE_VIEWED') }, { stage: 'Clicked upgrade', count: counts('UPGRADE_CLICKED') }, { stage: 'Completed payment', count: counts('PAYMENT_COMPLETED') }, { stage: 'Repeat customer', count: counts('REPEAT_CUSTOMER') }];
    const now = Date.now();
    const joinedAt = new Map(users.map((user) => [user.id, user.createdAt.getTime()]));
    const retained = new Map<number, Set<string>>([[7,new Set()],[30,new Set()]]);
    for (const event of eventRows) {
      const joined = joinedAt.get(event.userId); if (joined === undefined) continue;
      const age = (event.createdAt.getTime() - joined) / 86_400_000;
      for (const day of [7,30]) if (age >= day && age < day + 7) retained.get(day)!.add(event.userId);
    }
    const retention = [7,30].map((days) => {
      const start = days * 86_400_000; const mature = users.filter((user) => now - user.createdAt.getTime() >= start + 7 * 86_400_000);
      const activeIds = retained.get(days)!;
      return { day: days, eligibleUsers: mature.length, activeUsers: mature.filter((user) => activeIds.has(user.id)).length, rate: mature.length ? Math.round(mature.filter((user) => activeIds.has(user.id)).length / mature.length * 100) : 0 };
    });
    const promoRoi = promoTotals.map((item) => ({ code: promos.find((promo) => promo.id === item.promoCodeId)?.code ?? 'Deleted promo', paidAmountPaise: item._sum.paidAmountPaise ?? 0, discountPaise: item._sum.discountPaise ?? 0, transactions: item._count.id }));
    return res.json({ funnel, retention, promoRoi, note: 'User-level funnel and retention events begin at Phase 2 rollout. Earlier activity is not backfilled.' });
  } catch (error) { next(error); }
});
phase2AdminRouter.get('/audit', async (_req, res, next) => {
  try { if (!await requireFeature('staffRoles', res)) return; return res.json({ events: await prisma.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take: 300 }) }); } catch (error) { next(error); }
});
phase2AdminRouter.get('/telemetry', async (req, res, next) => {
  try { if (!await requireFeature('telemetry', res) || !await superAdminOnly(req as SessionRequest, res)) return; const jobs = await prisma.systemJobLog.findMany({ orderBy: { createdAt: 'desc' }, take: 30 }); return res.json({ runtime: telemetrySnapshot(), purgeJobs: jobs, processLocal: true }); } catch (error) { next(error); }
});
