import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from './app.ts';
import { secretFor } from './auth.ts';
import { config } from './config.ts';
import { migrate, openDb } from './db.ts';
import { runReminders } from './push.ts';

if (config.databaseUrl && !config.secret) { console.error('AUTH_SECRET is required when DATABASE_URL is set. Create one with: openssl rand -base64 48'); process.exit(1); }
const db = await openDb({ url: config.databaseUrl, dir: config.dataDir }); await migrate(db);
const setupCode = config.setupCode ?? await secretFor(db, 'setup', () => randomBytes(5).toString('hex'));
const app = await createApp(db, { appUrl: config.appUrl, secret: config.secret, setupCode });
const dist = path.relative(process.cwd(), path.join(config.root, 'dist')) || '.';
app.use('/assets/*', async (c, next) => { await next(); if (c.res.ok) c.res.headers.set('Cache-Control', 'public, max-age=31536000, immutable'); });
app.use('*', serveStatic({ root: dist }));
app.get('*', c => { try { c.header('Cache-Control', 'no-cache'); return c.html(fs.readFileSync(path.join(config.root, 'dist/index.html'), 'utf8')); } catch { return c.text('Run "npm run build" first.', 500); } });
const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, i => console.log(`Duit Kita is running at ${config.appUrl ?? `http://localhost:${i.port}`}\nDatabase: ${config.databaseUrl ? 'Postgres' : 'local file storage'}`));
if (!(await db.admin(q => q('SELECT 1 FROM household LIMIT 1'))).length) console.log(`First-time setup code: ${setupCode}`);

// Reminders go out after 9 am in Kuala Lumpur, once a day per opted-in device.
const tick = () => { if ((new Date().getUTCHours() + 8) % 24 >= 9) runReminders(db, config.appUrl?.startsWith('https://') ? config.appUrl : 'https://duit-kita.invalid').catch(e => console.error('reminders failed', e?.code ?? e?.name)); };
const timer = setInterval(tick, 15 * 60_000); setTimeout(tick, 10_000).unref();
let stopping = false; const stop = () => { if (stopping) return; stopping = true; clearInterval(timer); server.close(); (server as any).closeAllConnections?.(); db.close().finally(() => process.exit(0)); };
process.on('SIGINT', stop); process.on('SIGTERM', stop);
