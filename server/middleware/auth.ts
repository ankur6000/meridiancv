import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { prisma } from '../index.js';
import { getLocalDemoAccountById, isLocalDemoEnabled } from '../services/localDemo.js';

export type SessionRequest = Request & { sessionUser?: { id: string; role: 'USER' | 'ADMIN'; status: 'ACTIVE' | 'FROZEN' | 'BLOCKED' } };
const cookieName = 'meridian_session';

export function issueSession(res: Response, user: { id: string }) {
  const token = jwt.sign({ sub: user.id }, process.env.JWT_SECRET ?? 'dev-only-change-this-secret', { expiresIn: '7d' });
  res.cookie(cookieName, token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/', maxAge: 7 * 24 * 60 * 60 * 1000 });
}

export function clearSession(res: Response) {
  res.clearCookie(cookieName, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/' });
}

export async function optionalSession(req: SessionRequest, _res: Response, next: NextFunction) {
  try {
    const token = req.cookies?.[cookieName] as string | undefined;
    if (token) {
      const payload = jwt.verify(token, process.env.JWT_SECRET ?? 'dev-only-change-this-secret') as jwt.JwtPayload;
      if (payload.sub) {
        if (isLocalDemoEnabled()) {
          const demoUser = getLocalDemoAccountById(String(payload.sub));
          if (demoUser) req.sessionUser = { id: demoUser.id, role: demoUser.role, status: demoUser.status };
        } else {
          const user = await prisma.user.findUnique({ where: { id: String(payload.sub) }, select: { id: true, role: true, status: true } });
          if (user) req.sessionUser = user;
        }
      }
    }
    next();
  } catch { next(); }
}

export async function requireSession(req: SessionRequest, res: Response, next: NextFunction) {
  await optionalSession(req, res, () => undefined);
  if (!req.sessionUser) return res.status(401).json({ error: 'Sign in to continue.' });
  if (req.sessionUser.status === 'BLOCKED') return res.status(403).json({ error: 'This account is unavailable. Contact support.' });
  if (req.sessionUser.status === 'FROZEN') return res.status(423).json({ error: 'Account frozen', reason: 'Your account is temporarily frozen. Contact support for assistance.' });
  next();
}

export async function requireAdmin(req: SessionRequest, res: Response, next: NextFunction) {
  await requireSession(req, res, () => undefined);
  if (res.headersSent) return;
  if (req.sessionUser?.role !== 'ADMIN') return res.status(403).json({ error: 'Administrator access required.' });
  next();
}
