import 'dotenv/config';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import multer from 'multer';
import { PrismaClient } from '@prisma/client';
import { authRouter } from './routes/auth.js';
import { publicRouter } from './routes/public.js';
import { analysisRouter } from './routes/analysis.js';
import { paymentRouter } from './routes/payments.js';
import { adminRouter } from './routes/admin.js';
import { isLocalDemoEnabled } from './services/localDemo.js';

export const prisma = new PrismaClient();
const app = express();
const origin = process.env.CLIENT_ORIGIN ?? 'http://localhost:5173';

if (process.env.NODE_ENV === 'production' && (process.env.JWT_SECRET?.length ?? 0) < 32) {
  throw new Error('Set a JWT_SECRET with at least 32 characters before starting the production API.');
}

app.disable('x-powered-by');
app.use(cors({ origin, credentials: true }));
app.use(cookieParser());
app.use('/api/payments/sabpaisa/webhook', express.raw({ type: 'application/json', limit: '1mb' }));
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false, limit: '2mb' }));
app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'meridian-api', demoMode: isLocalDemoEnabled() }));
app.use('/api/auth', authRouter);
app.use('/api/public', publicRouter);
app.use('/api/analyze', analysisRouter);
app.use('/api/payments/sabpaisa', paymentRouter);
app.use('/api/admin', adminRouter);

if (process.env.NODE_ENV === 'production') {
  const clientBuild = path.resolve(process.cwd(), 'dist');
  app.use(express.static(clientBuild, { index: false }));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || !req.accepts('html')) return next();
    res.sendFile(path.join(clientBuild, 'index.html'), (error) => { if (error) next(error); });
  });
}

app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (error instanceof multer.MulterError) return res.status(400).json({ error: error.message });
  console.error('[api]', error);
  if (isLocalDemoEnabled()) return res.status(503).json({ error: 'This feature needs a MongoDB connection. Local demo sign-in is temporary and does not save data.' });
  if (!process.env.DATABASE_URL) return res.status(503).json({ error: 'DATABASE_URL is missing. Set it in Render Environment, or set DEMO_MODE=true for a temporary dashboard preview.' });
  return res.status(500).json({ error: 'Unexpected server error. Please try again.' });
});

const port = Number(process.env.PORT ?? 4000);
app.listen(port, () => console.log(`Meridian API listening on :${port}`));
