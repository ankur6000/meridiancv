import { unlink } from 'node:fs/promises';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';

let running = false;
export async function runAutoPurge(prisma: PrismaClient) {
  if (running) return 0;
  running = true;
  let removed = 0;
  try {
    const settings = await prisma.userPrivacySettings.findMany({ where: { retentionDays: { not: null } }, select: { userId: true, retentionDays: true } });
    const root = path.resolve(process.env.UPLOAD_DIR ?? './storage/uploads');
    for (const preference of settings) {
      if (!preference.retentionDays) continue;
      const before = new Date(Date.now() - preference.retentionDays * 86_400_000);
      const assets = await prisma.resumeAsset.findMany({ where: { userId: preference.userId, createdAt: { lt: before } }, select: { id: true, storageKey: true, correctedKey: true } });
      for (const asset of assets) {
        for (const key of [asset.storageKey, asset.correctedKey].filter((value): value is string => Boolean(value))) {
          const file = path.resolve(root, key);
          if (!file.startsWith(root + path.sep)) continue;
          try { await unlink(file); } catch { /* File bytes may have already expired outside this process. */ }
        }
        await prisma.resumeAsset.deleteMany({ where: { id: asset.id } });
        removed++;
      }
    }
    await prisma.systemJobLog.create({ data: { job: 'CV_AUTO_PURGE', status: 'SUCCESS', itemsAffected: removed, detail: { scannedAccounts: settings.length } } });
    return removed;
  } catch (error) {
    try { await prisma.systemJobLog.create({ data: { job: 'CV_AUTO_PURGE', status: 'ERROR', itemsAffected: removed, detail: { message: error instanceof Error ? error.message.slice(0, 500) : 'Unknown error' } } }); } catch { /* Preserve the original cleanup result if telemetry storage is also unavailable. */ }
    throw error;
  } finally { running = false; }
}
