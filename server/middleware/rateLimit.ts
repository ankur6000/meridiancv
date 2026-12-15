import type { Request, Response, NextFunction } from 'express';

type Bucket = { count: number; resetAt: number };
export function rateLimit({ windowMs, max, namespace }: { windowMs: number; max: number; namespace: string }) {
  const buckets = new Map<string, Bucket>();
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const key = `${namespace}:${req.ip ?? req.socket.remoteAddress ?? 'unknown'}`;
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) { bucket = { count: 0, resetAt: now + windowMs }; buckets.set(key, bucket); }
    bucket.count++;
    if (buckets.size > 5_000) for (const [id, value] of buckets) if (value.resetAt <= now) buckets.delete(id);
    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, max - bucket.count)));
    if (bucket.count > max) { res.setHeader('Retry-After', String(Math.ceil((bucket.resetAt - now) / 1000))); return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and retry.' }); }
    next();
  };
}
