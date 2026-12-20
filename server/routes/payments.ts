import { Router } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import PDFDocument from 'pdfkit';
import { z } from 'zod';
import { prisma } from '../index.js';
import { requireSession, type SessionRequest } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { checksum, clientTxnId } from '../services/crypto.js';
import { hasMongoDatabaseUrl, mongoSetupMessage } from '../services/databaseConfig.js';
import { isLocalDemoEnabled } from '../services/localDemo.js';

export const paymentRouter = Router();
paymentRouter.use(async (req, res, next) => {
  if (!isLocalDemoEnabled() && hasMongoDatabaseUrl()) return next();
  await requireSession(req as SessionRequest, res, () => undefined);
  if (res.headersSent) return;
  return res.status(503).json({ error: isLocalDemoEnabled() ? 'Payments need a connected MongoDB Atlas database. The demo workspace is read-only.' : mongoSetupMessage });
});

async function applyPromo(codeRaw: string, basePaise: number) {
  const code = codeRaw.trim().toUpperCase();
  const promo = await prisma.promoCode.findUnique({ where: { code } });
  if (!promo || !promo.active || (promo.expiresAt && promo.expiresAt <= new Date()) || (promo.maxUses !== null && promo.usedCount >= promo.maxUses) || basePaise < promo.minimumPaise) {
    return { error: 'This promo code is invalid, expired, or does not meet the minimum order.' } as const;
  }
  const discountPaise = promo.type === 'PERCENTAGE' ? Math.floor(basePaise * promo.value / 100) : promo.value;
  return { promo, discountPaise: Math.min(basePaise, discountPaise) } as const;
}

paymentRouter.post('/promo/validate', rateLimit({ namespace: 'promo-validation', windowMs: 5 * 60 * 1000, max: 12 }), requireSession, async (req, res, next) => {
  try {
    const input = z.object({ code: z.string().min(2).max(32) }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Enter a promo code.' });
    const pricing = await prisma.pricingConfig.upsert({ where: { id: 'default' }, create: { id: 'default' }, update: {} });
    const result = await applyPromo(input.data.code, pricing.amountPaise);
    if ('error' in result) return res.status(400).json({ error: result.error });
    return res.json({ valid: true, code: result.promo.code, baseAmountPaise: pricing.amountPaise, discountPaise: result.discountPaise, payablePaise: pricing.amountPaise - result.discountPaise });
  } catch (error) { next(error); }
});

paymentRouter.post('/initiate', rateLimit({ namespace: 'payment-initiate', windowMs: 5 * 60 * 1000, max: 8 }), requireSession, async (req, res, next) => {
  try {
    const userId = (req as SessionRequest).sessionUser!.id;
    const input = z.object({ promoCode: z.string().max(32).optional() }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Invalid checkout request.' });
    const [user, pricing] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId } }),
      prisma.pricingConfig.upsert({ where: { id: 'default' }, create: { id: 'default' }, update: {} }),
    ]);
    if (!user) return res.status(401).json({ error: 'Sign in to continue.' });
    let promoId: string | null = null;
    let discountPaise = 0;
    if (input.data.promoCode) {
      const result = await applyPromo(input.data.promoCode, pricing.amountPaise);
      if ('error' in result) return res.status(400).json({ error: result.error });
      promoId = result.promo.id;
      discountPaise = result.discountPaise;
    }
    const paidAmountPaise = Math.max(0, pricing.amountPaise - discountPaise);
    const txnId = clientTxnId();
    const payment = await prisma.payment.create({ data: {
      userId, promoCodeId: promoId, clientTxnId: txnId, baseAmountPaise: pricing.amountPaise,
      discountPaise, paidAmountPaise, description: pricing.description, status: paidAmountPaise === 0 ? 'SUCCESS' : 'CREATED',
    } });
    void prisma.userEvent.create({ data: { userId, kind: 'UPGRADE_CLICKED', metadata: { clientTxnId: txnId } } }).catch(() => undefined);
    if (paidAmountPaise === 0) {
      await prisma.$transaction([
        prisma.user.update({ where: { id: userId }, data: { scanCredits: { increment: 1 } } }),
        ...(promoId ? [prisma.promoCode.update({ where: { id: promoId }, data: { usedCount: { increment: 1 } } })] : []),
      ]);
      const previousSuccess = await prisma.payment.count({ where: { userId, status: 'SUCCESS', id: { not: payment.id } } });
      void prisma.userEvent.createMany({ data: [{ userId, kind: 'PAYMENT_COMPLETED', metadata: { clientTxnId: txnId } }, ...(previousSuccess > 0 ? [{ userId, kind: 'REPEAT_CUSTOMER', metadata: { clientTxnId: txnId } }] : [])] }).catch(() => undefined);
      return res.json({ free: true, creditGranted: true, clientTxnId: txnId, message: 'Your analysis credit is ready.' });
    }
    const baseUrl = process.env.SABPAISA_BASE_URL;
    const merchantId = process.env.SABPAISA_MERCHANT_ID;
    const secret = process.env.SABPAISA_SECRET_KEY;
    const apiKey = process.env.SABPAISA_API_KEY;
    if (!baseUrl || !merchantId || !secret || !apiKey) {
      await prisma.payment.update({ where: { id: payment.id }, data: { status: 'FAILED' } });
      return res.status(503).json({ error: 'SabPaisa checkout is not configured.' });
    }
    if (!user.phone || !/^\+?[6-9]\d{9,14}$/.test(user.phone.replace(/\s/g, ''))) return res.status(422).json({ error: 'Add a valid Indian mobile number to your profile before checkout.' });
    const timestamp = Math.floor(Date.now() / 1000);
    const signed = `${merchantId}|${txnId}|${paidAmountPaise}|INR|${timestamp}`;
    const returnTarget = new URL(process.env.SABPAISA_RETURN_URL ?? `${process.env.CLIENT_ORIGIN ?? 'http://localhost:5173'}/billing/return`);
    returnTarget.searchParams.set('merchantTxnId', txnId);
    const returnUrl = returnTarget.toString();
    const response = await fetch(`${baseUrl.replace(/\/$/, '')}/api/v2/payments`, {
      method: 'POST', headers: { 'X-Api-Key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ merchantId, merchantTxnId: txnId, amount: paidAmountPaise, currency: 'INR', customerName: user.fullName, customerEmail: user.email, customerPhone: user.phone.replace(/\D/g, '').slice(-10), returnUrl, description: pricing.description, checksum: checksum(signed), timestamp, metadata: { product: 'resume-analysis', userId } }),
    });
    const gateway = await response.json() as { success?: boolean; paymentId?: string; checkoutUrl?: string; clientSecret?: string; status?: string; message?: string };
    if (!response.ok || !gateway.checkoutUrl || !gateway.paymentId) {
      await prisma.payment.update({ where: { id: payment.id }, data: { status: 'FAILED' } });
      return res.status(502).json({ error: gateway.message ?? 'SabPaisa could not start checkout. Please retry.' });
    }
    await prisma.payment.update({ where: { id: payment.id }, data: { sabpaisaPaymentId: gateway.paymentId, status: 'PENDING' } });
    const checkoutUrl = new URL(gateway.checkoutUrl);
    if (gateway.clientSecret) checkoutUrl.searchParams.set('clientSecret', gateway.clientSecret);
    return res.json({ checkoutUrl: checkoutUrl.toString(), clientTxnId: txnId, amountPaise: paidAmountPaise });
  } catch (error) { next(error); }
});

export async function verifyAndSettle(merchantTxnId: string) {
  const payment = await prisma.payment.findUnique({ where: { clientTxnId: merchantTxnId } });
  if (!payment) return { status: 'UNKNOWN' };
  if (payment.status === 'SUCCESS') return { status: 'SUCCESS', alreadySettled: true, payment };
  const baseUrl = process.env.SABPAISA_BASE_URL;
  if (!baseUrl || !process.env.SABPAISA_API_KEY || !process.env.SABPAISA_MERCHANT_ID) throw new Error('SabPaisa enquiry is not configured.');
  const response = await fetch(`${baseUrl.replace(/\/$/, '')}/api/v2/payments/enquiry`, {
    method: 'POST', headers: { 'X-Api-Key': process.env.SABPAISA_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientCode: process.env.SABPAISA_MERCHANT_ID, merchantTxnId }),
  });
  const enquiry = await response.json() as { status?: string; amountPaise?: number; amount?: number; gatewayFeePaise?: number; netSettlementPaise?: number; paymentMode?: string; paymentId?: string; txnId?: string; bankRrn?: string };
  if (!response.ok) throw new Error('SabPaisa could not verify the transaction.');
  const status = String(enquiry.status ?? '').toUpperCase();
  if (status === 'SUCCESS') {
    const paid = Number(enquiry.amountPaise ?? enquiry.amount);
    if (Number.isFinite(paid) && paid !== payment.paidAmountPaise) return { status: 'AMOUNT_MISMATCH', payment, observedAmountPaise: paid };
    await prisma.$transaction(async (tx) => {
      const changed = await tx.payment.updateMany({ where: { id: payment.id, status: { not: 'SUCCESS' } }, data: { status: 'SUCCESS', sabpaisaTxnId: enquiry.txnId ?? null, paymentMode: enquiry.paymentMode ?? null, receiptData: { clientTxnId: merchantTxnId, paymentId: enquiry.paymentId ?? payment.sabpaisaPaymentId, txnId: enquiry.txnId ?? null, paymentMode: enquiry.paymentMode ?? null, bankRrn: enquiry.bankRrn ?? null, amountPaise: payment.paidAmountPaise, paidAt: new Date().toISOString() } } });
      if (changed.count) {
        const previousSuccess = await tx.payment.count({ where: { userId: payment.userId, status: 'SUCCESS', id: { not: payment.id } } });
        await tx.userEvent.createMany({ data: [{ userId: payment.userId, kind: 'PAYMENT_COMPLETED', metadata: { clientTxnId: merchantTxnId } }, ...(previousSuccess > 0 ? [{ userId: payment.userId, kind: 'REPEAT_CUSTOMER', metadata: { clientTxnId: merchantTxnId } }] : [])] });
        await tx.user.update({ where: { id: payment.userId }, data: { scanCredits: { increment: 1 } } });
        if (payment.promoCodeId) await tx.promoCode.update({ where: { id: payment.promoCodeId }, data: { usedCount: { increment: 1 } } });
        const settings = await tx.platformSettings.findUnique({ where: { id: 'default' } });
        const referral = await tx.referralEvent.findUnique({ where: { refereeId: payment.userId } });
        if (settings?.referralEnabled && settings.paidScanReward > 0 && referral && !referral.paidScanRewarded) {
          const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
          const rewardsThisMonth = await tx.referralEvent.count({ where: { referrerId: referral.referrerId, paidScanRewarded: true, paidRewardedAt: { gte: monthStart } } });
          if (rewardsThisMonth < settings.monthlyRewardCap) {
            const claimed = await tx.referralEvent.updateMany({ where: { id: referral.id, paidScanRewarded: false }, data: { paidScanRewarded: true, paidRewardedAt: new Date(), rewardCredits: { increment: settings.paidScanReward }, payoutStatus: 'PAID_SCAN_REWARDED' } });
            if (claimed.count) await tx.user.update({ where: { id: referral.referrerId }, data: { scanCredits: { increment: settings.paidScanReward } } });
          }
        }
      }
    });
  } else if (['FAILED', 'ABORTED', 'CANCELLED', 'EXPIRED', 'TIMEOUT'].includes(status)) {
    await prisma.payment.updateMany({ where: { id: payment.id, status: { not: 'SUCCESS' } }, data: { status: 'FAILED' } });
  } else await prisma.payment.updateMany({ where: { id: payment.id, status: 'CREATED' }, data: { status: 'PENDING' } });
  const gatewayFee = Number(enquiry.gatewayFeePaise);
  const netSettlement = Number(enquiry.netSettlementPaise);
  return { status, payment, gatewayFeePaise: Number.isFinite(gatewayFee) ? gatewayFee : null, netSettlementPaise: Number.isFinite(netSettlement) ? netSettlement : null };
}

paymentRouter.get('/callback', rateLimit({ namespace: 'payment-return-verify', windowMs: 60_000, max: 30 }), async (req, res, next) => {
  try {
    const txn = String(req.query.merchantTxnId ?? req.query.merchant_txn_id ?? '');
    if (!/^\d{10,18}$/.test(txn)) return res.status(400).json({ error: 'Missing or invalid transaction identifier.' });
    const result = await verifyAndSettle(txn);
    return res.json({ status: result.status, merchantTxnId: txn, verifiedServerSide: true });
  } catch (error) { next(error); }
});

paymentRouter.post('/callback', rateLimit({ namespace: 'payment-return-verify', windowMs: 60_000, max: 30 }), async (req, res, next) => {
  try {
    const txn = String(req.body?.merchantTxnId ?? req.body?.merchant_txn_id ?? '');
    if (!/^\d{10,18}$/.test(txn)) return res.status(400).json({ error: 'Missing or invalid transaction identifier.' });
    const result = await verifyAndSettle(txn);
    return res.json({ status: result.status, merchantTxnId: txn, verifiedServerSide: true });
  } catch (error) { next(error); }
});

paymentRouter.post('/webhook', async (req, res, next) => {
  try {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body ?? {}));
    const header = String(req.header('x-sabpaisa-signature') ?? '');
    const [timestamp, received] = header.split('.', 2);
    const secret = process.env.SABPAISA_WEBHOOK_SECRET;
    if (!timestamp || !received || !secret || Math.abs(Date.now() - Number(timestamp)) > 300_000) return res.status(401).json({ error: 'Invalid or expired webhook signature.' });
    const expected = createHmac('sha256', secret).update(`${timestamp}.${raw.toString('utf8')}`).digest('base64');
    const left = Buffer.from(expected); const right = Buffer.from(received);
    if (left.length !== right.length || !timingSafeEqual(left, right)) return res.status(401).json({ error: 'Invalid webhook signature.' });
    const payload = JSON.parse(raw.toString('utf8')) as { event?: string; merchant_txn_id?: string };
    if (payload.merchant_txn_id && payload.event === 'payment.success') await verifyAndSettle(payload.merchant_txn_id);
    else if (payload.merchant_txn_id && ['payment.failed', 'payment.expired', 'payment.timeout'].includes(payload.event ?? '')) {
      await prisma.payment.updateMany({ where: { clientTxnId: payload.merchant_txn_id, status: { not: 'SUCCESS' } }, data: { status: 'FAILED' } });
    }
    return res.json({ status: 'received' });
  } catch (error) { next(error); }
});

paymentRouter.get('/mine', requireSession, async (req, res, next) => {
  try {
    const payments = await prisma.payment.findMany({ where: { userId: (req as SessionRequest).sessionUser!.id }, orderBy: { createdAt: 'desc' }, take: 200, select: { clientTxnId: true, sabpaisaTxnId: true, baseAmountPaise: true, discountPaise: true, paidAmountPaise: true, paymentMode: true, status: true, description: true, createdAt: true, updatedAt: true } });
    return res.json({ payments: payments.map((payment) => ({ ...payment, receiptUrl: payment.status === 'SUCCESS' ? `/api/payments/sabpaisa/${encodeURIComponent(payment.clientTxnId)}/receipt?format=pdf` : null })) });
  } catch (error) { next(error); }
});

paymentRouter.get('/:clientTxnId/receipt', requireSession, async (req, res, next) => {
  try {
    const payment = await prisma.payment.findFirst({ where: { clientTxnId: String(req.params.clientTxnId), userId: (req as SessionRequest).sessionUser!.id, status: 'SUCCESS' }, include: { user: { select: { fullName: true, email: true, billingProfile: true } } } });
    if (!payment) return res.status(404).json({ error: 'Verified payment receipt not found.' });
    const receipt = { transactionId: payment.clientTxnId, gatewayTransactionId: payment.sabpaisaTxnId, customer: payment.user.fullName, email: payment.user.email, baseAmount: payment.baseAmountPaise / 100, discount: payment.discountPaise / 100, paid: payment.paidAmountPaise / 100, currency: payment.currency, paymentMode: payment.paymentMode, description: payment.description, paidAt: payment.updatedAt };
    if (req.query.format === 'pdf') {
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="meridian-receipt-${payment.clientTxnId}.pdf"`);
      res.setHeader('Cache-Control', 'private, no-store');
      const pdf = new PDFDocument({ size: 'A4', margin: 58 });
      pdf.pipe(res);
      pdf.fillColor('#151923').fontSize(24).text('MERIDIAN', { characterSpacing: 1 });
      pdf.moveDown(0.35).fillColor('#8b7041').fontSize(10).text('PAYMENT RECEIPT', { characterSpacing: 1.4 });
      pdf.moveDown(2).fillColor('#151923').fontSize(12).text(`Receipt date: ${payment.updatedAt.toLocaleString('en-IN')}`);
      const billing = payment.user.billingProfile;
      pdf.moveDown().fontSize(11).fillColor('#535a66').text(`Customer: ${receipt.customer}\nEmail: ${receipt.email}${billing ? `\nBilling name: ${billing.billingName}\nBilling address: ${billing.billingAddress}${billing.gstin ? `\nGSTIN: ${billing.gstin}` : ''}` : ''}\nDescription: ${receipt.description}`);
      pdf.moveDown(1.5).fillColor('#151923').fontSize(11).text(`Client transaction ID: ${receipt.transactionId}\nSabPaisa transaction ID: ${receipt.gatewayTransactionId ?? 'Not provided'}\nPayment mode: ${receipt.paymentMode ?? 'Not provided'}\nStatus: SUCCESS`);
      pdf.moveDown(1.5).fontSize(11).text(`Base charge: INR ${receipt.baseAmount.toFixed(2)}\nPromo discount: INR ${receipt.discount.toFixed(2)}`);
      pdf.moveDown(0.5).fillColor('#8b7041').fontSize(18).text(`Paid: INR ${receipt.paid.toFixed(2)}`);
      pdf.moveDown(2).fillColor('#777d87').fontSize(9).text('This receipt confirms a payment verified with SabPaisa. Contact support for billing questions.');
      pdf.end();
      return;
    }
    return res.json({ receipt });
  } catch (error) { next(error); }
});
