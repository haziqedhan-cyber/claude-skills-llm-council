import path from 'node:path';
const root = path.join(import.meta.dirname, '..');
try { process.loadEnvFile(path.join(root, '.env')); } catch { /* .env is optional */ }
export const config = {
  root, port: Number(process.env.PORT || 3000), host: process.env.HOST || '127.0.0.1', databaseUrl: process.env.DATABASE_URL || undefined,
  dataDir: path.resolve(root, process.env.DATA_DIR || 'data/db'), appUrl: process.env.APP_URL?.replace(/\/$/, '') || undefined, setupCode: process.env.SETUP_CODE || undefined, secret: process.env.AUTH_SECRET || undefined,
};
