import { Router, type NextFunction, type Request, type Response } from 'express';
import bcrypt from 'bcryptjs';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '../index.js';
import { clearSession, issueSession, optionalSession, type SessionRequest } from '../middleware/auth.js';
import { sendTransactionalEmail } from '../services/email.js';
import { getLocalDemoAccountById, isLocalDemoEnabled, localDemoAccounts } from '../services/localDemo.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { hasMongoDatabaseUrl, mongoSetupMessage } from '../services/databaseConfig.js';
import { blocklistReason } from '../services/blocklist.js';

export const authRouter = Router();
authRouter.use(rateLimit({ namespace: 'auth', windowMs: 15 * 60 * 1000, max: 35 }));
authRouter.use((req, res, next) => {
  if (isLocalDemoEnabled()) {
    if (['/login', '/admin/login', '/me', '/logout'].includes(req.path)) return next();
    return res.status(503).json({ error: 'Account creation and profile changes need MongoDB Atlas. The demo workspace supports sign-in only.' });
  }
  if (hasMongoDatabaseUrl() || req.path === '/logout') return next();
  return res.status(503).json({ error: mongoSetupMessage });
});
const emailSchema = z.string().trim().email().max(255).transform((value) => value.toLowerCase());
const registration = z.object({
  fullName: z.string().trim().min(2).max(100),
  currentRole: z.string().trim().min(2).max(100), targetIndustry: z.string().trim().min(2).max(100),
  experienceYears: z.coerce.number().min(0).max(60), email: emailSchema, password: z.string().min(10).max(100),
  phone: z.string().transform((value) => value.replace(/[\s()-]/g, '')).pipe(z.string().regex(/^\+[1-9]\d{7,14}$/)), street: z.string().trim().min(3).max(180),
  city: z.string().trim().min(2).max(100), state: z.string().trim().min(2).max(100), postalCode: z.string().trim().min(4).max(12),
  referralCode: z.string().trim().toUpperCase().regex(/^[A-F0-9]{10}$/).optional(),
});
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

async function createReferralCode() {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = randomBytes(5).toString('hex').toUpperCase();
    if (!await prisma.user.findUnique({ where: { referralCode: code }, select: { id: true } })) return code;
  }
  throw new Error('Could not create a unique referral code. Please retry.');
}

async function attachVerifiedReferral(code: string | undefined, refereeId: string) {
  if (!code) return;
  const settings = await prisma.platformSettings.findUnique({ where: { id: 'default' } });
  const referrer = await prisma.user.findUnique({ where: { referralCode: code }, select: { id: true } });
  if (!settings?.referralEnabled || !referrer || referrer.id === refereeId) return;
  const reward = settings.signupReward;
  await prisma.$transaction(async (tx) => {
    const prior = await tx.referralEvent.findUnique({ where: { refereeId }, select: { id: true } });
    if (prior) return;
    await tx.referralEvent.create({ data: { code, referrerId: referrer.id, refereeId, rewardCredits: reward, signupRewarded: reward > 0, payoutStatus: reward > 0 ? 'SIGNUP_REWARDED' : 'PENDING' } });
    if (reward > 0) await tx.user.update({ where: { id: referrer.id }, data: { scanCredits: { increment: reward } } });
  });
}

async function issueCode(email: string, purpose: string) {
  const code = String(randomInt(100000, 1000000));
  await prisma.verificationCode.create({ data: { email, codeHash: hash(code), purpose, expiresAt: new Date(Date.now() + 15 * 60 * 1000) } });
  await sendTransactionalEmail(email, purpose === 'VERIFY' ? 'Verify your Meridian account' : 'Reset your Meridian password',
    `<p>Your Meridian verification code is <strong>${code}</strong>.</p><p>It expires in 15 minutes. If you did not request this, you can ignore this email.</p>`);
  return code;
}

authRouter.post('/register', async (req, res, next) => {
  try {
    const parsed = registration.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Please complete every required profile field.', fields: parsed.error.flatten().fieldErrors });
    const input = parsed.data;
    if (await blocklistReason({ ip: req.ip, email: input.email, referralCode: input.referralCode })) return res.status(403).json({ error: 'We could not create this account. Contact support if you need help.' });
    if (await prisma.user.findUnique({ where: { email: input.email }, select: { id: true } })) return res.status(409).json({ error: 'An account with this email already exists.' });
    const { referralCode, ...profile } = input;
    const referrer = referralCode ? await prisma.user.findUnique({ where: { referralCode }, select: { id: true } }) : null;
    const user = await prisma.user.create({ data: { ...profile, referralCode: await createReferralCode(), passwordHash: await bcrypt.hash(input.password, 12), loginType: 'EMAIL' } });
    void prisma.userEvent.create({ data: { userId: user.id, kind: 'REGISTERED' } }).catch(() => undefined);
    let devOtp: string | undefined;
    try {
      const code = await issueCode(user.email, 'VERIFY'); if (process.env.NODE_ENV !== 'production' && !process.env.RESEND_API_KEY) devOtp = code;
      if (referrer && referrer.id !== user.id) await prisma.referralEvent.create({ data: { code: referralCode!, referrerId: referrer.id, refereeId: user.id, payoutStatus: 'SIGNUP_PENDING' } });
    }
    catch (error) { await prisma.user.delete({ where: { id: user.id } }); throw error; }
    return res.status(201).json({ needsVerification: true, email: user.email, ...(devOtp ? { devOtp } : {}) });
  } catch (error) { next(error); }
});

authRouter.post('/verify-email', async (req, res, next) => {
  try {
    const input = z.object({ email: emailSchema, code: z.string().regex(/^\d{6}$/) }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Enter a valid email and six-digit code.' });
    const record = await prisma.verificationCode.findFirst({ where: { email: input.data.email, purpose: 'VERIFY', usedAt: null, expiresAt: { gt: new Date() } }, orderBy: { createdAt: 'desc' } });
    if (!record || record.codeHash !== hash(input.data.code)) return res.status(400).json({ error: 'That code is invalid or expired.' });
    const user = await prisma.$transaction(async (tx) => {
      const verified = await tx.user.update({ where: { email: input.data.email }, data: { emailVerified: true } });
      const referral = await tx.referralEvent.findUnique({ where: { refereeId: verified.id } });
      const settings = await tx.platformSettings.findUnique({ where: { id: 'default' } });
      if (referral?.payoutStatus === 'SIGNUP_PENDING' && settings?.referralEnabled && settings.signupReward > 0) {
        const claimed = await tx.referralEvent.updateMany({ where: { id: referral.id, payoutStatus: 'SIGNUP_PENDING' }, data: { payoutStatus: 'SIGNUP_REWARDED', signupRewarded: true, rewardCredits: { increment: settings.signupReward } } });
        if (claimed.count) await tx.user.update({ where: { id: referral.referrerId }, data: { scanCredits: { increment: settings.signupReward } } });
      }
      return verified;
    });
    await prisma.verificationCode.update({ where: { id: record.id }, data: { usedAt: new Date() } });
    issueSession(res, user);
    return res.json({ user: { id: user.id, fullName: user.fullName, email: user.email, role: user.role } });
  } catch (error) { next(error); }
});

const login = (adminOnly = false) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    const input = z.object({ email: emailSchema, password: z.string().min(1).max(100) }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: adminOnly ? 'Enter your administrator email and password.' : 'Enter your email and password.' });
    if (isLocalDemoEnabled()) {
      const demoUser = localDemoAccounts.find((account) => account.email === input.data.email);
      if (!demoUser || demoUser.password !== input.data.password || (adminOnly && demoUser.role !== 'ADMIN')) {
        return res.status(401).json({ error: adminOnly ? 'Administrator email or password is incorrect.' : 'Email or password is incorrect.' });
      }
      issueSession(res, demoUser);
      return res.json({ user: { id: demoUser.id, fullName: demoUser.fullName, email: demoUser.email, role: demoUser.role, status: demoUser.status, scanCredits: demoUser.scanCredits } });
    }
    const user = await prisma.user.findUnique({ where: { email: input.data.email } });
    if (!user?.passwordHash || !await bcrypt.compare(input.data.password, user.passwordHash) || (adminOnly && user.role !== 'ADMIN')) return res.status(401).json({ error: adminOnly ? 'Administrator email or password is incorrect.' : 'Email or password is incorrect.' });
    if (!user.emailVerified) return res.status(403).json({ error: 'Verify your email before signing in.' });
    if (user.status !== 'ACTIVE') return res.status(423).json({ error: user.status === 'FROZEN' ? `Account frozen — ${user.freezeReason ?? 'Contact support.'}` : 'This account is unavailable. Contact support.' });
    issueSession(res, user);
    return res.json({ user: { id: user.id, fullName: user.fullName, email: user.email, role: user.role } });
  } catch (error) { next(error); }
};
authRouter.post('/login', login());
authRouter.post('/admin/login', login(true));

authRouter.post('/google', async (req, res, next) => {
  try {
    const input = z.object({ credential: z.string().min(20), referralCode: z.string().trim().toUpperCase().regex(/^[A-F0-9]{10}$/).optional() }).safeParse(req.body);
    if (!input.success || !process.env.GOOGLE_CLIENT_ID) return res.status(400).json({ error: 'Google sign-in is not configured.' });
    const response = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(input.data.credential)}`);
    if (!response.ok) return res.status(401).json({ error: 'Google identity could not be verified.' });
    const identity = await response.json() as { aud?: string; sub?: string; email?: string; email_verified?: string; name?: string };
    if (identity.aud !== process.env.GOOGLE_CLIENT_ID || identity.email_verified !== 'true' || !identity.email || !identity.sub) return res.status(401).json({ error: 'Google identity could not be verified.' });
    const email = identity.email.toLowerCase();
    if (await blocklistReason({ ip: req.ip, email, referralCode: input.data.referralCode })) return res.status(403).json({ error: 'We could not sign in with this account. Contact support if you need help.' });
    const linked = await prisma.googleIdentity.findUnique({ where: { subject: identity.sub }, include: { user: true } });
    let user = linked?.user ?? await prisma.user.findUnique({ where: { email } });
    if (!user) {
      user = await prisma.user.create({ data: { email, fullName: identity.name ?? 'New member', emailVerified: true, loginType: 'GOOGLE', referralCode: await createReferralCode(), googleIdentity: { create: { subject: identity.sub } } } });
      void prisma.userEvent.create({ data: { userId: user.id, kind: 'REGISTERED' } }).catch(() => undefined);
      await attachVerifiedReferral(input.data.referralCode, user.id);
    } else if (!linked) {
      try { user = await prisma.user.update({ where: { id: user.id }, data: { emailVerified: true, loginType: 'GOOGLE', googleIdentity: { create: { subject: identity.sub } } } }); }
      catch (error) {
        const racedLink = await prisma.googleIdentity.findUnique({ where: { subject: identity.sub }, include: { user: true } });
        if (!racedLink) throw error;
        user = racedLink.user;
      }
    }
    if (user.status !== 'ACTIVE') return res.status(423).json({ error: user.status === 'FROZEN' ? `Account frozen — ${user.freezeReason ?? 'Contact support.'}` : 'This account is unavailable.' });
    issueSession(res, user);
    return res.json({ user: { id: user.id, fullName: user.fullName, email: user.email, role: user.role }, onboardingRequired: !user.phone || !user.street || !user.city || !user.state || !user.postalCode });
  } catch (error) { next(error); }
});

authRouter.patch('/profile', async (req, res, next) => {
  try {
    await optionalSession(req as SessionRequest, res, () => undefined);
    const session = (req as SessionRequest).sessionUser;
    if (!session) return res.status(401).json({ error: 'Sign in to continue.' });
    const input = registration.omit({ email: true, password: true }).partial({ currentRole: true, targetIndustry: true, experienceYears: true }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Complete your profile details before continuing.', fields: input.error.flatten().fieldErrors });
    const user = await prisma.user.update({ where: { id: session.id }, data: input.data });
    return res.json({ user: { id: user.id, fullName: user.fullName, email: user.email, role: user.role } });
  } catch (error) { next(error); }
});

authRouter.post('/forgot-password', async (req, res, next) => {
  try {
    const input = z.object({ email: emailSchema }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Enter a valid email address.' });
    const user = await prisma.user.findUnique({ where: { email: input.data.email }, select: { id: true, email: true, passwordHash: true } });
    let devOtp: string | undefined;
    if (user?.passwordHash) { const code = await issueCode(user.email, 'RESET'); if (process.env.NODE_ENV !== 'production' && !process.env.RESEND_API_KEY) devOtp = code; }
    return res.json({ message: 'If an email account exists, a reset code has been sent.', ...(devOtp ? { devOtp } : {}) });
  } catch (error) { next(error); }
});

authRouter.post('/reset-password', async (req, res, next) => {
  try {
    const input = z.object({ email: emailSchema, code: z.string().regex(/^\d{6}$/), password: z.string().min(10).max(100) }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Enter a valid code and a password with at least 10 characters.' });
    const record = await prisma.verificationCode.findFirst({ where: { email: input.data.email, purpose: 'RESET', usedAt: null, expiresAt: { gt: new Date() } }, orderBy: { createdAt: 'desc' } });
    if (!record || record.codeHash !== hash(input.data.code)) return res.status(400).json({ error: 'That code is invalid or expired.' });
    await prisma.user.update({ where: { email: input.data.email }, data: { passwordHash: await bcrypt.hash(input.data.password, 12) } });
    await prisma.verificationCode.update({ where: { id: record.id }, data: { usedAt: new Date() } });
    return res.json({ message: 'Password updated. You can now sign in.' });
  } catch (error) { next(error); }
});

authRouter.get('/me', async (req, res, next) => {
  try {
    await optionalSession(req as SessionRequest, res, () => undefined);
    const session = (req as SessionRequest).sessionUser;
    if (!session) return res.json({ user: null });
    if (isLocalDemoEnabled()) {
      const demoUser = getLocalDemoAccountById(session.id);
      if (!demoUser) return res.json({ user: null });
      return res.json({ user: { id: demoUser.id, fullName: demoUser.fullName, email: demoUser.email, role: demoUser.role, status: demoUser.status, freezeReason: null, scanCredits: demoUser.scanCredits, phone: null, street: null, city: null, state: null, postalCode: null } });
    }
    const user = await prisma.user.findUnique({ where: { id: session.id }, select: { id: true, fullName: true, email: true, role: true, status: true, freezeReason: true, scanCredits: true, phone: true, street: true, city: true, state: true, postalCode: true } });
    return res.json({ user });
  } catch (error) { next(error); }
});

authRouter.post('/logout', (_req, res) => { clearSession(res); return res.json({ ok: true }); });
