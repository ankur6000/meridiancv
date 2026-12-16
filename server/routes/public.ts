import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../index.js';
import { sendTransactionalEmail } from '../services/email.js';
import { hasMongoDatabaseUrl } from '../services/databaseConfig.js';
import { isLocalDemoEnabled } from '../services/localDemo.js';

export const publicRouter = Router();
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!));

publicRouter.get('/pricing', async (_req, res, next) => {
  try {
    if (!hasMongoDatabaseUrl() || isLocalDemoEnabled()) return res.json({ amount: 5, amountPaise: 500, currency: 'INR', description: 'Complete AI ATS deep audit + job match', configured: false });
    const config = await prisma.pricingConfig.upsert({ where: { id: 'default' }, create: { id: 'default' }, update: {} });
    return res.json({ amount: config.amountPaise / 100, amountPaise: config.amountPaise, currency: config.currency, description: config.description, updatedAt: config.updatedAt });
  } catch (error) { next(error); }
});

publicRouter.get('/info', (_req, res) => res.json({
  name: 'Meridian', contactName: process.env.CONTACT_NAME ?? 'Ankur Upadhyay', supportEmail: process.env.SUPPORT_EMAIL || 'upadhyayankur303@gmail.com',
  businessAddress: process.env.BUSINESS_ADDRESS || 'Bamunara, Purbachal, Durgapur 12, PIN 713212',
  legalName: process.env.BUSINESS_LEGAL_NAME ?? '', grievanceOfficer: process.env.GRIEVANCE_OFFICER_NAME ?? 'Ankur Upadhyay',
  grievanceTitle: process.env.GRIEVANCE_OFFICER_TITLE ?? 'Grievance Officer', grievanceEmail: process.env.GRIEVANCE_EMAIL || 'upadhyayankur303@gmail.com',
}));

publicRouter.post('/contact', async (req, res, next) => {
  try {
    const input = z.object({ name: z.string().trim().min(2).max(100), email: z.string().email().max(255), subject: z.string().trim().min(3).max(140), message: z.string().trim().min(10).max(4000) }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Please check your contact form and try again.' });
    const support = process.env.SUPPORT_EMAIL || 'upadhyayankur303@gmail.com';
    await Promise.all([
      sendTransactionalEmail(support, `Website enquiry: ${input.data.subject.replace(/[\r\n]/g, ' ')}`, `<p>From: ${escapeHtml(input.data.name)} (${escapeHtml(input.data.email)})</p><p>${escapeHtml(input.data.message)}</p>`),
      sendTransactionalEmail(input.data.email, 'We received your Meridian enquiry', '<p>Your message has been received. Our support team will follow up.</p>'),
    ]);
    return res.status(202).json({ ok: true, message: 'Your message has been sent.' });
  } catch (error) { next(error); }
});
