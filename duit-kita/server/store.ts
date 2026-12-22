import { isDeepStrictEqual } from 'node:util';
import { docSchemas, type Doc, type DocType, type Mark, type Member, type State, type TaskPatch, type TaskState, type Tx, type TxInput } from '../shared/schema.ts';
import type { Q } from './db.ts';

export class AppError extends Error { status: number; code: string; extra?: unknown; constructor(status: number, code: string, message: string, extra?: unknown) { super(message); this.status = status; this.code = code; this.extra = extra; } }
export interface Who { userId: string; hh: string; me: string; role: 'owner' | 'partner' }

export async function whoIs(q: Q, userId: string): Promise<Who | null> {
  const [m] = await q('SELECT id, household_id, role FROM member WHERE user_id = $1', [userId]);
  return m ? { userId, hh: m.household_id, me: m.id, role: m.role } : null;
}
const iso = (v: any) => (v instanceof Date ? v.toISOString() : v == null ? v : new Date(v).toISOString());
const TX = `id, date, kind, amount, account_id "accountId", to_account_id "toAccountId", card_id "cardId", category_id "categoryId", member_id "memberId", income_id "incomeId", task_key "taskKey",
  credited_on "creditedOn", on_behalf "onBehalf", reserve_of "reserveOf", note, source, import_id "importId", version, created_by "createdBy", created_at "createdAt"`;
const toTx = (r: any): Tx => ({ ...r, createdAt: iso(r.createdAt) });

export async function loadState(q: Q, w: Who): Promise<State> {
  const [h] = await q('SELECT id, name, rev FROM household'); if (!h) throw new AppError(403, 'no_household', 'You are not part of a household.');
  const members = await q(`SELECT id, name, role, user_id IS NOT NULL linked FROM member ORDER BY role`) as Member[];
  const docs = (await q(`SELECT id, type, data, version, updated_by "updatedBy", updated_at "updatedAt" FROM doc WHERE NOT deleted ORDER BY id`)).map(d => ({ ...d, updatedAt: iso(d.updatedAt) })) as Doc[];
  const txs = (await q(`SELECT ${TX} FROM tx WHERE NOT voided ORDER BY date, created_at, id`)).map(toTx);
  const states = await q('SELECT key, amount, due, note, waived, version FROM task_state') as TaskState[];
  const marks = (await q(`SELECT key, member_id "memberId", at, note FROM task_mark ORDER BY at`)).map(m => ({ ...m, at: iso(m.at) })) as Mark[];
  return { rev: h.rev, household: { id: h.id, name: h.name }, me: w.me, members, docs, txs, states, marks };
}

type DocSnap = { type: DocType; data: unknown };
export type Change =
  | { t: 'doc'; id: string; before: DocSnap | null; after: DocSnap | null }
  | { t: 'tx'; id: string; before: TxInput | null; after: TxInput | null }
  | { t: 'state'; id: string; before: TaskPatch | null; after: TaskPatch | null }
  | { t: 'mark'; id: string; memberId: string; before: boolean; after: boolean };
const inputOf = (t: Tx): TxInput => ({ id: t.id, date: t.date, kind: t.kind, amount: t.amount, accountId: t.accountId, toAccountId: t.toAccountId, cardId: t.cardId, categoryId: t.categoryId, memberId: t.memberId, incomeId: t.incomeId, taskKey: t.taskKey, creditedOn: t.creditedOn, onBehalf: t.onBehalf, reserveOf: t.reserveOf, note: t.note });
const clean = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

/** All writes for one household go through here: it takes the household lock, checks versions and keeps history. */
export class Writer {
  q: Q; w: Who; changes: Change[] = []; importId: string | null = null; touched = false;
  private constructor(q: Q, w: Who) { this.q = q; this.w = w; }
  static async open(q: Q, w: Who) { const l = await q('SELECT rev FROM household FOR UPDATE'); if (!l.length) throw new AppError(403, 'no_household', 'You are not part of a household.'); return new Writer(q, w); }

  private conflict(what: string, by?: string | null): never { throw new AppError(409, 'conflict', `${what} was changed by ${by && by !== this.w.me ? 'the other person' : 'another screen'} just now. Check the latest version and try again.`); }

  async putDoc(type: DocType, id: string, raw: unknown, version: number): Promise<void> {
    const p = docSchemas[type].safeParse(raw); if (!p.success) throw new AppError(400, 'invalid', p.error.issues[0].message);
    const data = clean(p.data) as any; await this.checkRefs(type, data);
    const [cur] = await this.q('SELECT type, data, version, deleted, updated_by FROM doc WHERE id = $1', [id]);
    if (!cur) {
      if (version !== 0) this.conflict('This record');
      await this.q('INSERT INTO doc(household_id, id, type, data, updated_by) VALUES ($1,$2,$3,$4::jsonb,$5)', [this.w.hh, id, type, JSON.stringify(data), this.w.me]);
    } else {
      if (cur.type !== type) throw new AppError(400, 'invalid', 'That id belongs to something else.');
      if (cur.deleted ? version !== 0 : cur.version !== version) this.conflict(data.name ?? 'This record', cur.updated_by);
      if (!cur.deleted && isDeepStrictEqual(cur.data, data)) return;
      await this.q('UPDATE doc SET data = $2::jsonb, version = version + 1, deleted = false, updated_by = $3, updated_at = now() WHERE id = $1', [id, JSON.stringify(data), this.w.me]);
    }
    this.changes.push({ t: 'doc', id, before: cur && !cur.deleted ? { type, data: cur.data } : null, after: { type, data } });
  }
  async dropDoc(id: string, version: number | null) {
    const [cur] = await this.q('SELECT type, data, version, updated_by FROM doc WHERE id = $1 AND NOT deleted', [id]); if (!cur) return;
    if (version !== null && cur.version !== version) this.conflict(cur.data.name ?? 'This record', cur.updated_by);
    if (await this.inUse(id)) throw new AppError(409, 'in_use', `${cur.data.name ?? 'This record'} has transactions or other records linked to it, so it cannot be deleted.`);
    await this.q('UPDATE doc SET deleted = true, version = version + 1, updated_by = $2, updated_at = now() WHERE id = $1', [id, this.w.me]);
    this.changes.push({ t: 'doc', id, before: { type: cur.type, data: cur.data }, after: null });
  }
  async inUse(id: string) {
    const [u] = await this.q(`SELECT EXISTS (SELECT 1 FROM tx WHERE NOT voided AND ($1 IN (account_id, to_account_id, card_id, category_id, income_id, reserve_of) OR task_key LIKE 'c:' || $1 || ':%' OR task_key = 's:' || $1))
      OR EXISTS (SELECT 1 FROM doc WHERE NOT deleted AND (data->>'cardId' = $1 OR data->>'categoryId' = $1 OR (type = 'provision' AND data->'cardIds' ? $1))) used`, [id]);
    return u.used as boolean;
  }
  private async need(id: string | null | undefined, type: DocType, label: string) {
    if (!id) return; const [d] = await this.q('SELECT data FROM doc WHERE id = $1 AND type = $2 AND NOT deleted', [id, type]); if (!d) throw new AppError(400, 'missing', `That ${label} no longer exists.`); return d.data;
  }
  private async checkRefs(type: DocType, d: any) {
    const people = new Set((await this.q('SELECT id FROM member')).map(m => m.id));
    for (const k of ['owner', 'assignee', 'extraMember']) if (d[k] && d[k] !== 'joint' && d[k] !== 'both' && !people.has(d[k])) throw new AppError(400, 'invalid', 'Choose a person in this household.');
    if (type === 'statement') await this.need(d.cardId, 'card', 'card');
    if (type === 'provision') for (const c of d.cardIds) await this.need(c, 'card', 'card');
    if (type === 'commitment') { await this.need(d.categoryId, 'category', 'category'); await this.need(d.salaryDeduction, 'income', 'income'); }
  }
  async getTx(id: string): Promise<Tx | null> { const [r] = await this.q(`SELECT ${TX} FROM tx WHERE id = $1 AND NOT voided`, [id]); return r ? toTx(r) : null; }
  private async checkTx(t: TxInput) {
    const acc = await this.need(t.accountId, 'account', 'account'); await this.need(t.toAccountId, 'account', 'account'); await this.need(t.cardId, 'card', 'card'); await this.need(t.categoryId, 'category', 'category');
    await this.need(t.incomeId, 'income', 'income'); await this.need(t.reserveOf, 'commitment', 'commitment');
    if (acc && ['savings', 'third_party'].includes(acc.kind) && ['expense', 'card_payment'].includes(t.kind)) throw new AppError(400, 'protected', 'Move the money out of savings first. Savings and money held for others cannot be spent directly.');
  }
  private vals(t: TxInput) { return [t.id, t.date, t.kind, t.amount, t.accountId, t.toAccountId, t.cardId, t.categoryId, t.memberId, t.incomeId, t.taskKey, t.creditedOn, t.onBehalf, t.reserveOf, t.note]; }
  /** Returns false when this exact request was already saved (safe to retry after losing connection). */
  async addTx(t: TxInput, source = 'manual'): Promise<boolean> {
    const [dup] = await this.q('SELECT voided FROM tx WHERE id = $1', [t.id]); if (dup) return false;
    await this.checkTx(t);
    await this.q(`INSERT INTO tx(household_id, id, date, kind, amount, account_id, to_account_id, card_id, category_id, member_id, income_id, task_key, credited_on, on_behalf, reserve_of, note, source, import_id, created_by, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,clock_timestamp())`, [this.w.hh, ...this.vals(t), source, this.importId, this.w.me]);
    this.changes.push({ t: 'tx', id: t.id, before: null, after: clean(t) }); return true;
  }
  async editTx(t: TxInput, version: number | null) {
    const cur = await this.getTx(t.id); if (!cur) throw new AppError(409, 'conflict', 'This transaction was removed. Refresh to see the latest list.');
    if (version !== null && cur.version !== version) this.conflict('This transaction');
    await this.checkTx(t);
    await this.q(`UPDATE tx SET date=$2, kind=$3, amount=$4, account_id=$5, to_account_id=$6, card_id=$7, category_id=$8, member_id=$9, income_id=$10, task_key=$11, credited_on=$12, on_behalf=$13, reserve_of=$14, note=$15, version = version + 1 WHERE id = $1`, this.vals(t));
    this.changes.push({ t: 'tx', id: t.id, before: inputOf(cur), after: clean(t) });
  }
  async voidTx(id: string, version: number | null) {
    const cur = await this.getTx(id); if (!cur) return; if (version !== null && cur.version !== version) this.conflict('This transaction');
    await this.q('UPDATE tx SET voided = true, version = version + 1 WHERE id = $1', [id]);
    this.changes.push({ t: 'tx', id, before: inputOf(cur), after: null });
  }
  async putState(key: string, p: TaskPatch, version: number | null) {
    const [cur] = await this.q('SELECT amount, due, note, waived, version FROM task_state WHERE key = $1', [key]);
    if (version !== null && (cur?.version ?? 0) !== version) this.conflict('This bill');
    if (cur) await this.q('UPDATE task_state SET amount=$2, due=$3, note=$4, waived=$5, version = version + 1 WHERE key = $1', [key, p.amount, p.due, p.note, p.waived]);
    else await this.q('INSERT INTO task_state(household_id, key, amount, due, note, waived) VALUES ($1,$2,$3,$4,$5,$6)', [this.w.hh, key, p.amount, p.due, p.note, p.waived]);
    const { version: _v, ...b } = cur ?? { version: 0 }; this.changes.push({ t: 'state', id: key, before: cur ? (b as TaskPatch) : null, after: p });
  }
  async mark(key: string, memberId: string, on: boolean, note = '') {
    const r = on ? await this.q('INSERT INTO task_mark(household_id, key, member_id, note) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING key', [this.w.hh, key, memberId, note])
      : await this.q('DELETE FROM task_mark WHERE key = $1 AND member_id = $2 RETURNING key', [key, memberId]);
    if (r.length) this.changes.push({ t: 'mark', id: key, memberId, before: !on, after: on });
  }
  async finish(label: string): Promise<string | null> {
    if (!this.changes.length && !this.touched) return null;
    await this.q('UPDATE household SET rev = rev + 1');
    const [h] = await this.q('INSERT INTO history(household_id, member_id, label, changes, import_id) VALUES ($1,$2,$3,$4::jsonb,$5) RETURNING id', [this.w.hh, this.w.me, label.slice(0, 200), JSON.stringify(this.changes), this.importId]);
    return h.id;
  }
  /** Reverse a change set. Anything edited since then is protected unless `lenient`, which skips and reports it. */
  async revert(changes: Change[], lenient = false): Promise<string[]> {
    const kept: string[] = [];
    const stop = (what: string) => { if (!lenient) throw new AppError(409, 'conflict', `${what} was changed again after this, so it cannot be undone automatically. Edit it directly.`); kept.push(what); };
    for (const c of [...changes].reverse()) {
      if (c.t === 'doc') {
        const [cur] = await this.q('SELECT type, data, version FROM doc WHERE id = $1 AND NOT deleted', [c.id]); const label = cur?.data?.name ?? 'A record';
        if (!isDeepStrictEqual(cur ? cur.data : null, c.after ? c.after.data : null)) { stop(label); continue; }
        if (c.before) await this.putDoc(c.before.type, c.id, c.before.data, cur?.version ?? 0);
        else if (await this.inUse(c.id)) stop(label); else await this.dropDoc(c.id, null);
      } else if (c.t === 'tx') {
        const cur = await this.getTx(c.id);
        if (!c.before) { if (cur && !lenient && !isDeepStrictEqual(clean(inputOf(cur)), c.after)) { stop('A transaction'); continue; } await this.voidTx(c.id, null); continue; }
        if (!isDeepStrictEqual(cur ? clean(inputOf(cur)) : null, c.after)) { stop('A transaction'); continue; }
        if (cur) await this.editTx(c.before, null);
        else { await this.checkTx(c.before); await this.q('UPDATE tx SET voided = false, version = version + 1 WHERE id = $1', [c.id]); this.changes.push({ t: 'tx', id: c.id, before: null, after: c.before }); }
      } else if (c.t === 'state') {
        const [cur] = await this.q('SELECT amount, due, note, waived FROM task_state WHERE key = $1', [c.id]);
        if (!isDeepStrictEqual(cur ? { ...cur } : null, c.after)) { stop('A bill'); continue; }
        await this.putState(c.id, c.before ?? { amount: null, due: null, note: '', waived: null }, null);
      } else await this.mark(c.id, c.memberId, c.before);
    }
    return kept;
  }
}
