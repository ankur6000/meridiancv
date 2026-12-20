import { prisma } from '../index.js';

export async function canUseDailyAiTool(userId: string) {
  const settings = await prisma.platformSettings.findUnique({ where: { id: 'default' }, select: { aiDailyCap: true } });
  const limit = settings?.aiDailyCap ?? 12;
  const since = new Date();
  since.setUTCHours(0, 0, 0, 0);
  const used = await prisma.userEvent.count({ where: { userId, kind: 'AI_TOOL_USED', createdAt: { gte: since } } });
  return { allowed: used < limit, used, limit };
}

export async function recordAiToolUsage(userId: string, tool: string) {
  await prisma.userEvent.create({ data: { userId, kind: 'AI_TOOL_USED', metadata: { tool } } });
}
