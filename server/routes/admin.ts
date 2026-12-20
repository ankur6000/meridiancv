import { Router } from 'express';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { prisma } from '../index.js';
import { requireAdmin, type SessionRequest } from '../middleware/auth.js';
import { isLocalDemoEnabled, localDemoAccounts } from '../services/localDemo.js';
import { getAIProviderLabel } from '../services/ai.js';

export const adminRouter = Router();
adminRouter.use(requireAdmin);
adminRouter.use(async (req, res, next) => {
  try {
    const session = (req as SessionRequest).sessionUser!;
    const staff = await prisma.adminStaffRole.findUnique({ where: { userId: session.id } });
    if (!staff || staff.role === 'SUPER_ADMIN') return next();
    const scopes = Array.isArray(staff.scopes) ? staff.scopes.filter((item): item is string => typeof item === 'string') : [];
    if (staff.role === 'SUPPORT_AGENT') {
      if (scopes.includes('users-read') && req.method === 'GET' && (req.path === '/users' || /^\/users\/[^/]+\/assets(?:\/[^/]+\/download)?$/.test(req.path))) return next();
      if (req.method === 'PATCH' && /^\/users\/[^/]+$/.test(req.path)) {
        const body = req.body as Record<string, unknown>;
        if (scopes.includes('credit-grant') && Object.keys(body).length === 1 && Number.isInteger(body.creditDelta) && Number(body.creditDelta) > 0 && Number(body.creditDelta) <= 2) return next();
      }
      return res.status(403).json({ error: 'Support Agent scope does not allow this admin action.' });
    }
    if (staff.role === 'FINANCE_ANALYST' && scopes.includes('ledger-read') && req.method === 'GET' && (req.path === '/overview' || req.path === '/payments')) return next();
    return res.status(403).json({ error: 'Finance Analyst scope does not allow this admin action.' });
  } catch (error) { next(error); }
});
adminRouter.use((req, res, next) => {
  if (!isLocalDemoEnabled()) return next();
  if (req.method !== 'GET') return res.status(503).json({ error: 'Local demo mode is read-only. Connect MongoDB Atlas to save admin changes.' });

  if (req.path === '/overview') return res.json({ registeredUsers: localDemoAccounts.length, resumesAnalyzed: 0, frozenAccounts: 0, totalRevenuePaise: 0, todayCollectionsPaise: 0, paymentAttemptsToday: 0, ai: { provider: getAIProviderLabel() }, demoMode: true });
  if (req.path === '/users') {
    const q = String(req.query.q ?? '').trim().toLowerCase();
    const users = localDemoAccounts.filter((user) => !q || `${user.fullName} ${user.email}`.toLowerCase().includes(q)).map((user) => ({
      id: user.id, fullName: user.fullName, email: user.email, phone: null, street: null, city: null, state: null, postalCode: null,
      loginType: 'EMAIL', status: user.status, freezeReason: null, role: user.role, scanCredits: user.scanCredits,
      createdAt: new Date().toISOString(), totalScans: 0, totalPaidPaise: 0,
    }));
    return res.json({ users });
  }
  if (req.path === '/users/local-demo-user/assets' || req.path === '/users/local-demo-admin/assets') return res.json({ assets: [] });
  if (req.path === '/payments') {
    if (req.query.format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="meridian-payment-ledger.csv"');
      return res.send('clientTxnId,sabpaisaTxnId,user,email,baseINR,promo,paidINR,paymentMode,status,timestamp\r\n');
    }
    return res.json({ payments: [] });
  }
  if (req.path === '/pricing') return res.json({ id: 'local-demo-pricing', amount: 5, amountPaise: 500, currency: 'INR', description: 'Complete AI ATS deep audit + job match' });
  if (req.path === '/promos') return res.json({ promos: [] });
  if (req.path.startsWith('/users/') && req.path.includes('/assets/')) return res.status(404).json({ error: 'No resume files are saved in local demo mode.' });
  return next();
});

adminRouter.get('/overview', async (_req, res, next) => {
  try {
    const start = new Date(); start.setHours(0, 0, 0, 0);
    const [users, scans, frozen, revenue, today, payments] = await Promise.all([
      prisma.user.count(), prisma.analysis.count(), prisma.user.count({ where: { status: 'FROZEN' } }),
      prisma.payment.aggregate({ where: { status: 'SUCCESS' }, _sum: { paidAmountPaise: true } }),
      prisma.payment.aggregate({ where: { status: 'SUCCESS', updatedAt: { gte: start } }, _sum: { paidAmountPaise: true } }),
      prisma.payment.count({ where: { createdAt: { gte: start } } }),
    ]);
    return res.json({ registeredUsers: users, resumesAnalyzed: scans, frozenAccounts: frozen, totalRevenuePaise: revenue._sum.paidAmountPaise ?? 0, todayCollectionsPaise: today._sum.paidAmountPaise ?? 0, paymentAttemptsToday: payments, ai: { provider: getAIProviderLabel() } });
  } catch (error) { next(error); }
});

adminRouter.get('/users', async (req, res, next) => {
  try {
    const q = String(req.query.q ?? '').trim().slice(0, 120);
    const status = String(req.query.status ?? '');
    const users = await prisma.user.findMany({ where: {
      ...(q ? { OR: [{ fullName: { contains: q, mode: 'insensitive' } }, { email: { contains: q, mode: 'insensitive' } }, { phone: { contains: q } }] } : {}),
      ...(status && ['ACTIVE', 'FROZEN', 'BLOCKED'].includes(status) ? { status: status as 'ACTIVE' | 'FROZEN' | 'BLOCKED' } : {}),
    }, orderBy: { createdAt: 'desc' }, take: 200, select: { id: true, fullName: true, email: true, phone: true, street: true, city: true, state: true, postalCode: true, loginType: true, status: true, freezeReason: true, role: true, scanCredits: true, createdAt: true } });
    const ids = users.map((u) => u.id);
    const [scanCounts, paidTotals] = await Promise.all([
      prisma.analysis.groupBy({ by: ['userId'], where: { userId: { in: ids } }, _count: { id: true } }),
      prisma.payment.groupBy({ by: ['userId'], where: { userId: { in: ids }, status: 'SUCCESS' }, _sum: { paidAmountPaise: true } }),
    ]);
    return res.json({ users: users.map((u) => ({ ...u, totalScans: scanCounts.find((x) => x.userId === u.id)?._count.id ?? 0, totalPaidPaise: paidTotals.find((x) => x.userId === u.id)?._sum.paidAmountPaise ?? 0 })) });
  } catch (error) { next(error); }
});

adminRouter.patch('/users/:id', async (req, res, next) => {
  try {
    const input = z.object({ status: z.enum(['ACTIVE', 'FROZEN', 'BLOCKED']).optional(), freezeReason: z.string().trim().max(1000).nullable().optional(), creditDelta: z.number().int().min(-10000).max(10000).optional() }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Invalid user update.' });
    const data: { status?: 'ACTIVE' | 'FROZEN' | 'BLOCKED'; freezeReason?: string | null; scanCredits?: { increment: number } } = {};
    if (input.data.status) data.status = input.data.status;
    if (input.data.freezeReason !== undefined) data.freezeReason = input.data.freezeReason;
    if (input.data.creditDelta) data.scanCredits = { increment: input.data.creditDelta };
    const id = String(req.params.id);
    const user = await prisma.user.update({ where: { id }, data });
    return res.json({ ok: true, id: user.id, status: user.status, scanCredits: user.scanCredits });
  } catch (error) { next(error); }
});

adminRouter.delete('/users/:id', async (req, res, next) => {
  try { await prisma.user.delete({ where: { id: String(req.params.id) } }); return res.json({ ok: true }); }
  catch (error) { next(error); }
});

adminRouter.get('/users/:id/assets', async (req, res, next) => {
  try {
    const items = await prisma.resumeAsset.findMany({ where: { userId: String(req.params.id) }, orderBy: { createdAt: 'desc' }, select: { id: true, originalName: true, storageKey: true, mimeType: true, sizeBytes: true, createdAt: true } });
    return res.json({ assets: items.map(({ storageKey, ...asset }) => ({ ...asset, downloadUrl: `/api/admin/users/${req.params.id}/assets/${asset.id}/download` })) });
  } catch (error) { next(error); }
});

adminRouter.get('/users/:id/assets/:assetId/download', async (req, res, next) => {
  try {
    const asset = await prisma.resumeAsset.findFirst({ where: { id: String(req.params.assetId), userId: String(req.params.id) } });
    if (!asset) return res.status(404).json({ error: 'Resume asset not found.' });
    const root = path.resolve(process.env.UPLOAD_DIR ?? './storage/uploads');
    const file = path.resolve(root, asset.storageKey);
    if (!file.startsWith(root + path.sep)) return res.status(400).json({ error: 'Invalid asset path.' });
    const bytes = await readFile(file);
    res.setHeader('Content-Type', asset.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${asset.originalName.replace(/["\r\n]/g, '')}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(bytes);
  } catch (error) { next(error); }
});

adminRouter.get('/pricing', async (_req, res, next) => {
  try { const item = await prisma.pricingConfig.upsert({ where: { id: 'default' }, create: { id: 'default' }, update: {} }); return res.json({ ...item, amount: item.amountPaise / 100 }); }
  catch (error) { next(error); }
});

adminRouter.put('/pricing', async (req, res, next) => {
  try {
    const input = z.object({ amount: z.coerce.number().min(0).max(100000).multipleOf(0.01), description: z.string().trim().min(3).max(500) }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Enter a valid INR price and description.' });
    if (input.data.amount > 0 && input.data.amount < 1) return res.status(400).json({ error: 'SabPaisa payments must be at least ₹1. Set the price to ₹0 for free access.' });
    const amountPaise = Math.round(input.data.amount * 100);
    const item = await prisma.pricingConfig.upsert({ where: { id: 'default' }, create: { id: 'default', amountPaise, description: input.data.description }, update: { amountPaise, description: input.data.description } });
    return res.json({ ...item, amount: item.amountPaise / 100 });
  } catch (error) { next(error); }
});

adminRouter.get('/promos', async (_req, res, next) => {
  try { const promos = await prisma.promoCode.findMany({ orderBy: { createdAt: 'desc' } }); return res.json({ promos: promos.map((item) => ({ ...item, valueRupees: item.type === 'FLAT' ? item.value / 100 : null, minimumRupees: item.minimumPaise / 100 })) }); }
  catch (error) { next(error); }
});

adminRouter.post('/promos', async (req, res, next) => {
  try {
    const input = z.object({ code: z.string().trim().min(3).max(32).regex(/^[A-Za-z0-9_-]+$/), type: z.enum(['PERCENTAGE', 'FLAT']), value: z.coerce.number().positive(), minimumOrder: z.coerce.number().min(0).default(0), maxUses: z.coerce.number().int().positive().nullable().optional(), expiresAt: z.string().datetime().nullable().optional(), active: z.boolean().default(true) }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Review the promo code fields.' });
    if (input.data.type === 'PERCENTAGE' && input.data.value > 100) return res.status(400).json({ error: 'Percentage discounts cannot exceed 100%.' });
    const promo = await prisma.promoCode.create({ data: { code: input.data.code.toUpperCase(), type: input.data.type, value: input.data.type === 'FLAT' ? Math.round(input.data.value * 100) : Math.round(input.data.value), minimumPaise: Math.round(input.data.minimumOrder * 100), maxUses: input.data.maxUses ?? null, expiresAt: input.data.expiresAt ? new Date(input.data.expiresAt) : null, active: input.data.active } });
    return res.status(201).json({ promo });
  } catch (error) { next(error); }
});

adminRouter.patch('/promos/:id', async (req, res, next) => {
  try {
    const input = z.object({ active: z.boolean().optional() }).safeParse(req.body);
    if (!input.success || input.data.active === undefined) return res.status(400).json({ error: 'Set an active state.' });
    const promo = await prisma.promoCode.update({ where: { id: String(req.params.id) }, data: { active: input.data.active } });
    return res.json({ promo });
  } catch (error) { next(error); }
});

adminRouter.delete('/promos/:id', async (req, res, next) => {
  try { await prisma.promoCode.delete({ where: { id: String(req.params.id) } }); return res.json({ ok: true }); }
  catch (error) { next(error); }
});

adminRouter.get('/payments', async (req, res, next) => {
  try {
    const q = String(req.query.q ?? '').slice(0, 100);
    const payments = await prisma.payment.findMany({ where: q ? { OR: [{ clientTxnId: { contains: q, mode: 'insensitive' } }, { sabpaisaTxnId: { contains: q, mode: 'insensitive' } }, { user: { email: { contains: q, mode: 'insensitive' } } }] } : {}, include: { user: { select: { fullName: true, email: true } }, promoCode: { select: { code: true } } }, orderBy: { createdAt: 'desc' }, take: 500 });
    if (req.query.format === 'csv') {
      const rows = [['clientTxnId','sabpaisaTxnId','user','email','baseINR','promo','paidINR','paymentMode','status','timestamp'], ...payments.map((p) => [p.clientTxnId,p.sabpaisaTxnId ?? '',p.user.fullName,p.user.email,(p.baseAmountPaise / 100).toFixed(2),p.promoCode?.code ?? '',(p.paidAmountPaise / 100).toFixed(2),p.paymentMode ?? '',p.status,p.createdAt.toISOString()])];
      const csv = rows.map((row) => row.map((value) => `"${String(value).replace(/"/g, '""')}"`).join(',')).join('\r\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', 'attachment; filename="meridian-payment-ledger.csv"'); return res.send(csv);
    }
    return res.json({ payments: payments.map((p) => ({ clientTxnId: p.clientTxnId, sabpaisaTxnId: p.sabpaisaTxnId, user: p.user, baseAmountPaise: p.baseAmountPaise, promo: p.promoCode?.code ?? null, discountPaise: p.discountPaise, paidAmountPaise: p.paidAmountPaise, paymentMode: p.paymentMode, status: p.status, createdAt: p.createdAt })) });
  } catch (error) { next(error); }
});
