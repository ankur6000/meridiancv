import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  await prisma.pricingConfig.upsert({ where: { id: 'default' }, create: { id: 'default', amountPaise: 500, description: 'Complete AI ATS deep audit + job match' }, update: {} });
  if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
    const email = process.env.ADMIN_EMAIL.toLowerCase();
    const passwordHash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 12);
    await prisma.user.upsert({ where: { email }, create: { fullName: 'Meridian Administrator', email, passwordHash, emailVerified: true, role: 'ADMIN', loginType: 'EMAIL' }, update: { role: 'ADMIN', emailVerified: true, passwordHash } });
    console.info(`Administrator provisioned: ${email}`);
  }
  if (process.env.NODE_ENV !== 'production') {
    const demoAccounts = [
      { email: 'test@gmail.com', fullName: 'Demo User', role: 'USER' as const, scanCredits: 3 },
      { email: 'admin@gmail.com', fullName: 'Demo Administrator', role: 'ADMIN' as const, scanCredits: 0 },
    ];
    const passwordHash = await bcrypt.hash('001', 12);
    for (const account of demoAccounts) {
      await prisma.user.upsert({
        where: { email: account.email },
        create: { ...account, passwordHash, emailVerified: true, loginType: 'EMAIL' },
        update: { ...account, passwordHash, emailVerified: true, loginType: 'EMAIL' },
      });
      console.info(`Development demo account provisioned: ${account.email} (${account.role})`);
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => prisma.$disconnect());
