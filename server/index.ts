import 'dotenv/config';
import { createServer } from 'node:http';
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
import { phase2Router } from './routes/phase2.js';
import { phase2AdminRouter } from './routes/phase2Admin.js';
import { isLocalDemoEnabled } from './services/localDemo.js';
import { hasMongoDatabaseUrl } from './services/databaseConfig.js';
import { runAutoPurge } from './services/retention.js';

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
app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'meridian-api', demoMode: isLocalDemoEnabled(), databaseConfigured: hasMongoDatabaseUrl() }));
app.use('/api/auth', authRouter);
app.use('/api/public', publicRouter);
app.use('/api/analyze', analysisRouter);
app.use('/api/payments/sabpaisa', paymentRouter);
app.use('/api/admin', adminRouter);
app.use('/api/phase2', phase2Router);
app.use('/api/admin/phase2', phase2AdminRouter);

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
  if (error instanceof Error && error.name === 'PrismaClientInitializationError') {
    console.error('[api] MongoDB connection failed. Check the DATABASE_URL setting in Render.');
    return res.status(503).json({ error: isLocalDemoEnabled() ? 'This feature needs a MongoDB connection. The demo workspace is read-only.' : 'MongoDB could not be reached. Check the DATABASE_URL setting in Render and confirm your Atlas network access list.' });
  }
  console.error('[api]', error);
  if (isLocalDemoEnabled()) return res.status(503).json({ error: 'This feature needs a MongoDB connection. Local demo sign-in is temporary and does not save data.' });
  if (!hasMongoDatabaseUrl()) return res.status(503).json({ error: 'MongoDB Atlas is not connected. In Render, replace DATABASE_URL with the connection string copied from your Atlas cluster.' });
  return res.status(500).json({ error: 'Unexpected server error. Please try again.' });
});

const configuredPort = Number(process.env.PORT);
const port = Number.isInteger(configuredPort) && configuredPort > 0 && configuredPort <= 65535
  ? configuredPort
  : process.env.NODE_ENV === 'production' ? 10000 : 4000;
const server = createServer(app);
server.keepAliveTimeout = 65_000;
server.headersTimeout = 70_000;
server.on('error', (error) => {
  console.error('[server] HTTP listener failed:', error);
  process.exitCode = 1;
});
server.listen(port, '0.0.0.0', () => console.log(`Meridian API listening on 0.0.0.0:${port} (Node ${process.version})`));
const shutdown = (signal: string) => {
  console.log(`[server] ${signal} received; draining HTTP requests.`);
  server.close((error) => {
    if (error) { console.error('[server] HTTP shutdown failed:', error); process.exitCode = 1; }
    void prisma.$disconnect().catch((disconnectError) => console.error('[server] Database disconnect failed:', disconnectError));
  });
  server.closeIdleConnections();
};
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
if (hasMongoDatabaseUrl() && !isLocalDemoEnabled()) {
  const runPurge = () => { void runAutoPurge(prisma).catch((error) => console.error('[retention] CV purge failed:', error instanceof Error ? error.message : error)); };
  runPurge();
  const purgeTimer = setInterval(runPurge, 6 * 60 * 60 * 1000);
  purgeTimer.unref();
}
