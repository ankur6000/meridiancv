import { prisma } from '../index.js';

export async function blocklistReason(input: { ip?: string; email?: string; referralCode?: string }) {
  const settings = await prisma.platformSettings.findUnique({ where: { id: 'default' }, select: { featureFlags: true } });
  if ((settings?.featureFlags as Record<string, boolean> | undefined)?.abuseProtection === false) return null;
  const rules = await prisma.blocklistRule.findMany({ where: { active: true }, select: { type: true, value: true, reason: true } });
  const domain = input.email?.toLowerCase().split('@').pop();
  const referralCode = input.referralCode?.toUpperCase();
  return rules.find((rule) =>
    rule.type === 'IP' && !!input.ip && rule.value.trim() === input.ip
    || rule.type === 'EMAIL_DOMAIN' && !!domain && rule.value.trim().replace(/^@/, '').toLowerCase() === domain
    || rule.type === 'REFERRAL_CODE' && !!referralCode && rule.value.trim().toUpperCase() === referralCode,
  )?.reason ?? null;
}
