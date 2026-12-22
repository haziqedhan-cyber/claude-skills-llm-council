import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';

export type Q = <T = any>(sql: string, params?: unknown[]) => Promise<T[]>;
export interface Db {
  /** Full-rights transaction. Only for sign-up, invitations, migrations and the reminder job. */
  admin<T>(fn: (q: Q) => Promise<T>): Promise<T>;
  /** Transaction limited by row level security to the household of this user. */
  asUser<T>(userId: string, fn: (q: Q) => Promise<T>): Promise<T>;
  raw: { pool?: pg.Pool; lite?: PGlite };
  close(): Promise<void>;
}
const INT8 = 20, DATE = 1082;

export async function openDb(cfg: { url?: string; dir?: string }): Promise<Db> {
  if (cfg.url) {
    const types = { getTypeParser: (oid: number, f?: any) => oid === INT8 ? Number : oid === DATE ? (v: string) => v : pg.types.getTypeParser(oid, f) } as pg.CustomTypesConfig;
    const pool = new pg.Pool({ connectionString: cfg.url, max: 8, types });
    pool.on('error', e => console.error('database connection error', (e as any).code ?? 'unknown'));
    const run = async <T>(fn: (q: Q) => Promise<T>, setup?: (q: Q) => Promise<void>) => {
      const cl = await pool.connect(); const q: Q = async (s, p) => (await cl.query(s, p as any[])).rows; let broken: Error | undefined;
      try { await q('BEGIN'); if (setup) await setup(q); const r = await fn(q); await q('COMMIT'); return r; }
      catch (e) { try { await q('ROLLBACK'); } catch (x) { broken = x as Error; } throw e; } finally { cl.release(broken); }
    };
    return { admin: fn => run(fn), asUser: (u, fn) => run(fn, q => scope(q, u)), raw: { pool }, close: () => pool.end() };
  }
  if (cfg.dir) fs.mkdirSync(cfg.dir, { recursive: true, mode: 0o700 });
  const lite = await PGlite.create({ dataDir: cfg.dir, parsers: { [INT8]: Number, [DATE]: v => v } });
  const run = <T>(fn: (q: Q) => Promise<T>, u?: string) => lite.transaction(async t => {
    const q: Q = async (s, p) => (await t.query(s, p as any[])).rows as any; if (u !== undefined) await scope(q, u); return fn(q);
  }) as Promise<any>;
  return { admin: fn => run(fn), asUser: (u, fn) => run(fn, u), raw: { lite }, close: () => lite.close() };
}
async function scope(q: Q, userId: string) {
  await q(`SELECT set_config('app.user_id', $1, true)`, [userId]);
  await q('SET LOCAL ROLE duitkita_app');
}

export async function migrate(db: Db): Promise<string[]> {
  const dir = path.join(import.meta.dirname, 'migrations'); const done: string[] = [];
  const exec = async (sql: string) => {
    if (db.raw.lite) await db.raw.lite.exec(sql);
    else { const c = await db.raw.pool!.connect(); try { await c.query(sql); } finally { c.release(); } }
  };
  await exec('CREATE TABLE IF NOT EXISTS schema_migration (name text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now())');
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
    const has = await db.admin(q => q('SELECT 1 FROM schema_migration WHERE name = $1', [f])); if (has.length) continue;
    await exec(`BEGIN; SELECT pg_advisory_xact_lock(724001);\n${fs.readFileSync(path.join(dir, f), 'utf8')}\nINSERT INTO schema_migration(name) VALUES ('${f}'); COMMIT;`).catch(async e => { await exec('ROLLBACK').catch(() => {}); throw e; });
    done.push(f);
  }
  return done;
}
