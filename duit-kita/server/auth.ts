import { betterAuth } from 'better-auth';
import { Kysely, PGliteDialect } from 'kysely';
import { randomBytes } from 'node:crypto';
import type { Db } from './db.ts';

export async function secretFor(db: Db, name: string, make: () => string): Promise<string> {
  return db.admin(async q => {
    await q('INSERT INTO app_secret(name, value) VALUES ($1, $2) ON CONFLICT DO NOTHING', [name, make()]);
    return (await q<{ value: string }>('SELECT value FROM app_secret WHERE name = $1', [name]))[0].value;
  });
}
export async function makeAuth(db: Db, cfg: { appUrl?: string; secret?: string }) {
  const secret = cfg.secret ?? (await secretFor(db, 'auth', () => randomBytes(48).toString('base64url')));
  const database = db.raw.pool ?? { db: new Kysely<any>({ dialect: new PGliteDialect({ pglite: db.raw.lite! as any }) }), type: 'postgres' as const, transaction: false };
  return betterAuth({
    database: database as any, secret, baseURL: cfg.appUrl ?? 'http://localhost:3000', basePath: '/api/auth', telemetry: { enabled: false }, logger: { level: 'error' },
    trustedOrigins: async req => { const o = req?.headers.get('origin'), h = req?.headers.get('host'); return o && h && sameHost(o, h) ? [o] : []; },
    emailAndPassword: { enabled: true, minPasswordLength: 10, maxPasswordLength: 128, autoSignIn: true, revokeSessionsOnPasswordReset: true },
    session: { expiresIn: 60 * 60 * 24 * 30, updateAge: 60 * 60 * 24 },
    advanced: { useSecureCookies: !!cfg.appUrl?.startsWith('https://'), cookiePrefix: 'duitkita', defaultCookieAttributes: { sameSite: 'lax', httpOnly: true } },
    rateLimit: { enabled: false }, // the app applies its own limiter per email and per connection
  });
}
export type Auth = Awaited<ReturnType<typeof makeAuth>>;
export function sameHost(origin: string, host: string) { try { return new URL(origin).host === host; } catch { return false; } }

/** Small sliding-window limiter for sign-in, set-up and invitation codes. */
export class Limiter {
  private hits = new Map<string, number[]>(); private max: number; private windowMs: number;
  constructor(max: number, windowMs: number) { this.max = max; this.windowMs = windowMs; }
  blocked(key: string) { const now = Date.now(); const h = (this.hits.get(key) ?? []).filter(t => now - t < this.windowMs); this.hits.set(key, h); if (this.hits.size > 5000) this.hits.clear(); return h.length >= this.max; }
  fail(key: string) { this.hits.set(key, [...(this.hits.get(key) ?? []), Date.now()]); }
  clear(key: string) { this.hits.delete(key); }
}
