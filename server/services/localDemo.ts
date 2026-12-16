import { hasMongoDatabaseUrl } from './databaseConfig.js';

export const localDemoAccounts = [
  { id: 'local-demo-user', fullName: 'Demo User', email: 'test@gmail.com', password: '001', role: 'USER' as const, status: 'ACTIVE' as const, scanCredits: 3 },
  { id: 'local-demo-admin', fullName: 'Demo Administrator', email: 'admin@gmail.com', password: '001', role: 'ADMIN' as const, status: 'ACTIVE' as const, scanCredits: 0 },
];

export function isLocalDemoEnabled() {
  return process.env.DEMO_MODE === 'true' || (process.env.NODE_ENV !== 'production' && !hasMongoDatabaseUrl());
}

export function getLocalDemoAccountById(id: string) {
  return localDemoAccounts.find((account) => account.id === id);
}
