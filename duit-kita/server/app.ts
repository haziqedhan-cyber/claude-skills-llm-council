import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { compress } from 'hono/compress';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import readXlsx from 'read-excel-file/node';
import { z } from 'zod';
import { groupChecklist, readBudget, readCards, readChecklist, type Sheet } from '../shared/checklist.ts';
import { exportCsv, guessMapping, parseCsv, proposeRows, readLines, statementWarnings } from '../shared/csv.ts';
import { isDay, shortMonth, todayKL } from '../shared/dates.ts';
import { ctx, findTask, type Task } from '../shared/engine.ts';
import { fmt } from '../shared/money.ts';
import { day, docSchemas, emptyTx, id as idSchema, month, sen, simChange, taskPatch, txInput, type Doc, type DocType, type State, type TxInput } from '../shared/schema.ts';
import { readSetup } from '../shared/setup.ts';
import { applyChanges } from '../shared/simulate.ts';
import { Limiter, makeAuth, sameHost, type Auth } from './auth.ts';
import type { Db, Q } from './db.ts';
import { validEndpoint, vapid } from './push.ts';
import { AppError, loadState, whoIs, Writer, type Who } from './store.ts';
import { seal, unseal } from './vault.ts';

const ORDER: DocType[] = ['category', 'account', 'income', 'card', 'statement', 'provision', 'commitment', 'budget', 'routine', 'reference', 'settings', 'preset', 'dismissal'];
export const byOrder = (a: { type: string }, b: { type: string }) => ORDER.indexOf(a.type as DocType) - ORDER.indexOf(b.type as DocType);
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const DEFAULT_DOCS: { type: DocType; id: string; data: any }[] = [
  ...[['dapur', 'Groceries and kids', '🛒'], ['transport', 'Fuel, toll and EV', '🚗'], ['makan', 'Eating out', '🍜'], ['delivery', 'Delivery', '🛵']].map(([id, name, icon], i) => ({ type: 'category' as const, id, data: { name, icon, everyday: true, sort: i } })),
  ...[['home', 'Home'], ['vehicle', 'Vehicles'], ['utilities', 'Utilities and phone'], ['cover', 'Takaful and medical'], ['apps', 'Apps and TV'], ['family', 'Family'], ['paylater', 'PayLater and loans'], ['saving', 'Savings'], ['yearly', 'Yearly bills'], ['fees', 'Interest and fees'], ['other', 'Other']].map(([id, name], i) => ({ type: 'category' as const, id, data: { name, everyday: false, sort: 20 + i } })),
];
type Env = { Variables: { userId: string; who: Who } };

export async function createApp(db: Db, cfg: { appUrl?: string; secret?: string; setupCode: string; today?: () => string }) {
  const auth: Auth = await makeAuth(db, cfg); const app = new Hono<Env>(); const today = cfg.today ?? (() => todayKL());
  const perEmail = new Limiter(8, 15 * 60_000), perIp = new Limiter(60, 15 * 60_000), codes = new Limiter(10, 15 * 60_000);
  const ip = (c: Context) => (c.env as any)?.incoming?.socket?.remoteAddress ?? 'local';

  app.onError((e, c) => {
    if (e instanceof AppError) return c.json({ code: e.code, message: e.message, extra: e.extra }, e.status as 400);
    if (e instanceof z.ZodError) return c.json({ code: 'invalid', message: e.issues[0]?.message ?? 'Check the form.' }, 400);
    if (e instanceof SyntaxError) return c.json({ code: 'invalid', message: 'The request could not be read.' }, 400);
    if (['22003', '22008', '22P02', '23503', '23514'].includes((e as any).code)) return c.json({ code: 'invalid', message: 'One of the values is not valid.' }, 400);
    if ((e as any).status && (e as any).getResponse) return (e as any).getResponse();
    console.error('request failed', c.req.method, c.req.path.replace(/[0-9a-f-]{36}/g, ':id'), (e as any).code ?? e.name); // never log bodies or amounts
    return c.json({ code: 'server', message: 'Something went wrong on the server. Nothing was saved.' }, 500);
  });
  app.use('*', async (c, next) => {
    await next(); const h = c.res.headers;
    h.set('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    h.set('X-Content-Type-Options', 'nosniff'); h.set('Referrer-Policy', 'no-referrer'); h.set('X-Frame-Options', 'DENY'); h.set('X-Robots-Tag', 'noindex, nofollow'); h.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (cfg.appUrl?.startsWith('https://')) h.set('Strict-Transport-Security', 'max-age=31536000');
    if (c.req.path.startsWith('/api')) h.set('Cache-Control', 'no-store');
  });
  app.use('/api/*', compress(), bodyLimit({ maxSize: 12 * 1024 * 1024, onError: c => c.json({ code: 'too_big', message: 'That file is too large. The limit is 8 MB.' }, 413) }));
  app.use('/api/*', async (c, next) => {
    if (!['GET', 'HEAD'].includes(c.req.method)) { const o = c.req.header('origin'), h = c.req.header('host') ?? ''; if (!o || !(sameHost(o, h) || o === cfg.appUrl)) throw new AppError(403, 'origin', 'This request did not come from the app.'); }
    await next();
  });

  /* ── Sign-in ── */
  app.post('/api/auth/sign-in/email', async c => {
    const body = await c.req.json() as { email?: string; password?: string }; const email = String(body.email ?? '').trim().toLowerCase(); const a = ip(c);
    if (perEmail.blocked(email) || perIp.blocked(a)) throw new AppError(429, 'slow_down', 'Too many attempts. Wait 15 minutes and try again.');
    const r = await auth.handler(new Request(c.req.raw.url, { method: 'POST', headers: c.req.raw.headers, body: JSON.stringify({ email, password: String(body.password ?? '') }) }));
    if (r.ok) perEmail.clear(email); else { perEmail.fail(email); perIp.fail(a); }
    return r;
  });
  for (const p of ['sign-out', 'change-password'] as const) app.post(`/api/auth/${p}`, c => auth.handler(c.req.raw));
  const session = async (c: Context) => (await auth.api.getSession({ headers: c.req.raw.headers }))?.user ?? null;

  const hasHousehold = () => db.admin(async q => (await q('SELECT 1 FROM household LIMIT 1')).length > 0);
  app.get('/api/session', async c => {
    const u = await session(c); const m = u && await db.asUser(u.id, q => whoIs(q, u.id));
    return c.json({ needsSetup: !u && !(await hasHousehold()), user: u && m ? { name: u.name, email: u.email, role: m.role } : null, orphan: !!u && !m });
  });
  const person = z.object({ name: z.string().trim().min(1, 'Enter your name').max(40), email: z.email('Enter a valid email').max(200), password: z.string().min(10, 'Use at least 10 characters').max(128) });
  const signUp = async (p: z.infer<typeof person>) => {
    try { return await auth.api.signUpEmail({ body: { name: p.name, email: p.email.toLowerCase(), password: p.password }, returnHeaders: true }); }
    catch (e: any) { if (e?.body?.code) throw new AppError(400, 'signup', /EXIST/.test(e.body.code) ? 'That email already has an account here.' : e.body.message ?? 'The account could not be created.'); throw e; }
  };
  const withCookies = (c: Context, h: Headers, body: object) => { const r = c.json(body); for (const k of h.getSetCookie()) r.headers.append('set-cookie', k); return r; };
  let settingUp: Promise<unknown> = Promise.resolve();
  app.post('/api/setup', async c => {
    const b = person.extend({ partner: z.string().trim().min(1, 'Enter your partner’s name').max(40), code: z.string().max(100) }).parse(await c.req.json()); const a = ip(c);
    if (codes.blocked(a)) throw new AppError(429, 'slow_down', 'Too many attempts. Wait 15 minutes and try again.');
    if (!timingSafeEqual(Buffer.from(sha(b.code.trim())), Buffer.from(sha(cfg.setupCode)))) { codes.fail(a); throw new AppError(403, 'code', 'That setup code is not right. It is printed where the server was started.'); }
    const job = settingUp.catch(() => {}).then(async () => {
      if (await hasHousehold()) throw new AppError(409, 'exists', 'This app already has an owner. Sign in instead.');
      const r = await signUp(b); const uid = r.response.user.id;
      try {
        await db.admin(async q => {
          await q('SELECT pg_advisory_xact_lock(724002)'); if ((await q('SELECT 1 FROM household LIMIT 1')).length) throw new AppError(409, 'exists', 'This app already has an owner. Sign in instead.');
          const [h] = await q('INSERT INTO household(name) VALUES ($1) RETURNING id', ['Home']);
          await q(`INSERT INTO member(household_id, user_id, name, role) VALUES ($1,$2,$3,'owner'), ($1,NULL,$4,'partner')`, [h.id, uid, b.name, b.partner]);
          for (const d of DEFAULT_DOCS) await q('INSERT INTO doc(household_id, id, type, data) VALUES ($1,$2,$3,$4::jsonb)', [h.id, d.id, d.type, JSON.stringify(d.data)]);
        });
      } catch (e) { await db.admin(q => q('DELETE FROM "user" WHERE id = $1', [uid])); throw e; }
      return r;
    });
    settingUp = job; return withCookies(c, (await job).headers, { ok: true });
  });

  /* ── Accepting an invitation (no session yet) ── */
  const invite = (q: Q, token: string) => q('SELECT i.id, i.member_id, m.name, m.user_id, (SELECT name FROM member o WHERE o.household_id = i.household_id AND o.role = \'owner\') owner FROM invitation i JOIN member m ON m.id = i.member_id WHERE i.token_hash = $1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()', [sha(token)]).then(r => r[0]);
  const BAD = 'This invitation is no longer valid. Ask for a new link.';
  app.post('/api/invite/check', async c => {
    const { token } = z.object({ token: z.string().max(200) }).parse(await c.req.json()); if (codes.blocked(ip(c))) throw new AppError(429, 'slow_down', 'Too many attempts. Wait 15 minutes and try again.');
    const i = await db.admin(q => invite(q, token)); if (!i || i.user_id) { codes.fail(ip(c)); throw new AppError(404, 'invite', BAD); } return c.json({ name: i.name, owner: i.owner });
  });
  app.post('/api/invite/accept', async c => {
    const b = person.extend({ token: z.string().max(200) }).parse(await c.req.json()); if (codes.blocked(ip(c))) throw new AppError(429, 'slow_down', 'Too many attempts. Wait 15 minutes and try again.');
    const i = await db.admin(q => invite(q, b.token)); if (!i || i.user_id) { codes.fail(ip(c)); throw new AppError(404, 'invite', BAD); }
    const r = await signUp(b); const uid = r.response.user.id;
    try {
      await db.admin(async q => {
        const [ok] = await q('UPDATE invitation SET accepted_at = now() WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() RETURNING member_id, household_id', [i.id]); if (!ok) throw new AppError(404, 'invite', BAD);
        const [m] = await q('UPDATE member SET user_id = $1, name = $3 WHERE id = $2 AND user_id IS NULL RETURNING id', [uid, ok.member_id, b.name]); if (!m) throw new AppError(404, 'invite', BAD);
        await q('UPDATE household SET rev = rev + 1 WHERE id = $1', [ok.household_id]);
      });
    } catch (e) { await db.admin(q => q('DELETE FROM "user" WHERE id = $1', [uid])); throw e; }
    return withCookies(c, r.headers, { ok: true });
  });

  /* ── Everything below needs a member of a household ── */
  app.use('/api/*', async (c, next) => {
    const u = await session(c); if (!u) throw new AppError(401, 'signed_out', 'Please sign in again.');
    const w = await db.asUser(u.id, q => whoIs(q, u.id)); if (!w) throw new AppError(403, 'no_household', 'You are not part of a household.');
    c.set('userId', u.id); c.set('who', w); await next();
  });
  const read = <T>(c: Context<Env>, fn: (q: Q, w: Who) => Promise<T>) => db.asUser(c.get('userId'), async q => { const w = await whoIs(q, c.get('userId')); if (!w) throw new AppError(403, 'no_household', 'You are not part of a household.'); return fn(q, w); });
  const write = <T extends object>(c: Context<Env>, label: string | ((r: T) => string), fn: (w: Writer, q: Q) => Promise<T>) => read(c, async (q, who) => { const w = await Writer.open(q, who); const r = await fn(w, q); const h = await w.finish(typeof label === 'string' ? label : label(r)); return { ...r, historyId: w.importId ? null : h }; });
  const ownerOnly = (c: Context<Env>) => { if (c.get('who').role !== 'owner') throw new AppError(403, 'owner_only', 'Only the owner can do this.'); };

  app.get('/api/state', c => read(c, async (q, w) => {
    const since = Number(c.req.query('rev')); const [h] = await q('SELECT rev FROM household'); if (since && h?.rev === since) return c.body(null, 204);
    return c.json(await loadState(q, w));
  }));
  app.put('/api/doc', async c => {
    const b = z.object({ type: z.enum(Object.keys(docSchemas) as [DocType]), id: idSchema, version: z.number().int().min(0), data: z.unknown() }).parse(await c.req.json());
    return c.json(await write(c, `${b.version ? 'Updated' : 'Added'} ${(b.data as any)?.name ?? b.type}`, async w => { await w.putDoc(b.type, b.id, b.data, b.version); return {}; }));
  });
  app.delete('/api/doc/:id', async c => c.json(await write(c, 'Deleted a record', async w => { await w.dropDoc(c.req.param('id'), Number(c.req.query('version'))); return {}; })));
  app.post('/api/balances', async c => {
    const b = z.object({ items: z.array(z.object({ id: idSchema, version: z.number().int(), balance: z.number().int() })).min(1).max(50) }).parse(await c.req.json());
    return c.json(await write(c, 'Confirmed account balances', async (w, q) => {
      const now = new Date().toISOString();
      for (const i of b.items) { const [d] = await q(`SELECT data FROM doc WHERE id = $1 AND type = 'account' AND NOT deleted`, [i.id]); if (!d) throw new AppError(400, 'missing', 'That account no longer exists.'); await w.putDoc('account', i.id, { ...d.data, balance: i.balance, asOf: today(), asOfAt: now, confirmed: true }, i.version); }
      return {};
    }));
  });

  /* ── Transactions and bills ── */
  const checkTask = (s: State, t: TxInput): Task | undefined => { if (!t.taskKey) return; const k = findTask(ctx(s, today()), t.taskKey); if (!k) throw new AppError(400, 'missing', 'That bill no longer exists.'); return k; };
  const fits = (s: State, t: TxInput, k: Task | undefined) => {
    if (!k) return; const bad = (m: string): never => { throw new AppError(400, 'invalid', m); };
    if (k.kind === 'routine') bad('A review task has no payment.'); if (k.kind === 'card_estimate') throw new AppError(409, 'estimate', 'This is an estimate. Enter the new statement first, then record the payment.');
    if (k.kind === 'income' && (t.kind !== 'income' || t.incomeId !== k.refId)) bad('Record this as income.');
    if (k.kind === 'card' && (t.kind !== 'card_payment' || t.cardId !== (s.docs.find(d => d.id === k.refId) as Doc<'statement'> | undefined)?.data.cardId)) bad('Record this as a payment to that card.');
    if (k.kind === 'bill') { const reserve = (s.docs.find(d => d.id === k.refId) as Doc<'commitment'>).data.counts === 'reserve'; if (reserve ? t.kind !== 'set_aside' : !['expense', 'refund', 'transfer'].includes(t.kind)) bad(reserve ? 'Record this as money set aside.' : 'Record this as an expense.'); }
  };
  app.post('/api/tx', async c => {
    const b = z.object({ txs: z.array(txInput).min(1).max(5), mark: z.boolean().default(false), markNote: z.string().max(300).default(''), force: z.boolean().default(false) }).parse(await c.req.json());
    return c.json(await write(c, `Added ${b.txs[0].note || b.txs[0].kind.replace('_', ' ')}`, async (w, q) => {
      let saved = 0;
      for (const t of b.txs) {
        if (t.date > today() && t.kind !== 'set_aside') throw new AppError(400, 'future', 'Record it on the day it happens. Future bills are already in the plan.');
        const s = await loadState(q, w.w); if (s.txs.some(x => x.id === t.id)) continue;
        const k = checkTask(s, t); fits(s, t, k);
        if (k && t.kind !== 'refund' && !b.force) {
          const list = k.txs.map(x => ({ id: x.id, date: x.date, amount: x.amount }));
          if (k.kind === 'income' ? k.txs.length : k.remaining <= 0 && k.paid > 0) throw new AppError(409, 'already_recorded', `${k.title} for ${shortMonth(k.month)} already has a record. Add another one only if there were really two.`, list);
          if (k.kind === 'bill' && t.amount > k.remaining) throw new AppError(409, 'more_than_bill', `Only ${fmt(k.remaining)} is left on ${k.title}. Save it anyway if the real bill was higher.`, list);
        }
        if (await w.addTx(t)) { saved++; if (b.mark && k) await w.mark(k.key, w.w.me, true, b.markNote); }
      }
      return { saved };
    }));
  });
  app.put('/api/tx', async c => {
    const b = z.object({ tx: txInput, version: z.number().int() }).parse(await c.req.json());
    return c.json(await write(c, `Edited ${b.tx.note || b.tx.kind.replace('_', ' ')}`, async (w, q) => { const s = await loadState(q, w.w); const old = s.txs.find(x => x.id === b.tx.id); if (b.tx.taskKey && old?.taskKey !== b.tx.taskKey) fits(s, b.tx, checkTask(s, b.tx)); await w.editTx(b.tx, b.version); return {}; }));
  });
  app.delete('/api/tx/:id', async c => c.json(await write(c, 'Removed a transaction', async w => { await w.voidTx(z.uuid().parse(c.req.param('id')), Number(c.req.query('version'))); return {}; })));
  app.post('/api/mark', async c => {
    const b = z.object({ key: z.string().max(120), on: z.boolean(), note: z.string().max(300).default('') }).parse(await c.req.json());
    return c.json(await write(c, b.on ? 'Ticked a task' : 'Removed a tick', async (w, q) => {
      const k = findTask(ctx(await loadState(q, w.w), today()), b.key); if (!k) throw new AppError(400, 'missing', 'That task no longer exists.');
      if (!k.assignees.includes(w.w.me)) throw new AppError(403, 'not_yours', 'This task belongs to the other person. Only they can tick it.');
      await w.mark(b.key, w.w.me, b.on, b.note); return {};
    }));
  });
  app.put('/api/task', async c => {
    const b = z.object({ key: z.string().max(120), version: z.number().int().min(0), patch: taskPatch }).parse(await c.req.json());
    return c.json(await write(c, 'Updated a bill for one month', async (w, q) => { if (!findTask(ctx(await loadState(q, w.w), today()), b.key)) throw new AppError(400, 'missing', 'That task no longer exists.'); await w.putState(b.key, b.patch, b.version); return {}; }));
  });
  app.post('/api/changes', async c => {
    const b = z.object({ changes: z.array(simChange).min(1).max(20), versions: z.record(z.string(), z.number().int()), label: z.string().max(120).default('Simulation confirmed') }).parse(await c.req.json());
    return c.json(await write(c, b.label, async (w, q) => {
      const s = await loadState(q, w.w); let r; try { r = applyChanges(s, b.changes); } catch (e) { throw new AppError(400, 'missing', (e as Error).message); }
      for (const d of r.docs) await w.putDoc(d.type, d.id, d.data, b.versions[d.id] ?? -1);
      for (const { key, version: _v, ...p } of r.states) await w.putState(key, p, b.versions[key] ?? 0);
      return {};
    }));
  });
  app.get('/api/history', c => read(c, async q => c.json((await q(`SELECT id, member_id "memberId", label, import_id "importId", undone_at IS NOT NULL undone, at, jsonb_array_length(changes) n FROM history ORDER BY at DESC LIMIT 60`)))));
  app.post('/api/history/:id/undo', async c => {
    const id = z.uuid().parse(c.req.param('id'));
    return c.json(await write(c, r => `Undid: ${(r as any).label}`, async (w, q) => {
      const [h] = await q('SELECT label, changes, undone_at, import_id FROM history WHERE id = $1', [id]); if (!h) throw new AppError(404, 'missing', 'That change was not found.'); if (h.undone_at) throw new AppError(409, 'undone', 'This was already undone.');
      if (h.import_id) throw new AppError(400, 'import', 'Cancel this from the Imports list.');
      await w.revert(h.changes); await q('UPDATE history SET undone_at = now() WHERE id = $1', [id]); return { label: h.label };
    }));
  });

  /* ── Imports ── */
  const b64 = z.string().max(11_500_000);
  const sheetsOf = async (data: string): Promise<Sheet[]> => {
    const buf = Buffer.from(data, 'base64'); if (buf.length > 8 * 1024 * 1024 || buf.subarray(0, 2).toString() !== 'PK') throw new AppError(400, 'file', 'That is not an Excel .xlsx file.');
    guardZip(buf); try { return (await readXlsx(buf)).slice(0, 40).map(s => ({ name: s.sheet, rows: s.data.slice(0, 2000) as any })); } catch { throw new AppError(400, 'file', 'The Excel file could not be read. Export it again as .xlsx.'); }
  };
  const batch = async (w: Writer, q: Q, kind: string, name: string, hash: string, summary: object) => { const id = randomUUID(); await q('INSERT INTO import_batch(id, household_id, kind, file_name, file_hash, summary, created_by) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)', [id, w.w.hh, kind, name.slice(0, 120), hash, JSON.stringify(summary), w.w.me]); w.importId = id; w.touched = true; return id; };
  const setupBody = z.object({ file: z.unknown(), name: z.string().max(200).default('setup.json'), replace: z.array(z.string()).max(2000).default([]) });
  const setupDiff = (s: State, file: unknown) => {
    const o = s.members.find(m => m.role === 'owner')!.id, p = s.members.find(m => m.role === 'partner')!.id; let r; try { r = readSetup(file, { owner: o, partner: p }); } catch (e) { throw new AppError(400, 'file', (e as Error).message); }
    const same = (a: unknown, b: unknown) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b)); const cur = new Map(s.docs.map(d => [d.id, d]));
    return { ...r, rows: r.docs.sort(byOrder).map(d => { const x = cur.get(d.id); return { doc: d, status: !x ? 'new' as const : same(x.data, d.data) ? 'same' as const : 'conflict' as const, current: x ?? null }; }) };
  };
  app.post('/api/import/setup/preview', async c => { ownerOnly(c); const b = setupBody.parse(await c.req.json()); return c.json(await read(c, async (q, w) => { const d = setupDiff(await loadState(q, w), b.file); return { errors: d.errors, referenceDate: isDay(d.file.referenceDate) ? d.file.referenceDate : null, members: d.file.members ?? {}, rows: d.rows }; })); });
  app.post('/api/import/setup', async c => {
    ownerOnly(c); const b = setupBody.parse(await c.req.json());
    return c.json(await write(c, 'Imported private setup', async (w, q) => {
      const d = setupDiff(await loadState(q, w.w), b.file); if (d.errors.length) throw new AppError(400, 'file', `Fix the file first: ${d.errors[0]}`);
      const todo = d.rows.filter(r => r.status === 'new' || (r.status === 'conflict' && (b.replace.includes(r.doc.id) || r.doc.type === 'category'))); if (!todo.length) return { added: 0 };
      await batch(w, q, 'setup', b.name, sha(JSON.stringify(b.file)), { added: todo.length }); for (const r of todo) await w.putDoc(r.doc.type, r.doc.id, r.doc.data, r.current?.version ?? 0); return { added: todo.length };
    }));
  });
  const xlsxBody = z.object({ data: b64, name: z.string().max(200) });
  app.post('/api/import/xlsx/preview', async c => { const b = xlsxBody.parse(await c.req.json()); const sheets = await sheetsOf(b.data); return c.json(await read(c, async (q, w) => { const s = await loadState(q, w); const { lines, ignored: skipped } = readChecklist(sheets); const list = groupChecklist(s, lines); const budget = readBudget(s, sheets, today()), cards = [...readCards(s, sheets, today()), ...list.cards], ignored = [...skipped, ...list.ignored]; const used = new Set([...lines, ...ignored, ...budget, ...cards].map(x => x.sheet)); return { sheets: sheets.map(x => x.name), unread: sheets.map(x => x.name).filter(n => !used.has(n)), groups: [...list.groups, ...budget], ignored, cards, hash: sha(b.data), seen: (await q('SELECT 1 FROM import_batch WHERE file_hash = $1 AND cancelled_at IS NULL', [sha(b.data)])).length > 0 }; })); });
  app.post('/api/import/xlsx', async c => {
    const m = z.object({ month, amount: sen, day: z.number().int().min(1).max(31).nullable(), due: day.nullable(), actual: sen.nullable(), ticks: z.tuple([z.boolean(), z.boolean()]) });
    const b = z.object({ name: z.string().max(200), hash: z.string().max(64), payAccount: idSchema.nullable(),
      tasks: z.array(z.object({ name: z.string().min(1).max(80), action: z.enum(['create', 'update']), id: idSchema.nullable(), owner: z.string().max(64), months: z.array(m).min(1).max(120) })).max(300), cards: z.array(z.object({ cardId: idSchema, due: day, asOf: day, balance: sen, minimum: sen })).max(40) }).parse(await c.req.json());
    return c.json(await write(c, 'Imported spreadsheet', async (w, q) => {
      await batch(w, q, 'xlsx', b.name, b.hash, { tasks: b.tasks.length, cards: b.cards.length }); let paid = 0;
      for (const t of b.tasks) {
        let id = t.id; const rev = squash(t.months.map(x => ({ from: x.month, amount: x.amount }))); const f = t.months[0];
        if (t.action === 'create') { id = `x-${sha(t.name.toLowerCase()).slice(0, 12)}`; await w.putDoc('commitment', id, { name: t.name, owner: t.owner, assignee: t.owner === 'joint' ? 'both' : t.owner, categoryId: null, counts: 'spend', essential: true, actionDay: f.day ?? 1, dueDay: f.due ? Number(f.due.slice(8)) : null, from: f.month, to: null, every: 1, revisions: rev }, 0); }
        else { const [d] = await q(`SELECT data, version FROM doc WHERE id = $1 AND type = 'commitment' AND NOT deleted`, [id]); if (!d) throw new AppError(400, 'missing', `${t.name} no longer exists.`); const from = new Set(rev.map(r => r.from)); await w.putDoc('commitment', id!, { ...d.data, from: f.month < d.data.from ? f.month : d.data.from, revisions: [...d.data.revisions.filter((r: any) => !from.has(r.from)), ...rev].sort((x: any, y: any) => (x.from < y.from ? -1 : 1)) }, d.version); }
        if (b.payAccount) for (const x of t.months) { const date = x.due ?? `${x.month}-${String(Math.min(x.day ?? 1, 28)).padStart(2, '0')}`; if (!x.actual || date > today()) continue; const key = `c:${id}:${x.month}`; if ((await q('SELECT 1 FROM tx WHERE task_key = $1 AND NOT voided', [key])).length) continue; await w.addTx(emptyTx({ id: randomUUID(), date, kind: 'expense', amount: x.actual, accountId: b.payAccount, taskKey: key, memberId: t.owner === 'joint' ? null : t.owner, note: t.name }), 'import'); paid++; }
      }
      for (const k of b.cards) await w.putDoc('statement', `x-${k.cardId}-${k.due}`.slice(0, 64), { cardId: k.cardId, due: k.due, asOf: k.asOf, balance: k.balance, minimum: k.minimum }, 0);
      return { added: b.tasks.length + b.cards.length, paid };
    }));
  });
  const map = z.object({ header: z.number().int().min(0).max(100), date: z.number().int().min(0).max(60), desc: z.array(z.number().int().min(0).max(60)).max(6), amount: z.number().int().nullable(), debit: z.number().int().nullable(), credit: z.number().int().nullable(), balance: z.number().int().nullable(), type: z.number().int().nullable() });
  const csvBody = z.object({ text: z.string().max(5_000_000), name: z.string().max(200), accountId: idSchema.nullable(), cardId: idSchema.nullable(), mapping: map.nullable().default(null) });
  app.post('/api/import/csv/preview', async c => {
    const b = csvBody.parse(await c.req.json()); if (!b.accountId === !b.cardId) throw new AppError(400, 'invalid', 'Choose the account or card this file belongs to.');
    const rows = parseCsv(b.text).slice(0, 5001); const m = b.mapping ?? guessMapping(rows); if (!m) return c.json({ needsMapping: true, sample: rows.slice(0, 8), mapping: null, rows: [], warnings: ['The columns were not recognised. Choose them below.'], bad: [] });
    return c.json(await read(c, async (q, w) => {
      const s = await loadState(q, w); const target = (b.accountId ?? b.cardId)!; const { lines, bad } = readLines(rows, m, target, !!b.cardId);
      const hs = await q('SELECT hash, tx_id FROM bank_line WHERE hash = ANY($1::text[])', [lines.map(l => sha(l.hash))]); const known = new Map(hs.map(h => [h.hash, h.tx_id])); lines.forEach(l => { l.hash = sha(l.hash); });
      const name = (s.docs.find(d => d.id === target)?.data as any)?.name ?? 'this account';
      return { needsMapping: false, sample: rows.slice(0, 8), mapping: m, rows: proposeRows(s, lines, { accountId: b.accountId, cardId: b.cardId }, known, randomUUID), warnings: [...statementWarnings(lines, name), ...(rows.length > 5000 ? ['Only the first 5,000 lines were read.'] : [])], bad };
    }));
  });
  app.post('/api/import/csv', async c => {
    const b = z.object({ name: z.string().max(200), hash: z.string().max(64).default(''), rows: z.array(z.object({ hash: z.string().length(64), action: z.enum(['add', 'link']), tx: txInput, txId: z.uuid().nullable() })).min(1, 'Nothing is selected.').max(5000) }).parse(await c.req.json());
    return c.json(await write(c, r => `Imported ${(r as any).added} transactions`, async (w, q) => {
      const imp = await batch(w, q, 'csv', b.name, b.hash, {}); let added = 0, linked = 0, skipped = 0;
      for (const r of b.rows) {
        if ((await q('SELECT 1 FROM bank_line WHERE hash = $1', [r.hash])).length) { skipped++; continue; }
        if (r.action === 'link') { const t = r.txId && await w.getTx(r.txId); if (!t) throw new AppError(409, 'conflict', 'A matched record was removed. Preview the file again.'); if (t.kind === 'card_payment' && r.tx.cardId && !t.creditedOn) { const { version: _v, createdAt: _c, createdBy: _b, importId: _i, source: _s, ...x } = t; await w.editTx({ ...x, creditedOn: r.tx.date < t.date ? t.date : r.tx.date }, t.version); } linked++; }
        else {
          if (r.tx.taskKey) { const s = await loadState(q, w.w); const k = checkTask(s, r.tx); fits(s, r.tx, k); if (k && (k.kind === 'income' ? k.txs.length : k.remaining <= 0)) throw new AppError(409, 'already_recorded', `${k.title} already has a payment record. Match the line to it instead.`); }
          if (r.tx.date > today()) { skipped++; continue; }
        }
        if (r.action === 'add' && await w.addTx(r.tx, 'import')) added++; else if (r.action === 'add') { skipped++; continue; }
        await q('INSERT INTO bank_line(household_id, hash, tx_id, import_id) VALUES ($1,$2,$3,$4)', [w.w.hh, r.hash, r.action === 'link' ? r.txId : r.tx.id, imp]);
      }
      await q('UPDATE import_batch SET summary = $2::jsonb WHERE id = $1', [imp, JSON.stringify({ added, linked, skipped })]); return { added, linked, skipped };
    }));
  });
  app.get('/api/imports', c => read(c, async q => c.json(await q('SELECT id, kind, file_name "fileName", summary, created_at at, cancelled_at IS NOT NULL cancelled FROM import_batch ORDER BY created_at DESC LIMIT 50'))));
  app.post('/api/imports/:id/cancel', async c => {
    const id = z.uuid().parse(c.req.param('id'));
    return c.json(await write(c, 'Cancelled an import', async (w, q) => {
      const [b] = await q('SELECT kind, cancelled_at FROM import_batch WHERE id = $1', [id]); if (!b) throw new AppError(404, 'missing', 'That import was not found.'); if (b.cancelled_at) throw new AppError(409, 'undone', 'This import was already cancelled.'); if (b.kind === 'setup') ownerOnly(c);
      const hs = await q('SELECT id, changes FROM history WHERE import_id = $1 AND undone_at IS NULL ORDER BY at DESC', [id]); const kept: string[] = []; for (const h of hs) { kept.push(...await w.revert(h.changes, true)); await q('UPDATE history SET undone_at = now() WHERE id = $1', [h.id]); }
      await q('DELETE FROM bank_line WHERE import_id = $1', [id]); await q('UPDATE import_batch SET cancelled_at = now() WHERE id = $1', [id]); return { kept: [...new Set(kept)] };
    }));
  });

  /* ── Export, backup and restore ── */
  app.get('/api/export.csv', c => read(c, async (q, w) => c.body(exportCsv(await loadState(q, w)), 200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="duit-kita-${today()}.csv"` })));
  app.post('/api/backup', async c => {
    ownerOnly(c); const { password } = z.object({ password: z.string().max(200) }).parse(await c.req.json()); if (password && password.length < 8) throw new AppError(400, 'invalid', 'Use at least 8 characters for the backup password.');
    return read(c, async (q, w) => { const s = await loadState(q, w); const lines = await q('SELECT hash, tx_id FROM bank_line b WHERE EXISTS (SELECT 1 FROM tx WHERE id = b.tx_id AND NOT voided)'); const text = JSON.stringify({ format: 'duit-kita-backup', version: 1, at: new Date().toISOString(), members: s.members.map(({ id, role, name }) => ({ id, role, name })), docs: s.docs.map(({ id, type, data }) => ({ id, type, data })), txs: s.txs, states: s.states, marks: s.marks, lines }); return c.body(password ? seal(text, password) : text, 200, { 'Content-Type': 'application/json' }); });
  });
  const openBackup = (raw: any, password: string, s: State) => {
    let f = raw; if (f?.format === 'duit-kita-sealed') { if (!password) throw new AppError(400, 'password', 'This backup is protected. Enter its password.'); try { f = JSON.parse(unseal(f, password)); } catch { throw new AppError(400, 'password', 'That password does not open this backup.'); } }
    if (f?.format !== 'duit-kita-backup' || f.version !== 1) throw new AppError(400, 'file', 'This is not a Duit Kita backup.');
    const ids: Record<string, string> = {}; for (const m of f.members ?? []) { const n = s.members.find(x => x.role === m.role); if (n) ids[m.id] = n.id; }
    const text = JSON.stringify({ docs: f.docs, txs: f.txs, states: f.states, marks: f.marks, lines: f.lines ?? [] }).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, u => ids[u] ?? u); const d = JSON.parse(text);
    const docs = z.array(z.object({ id: idSchema, type: z.enum(Object.keys(docSchemas) as [DocType]), data: z.unknown() })).max(5000).parse(d.docs).map(x => ({ ...x, data: docSchemas[x.type].parse(x.data) as any }));
    const txs = z.array(z.unknown()).max(100_000).parse(d.txs).map((t: any) => { const { version: _v, createdAt, createdBy: _c, importId: _i, source, ...x } = t; return { tx: txInput.parse(x), createdAt: z.iso.datetime().parse(createdAt), source: source === 'import' ? 'import' : 'manual' }; });
    const states = z.array(taskPatch.extend({ key: z.string().max(120), version: z.number() })).parse(d.states); const marks = z.array(z.object({ key: z.string().max(120), memberId: z.uuid(), at: z.iso.datetime(), note: z.string().max(300) })).parse(d.marks); const lines = z.array(z.object({ hash: z.string().max(64), tx_id: z.uuid() })).parse(d.lines);
    return { at: String(f.at), docs, txs, states, marks, lines };
  };
  const restoreBody = z.object({ file: z.unknown(), password: z.string().max(200).default('') });
  app.post('/api/restore/preview', async c => { ownerOnly(c); const b = restoreBody.parse(await c.req.json()); return c.json(await read(c, async (q, w) => { const s = await loadState(q, w); const r = openBackup(b.file, b.password, s); const k = (d: { type: string }[], t: string) => d.filter(x => x.type === t).length; return { at: r.at, backup: { transactions: r.txs.length, commitments: k(r.docs, 'commitment'), accounts: k(r.docs, 'account') }, current: { transactions: s.txs.length, commitments: k(s.docs, 'commitment'), accounts: k(s.docs, 'account') } }; })); });
  app.post('/api/restore', async c => {
    ownerOnly(c); const b = restoreBody.parse(await c.req.json());
    return c.json(await read(c, async (q, who) => {
      const w = await Writer.open(q, who); const r = openBackup(b.file, b.password, await loadState(q, who));
      for (const t of ['bank_line', 'task_mark', 'task_state', 'tx', 'import_batch', 'doc', 'history']) await q(`DELETE FROM ${t}`);
      for (const d of r.docs.sort(byOrder)) await w.putDoc(d.type, d.id, d.data, 0);
      for (const t of r.txs) { await w.addTx(t.tx, t.source); await q('UPDATE tx SET created_at = $2 WHERE id = $1', [t.tx.id, t.createdAt]); }
      for (const { key, version: _v, ...p } of r.states) await w.putState(key, p, 0); for (const m of r.marks) await q('INSERT INTO task_mark(household_id, key, member_id, at, note) VALUES ($1,$2,$3,$4,$5)', [who.hh, m.key, m.memberId, m.at, m.note]);
      for (const l of r.lines) await q('INSERT INTO bank_line(household_id, hash, tx_id) VALUES ($1,$2,$3)', [who.hh, l.hash, l.tx_id]);
      w.changes = []; await q('UPDATE household SET rev = rev + 1'); return { ok: true, transactions: r.txs.length };
    }));
  });

  /* ── People ── */
  app.get('/api/invite', c => { ownerOnly(c); return read(c, async q => c.json((await q('SELECT id, expires_at "expiresAt" FROM invitation WHERE accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() ORDER BY created_at DESC LIMIT 1'))[0] ?? null)); });
  app.post('/api/invite', c => { ownerOnly(c); return read(c, async (q, w) => {
    const [p] = await q(`SELECT id, user_id FROM member WHERE role = 'partner'`); if (p.user_id) throw new AppError(409, 'linked', 'Your partner already has access.');
    const token = randomBytes(32).toString('base64url'); await q('UPDATE invitation SET revoked_at = now() WHERE accepted_at IS NULL AND revoked_at IS NULL');
    const [i] = await q(`INSERT INTO invitation(household_id, member_id, token_hash, expires_at) VALUES ($1,$2,$3, now() + interval '3 days') RETURNING expires_at "expiresAt"`, [w.hh, p.id, sha(token)]); return c.json({ token, expiresAt: i.expiresAt });
  }); });
  app.delete('/api/invite', c => { ownerOnly(c); return read(c, async q => { await q('UPDATE invitation SET revoked_at = now() WHERE accepted_at IS NULL AND revoked_at IS NULL'); return c.json({ ok: true }); }); });
  app.delete('/api/partner', async c => { ownerOnly(c); const hh = c.get('who').hh; await db.admin(async q => { const [p] = await q(`SELECT id, user_id FROM member WHERE household_id = $1 AND role = 'partner' FOR UPDATE`, [hh]); if (!p?.user_id) return; await q('DELETE FROM push_sub WHERE member_id = $1', [p.id]); await q('DELETE FROM "user" WHERE id = $1', [p.user_id]); await q('UPDATE household SET rev = rev + 1 WHERE id = $1', [hh]); }); return c.json({ ok: true }); });

  /* ── Device notifications (opt-in) ── */
  app.get('/api/push', c => read(c, async (q, w) => c.json({ key: (await vapid(db)).publicKey, subs: await q('SELECT endpoint, show_amounts "showAmounts" FROM push_sub WHERE member_id = $1', [w.me]) })));
  app.post('/api/push', async c => { const b = z.object({ endpoint: z.string().max(1000), keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }), showAmounts: z.boolean().default(false) }).parse(await c.req.json()); if (!validEndpoint(b.endpoint)) throw new AppError(400, 'invalid', 'This browser’s notification service is not supported.');
    return read(c, async (q, w) => { await q('INSERT INTO push_sub(household_id, member_id, endpoint, keys, show_amounts) VALUES ($1,$2,$3,$4::jsonb,$5) ON CONFLICT (endpoint) DO UPDATE SET show_amounts = $5, keys = $4::jsonb, member_id = $2', [w.hh, w.me, b.endpoint, JSON.stringify(b.keys), b.showAmounts]); return c.json({ ok: true }); }); });
  app.delete('/api/push', async c => { const b = z.object({ endpoint: z.string() }).parse(await c.req.json()); return read(c, async (q, w) => { await q('DELETE FROM push_sub WHERE endpoint = $1 AND member_id = $2', [b.endpoint, w.me]); return c.json({ ok: true }); }); });
  app.all('/api/*', () => { throw new AppError(404, 'missing', 'Not found.'); });
  return app;
}
const sortKeys = (v: any): any => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sortKeys(v[k])])) : v);
const squash = (r: { from: string; amount: number }[]) => r.sort((a, b) => (a.from < b.from ? -1 : 1)).filter((x, i, a) => !i || a[i - 1].amount !== x.amount);
/** Refuse spreadsheets that unpack to an unreasonable size. */
function guardZip(b: Buffer) { let total = 0; for (let i = 0; (i = b.indexOf('PK\x01\x02', i, 'latin1')) >= 0 && i + 28 < b.length; i += 46) total += b.readUInt32LE(i + 24); if (total > 60 * 1024 * 1024) throw new AppError(400, 'file', 'That spreadsheet is too large.'); }
