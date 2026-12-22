import { addDays, addMonths, dayDiff, dayIn, dayNum, daysIn, dow, fmtDay, fmtMonth, isoToDayKL, monthDiff, monthOf, shortDay, type Day, type Month } from './dates.ts';
import { spread, sum, type Sen } from './money.ts';
import type { Doc, DocData, DocType, Mark, State, Tx } from './schema.ts';

export function docs<K extends DocType>(s: State, type: K): Doc<K>[] {
  return s.docs.filter(d => d.type === type) as Doc<K>[];
}
export function doc<K extends DocType>(s: State, type: K, id: string | null | undefined): Doc<K> | undefined {
  return s.docs.find(d => d.type === type && d.id === id) as Doc<K> | undefined;
}
export const DEFAULT_SETTINGS: DocData['settings'] = { buffer: 0, savingsReplace: 0, extraMember: '', startMonth: '2000-01', staleDays: 7 };
export const settings = (s: State): DocData['settings'] => docs(s, 'settings')[0]?.data ?? DEFAULT_SETTINGS;
export const memberName = (s: State, id: string | null | undefined) =>
  id === 'both' || id === 'joint' ? 'Both' : s.members.find(m => m.id === id)?.name ?? 'Household';

/** Latest revision that has started by the given month. */
export function revAt<T extends { from: Month }>(revs: T[], m: Month): T | undefined {
  let best: T | undefined;
  for (const r of revs) if (r.from <= m && (!best || r.from >= best.from)) best = r;
  return best;
}
export function activeIn(c: { from: Month; to: Month | null }, m: Month) { return c.from <= m && (!c.to || m <= c.to); }

/* ───────────────────────── Tasks ───────────────────────── */

export type TaskKind = 'bill' | 'card' | 'card_estimate' | 'income' | 'routine';
export type TaskStatus = 'done' | 'partial' | 'awaiting_credit' | 'awaiting_mark' | 'ticked_unpaid' | 'open' | 'waived' | 'rolled';
export interface Task {
  key: string; kind: TaskKind; month: Month; title: string; refId: string; owner: string; assignees: string[];
  actionDate: Day; dueDate: Day | null; date: Day; estimated: boolean; amountEstimated: boolean;
  amount: Sen; paid: Sen; credited: Sen; remaining: Sen; status: TaskStatus; marks: Mark[]; txs: Tx[];
  note: string; detail?: string; verify?: string; essential: boolean; incomplete?: boolean; version: number; waived: string | null;
}
const assigneesOf = (s: State, a: string) => (a === 'both' || a === 'joint' ? s.members.map(m => m.id) : [a]);

function overlay(s: State, t: Omit<Task, 'paid' | 'credited' | 'remaining' | 'status' | 'marks' | 'txs' | 'note' | 'version' | 'waived'>, txs: Tx[]): Task {
  const st = s.states.find(x => x.key === t.key);
  const marks = s.marks.filter(m => m.key === t.key);
  let { amount, dueDate, date, estimated, amountEstimated } = t;
  if (st?.amount != null) { amount = st.amount; amountEstimated = false; }
  if (st?.due) { dueDate = st.due; date = st.due; estimated = false; }
  const paid = sum(txs.map(x => (x.kind === 'refund' ? -x.amount : x.amount)));
  const credited = sum(txs.map(x => (x.kind === 'refund' ? -x.amount : x.kind === 'card_payment' && !x.creditedOn ? 0 : x.amount)));
  const waived = st?.waived ?? null;
  const remaining = waived ? 0 : t.kind === 'income' ? (txs.length ? 0 : amount) : Math.max(0, amount - paid);
  const allMarked = t.assignees.length > 0 && t.assignees.every(a => marks.some(m => m.memberId === a));
  let status: TaskStatus;
  if (waived) status = 'waived';
  else if (t.kind === 'routine') status = allMarked ? 'done' : 'open';
  else if (t.kind === 'income') status = txs.length ? 'done' : 'open';
  else if (remaining > 0) status = paid > 0 ? 'partial' : marks.length ? 'ticked_unpaid' : 'open';
  else if (credited < amount) status = 'awaiting_credit';
  else status = allMarked ? 'done' : 'awaiting_mark';
  return { ...t, amount, dueDate, date, estimated, amountEstimated, paid, credited, remaining, status, marks, txs, note: st?.note ?? '', version: st?.version ?? 0, waived };
}

export interface Ctx { s: State; today: Day; byTask: Map<string, Tx[]>; cache: Map<Month, Task[]> }
export function ctx(s: State, today: Day): Ctx {
  const byTask = new Map<string, Tx[]>();
  for (const t of s.txs) if (t.taskKey) (byTask.get(t.taskKey) ?? byTask.set(t.taskKey, []).get(t.taskKey)!).push(t);
  return { s, today, byTask, cache: new Map() };
}
const latestStatement = (s: State, cardId: string, before?: (d: DocData['statement']) => boolean) =>
  docs(s, 'statement').filter(d => d.data.cardId === cardId && (!before || before(d.data))).sort((a, b) => (a.data.due < b.data.due ? 1 : -1))[0];

/** Everything to do that belongs to one month. Keys are deterministic, so nothing can be generated twice. */
export function tasksFor(c: Ctx, m: Month): Task[] {
  const hit = c.cache.get(m); if (hit) return hit;
  const { s } = c; const out: Task[] = [];
  const push = (t: Parameters<typeof overlay>[1]) => out.push(overlay(s, t, c.byTask.get(t.key) ?? []));
  const start = settings(s).startMonth;
  if (m < start) { c.cache.set(m, out); return out; }

  for (const d of docs(s, 'commitment')) {
    const x = d.data;
    if (!activeIn(x, m) || monthDiff(x.from, m) % x.every !== 0) continue;
    const r = revAt(x.revisions, m); if (!r) continue;
    const key = `c:${d.id}:${m}`;
    if (r.amount === 0 && !c.byTask.has(key)) continue;
    const act = dayIn(m, r.actionDay ?? x.actionDay);
    const dueDay = r.dueDay !== undefined ? r.dueDay : x.dueDay;
    const due = dueDay ? dayIn(m, dueDay) : null;
    push({ key, kind: 'bill', month: m, title: x.name, refId: d.id, owner: x.owner, assignees: assigneesOf(s, x.assignee),
      actionDate: due && due < act ? due : act, dueDate: due, date: due ?? act, estimated: !due, amountEstimated: false, amount: r.amount, verify: x.verify, detail: x.note, essential: x.essential });
  }

  const provided = new Set<string>();
  const cards = docs(s, 'card').filter(k => k.data.kind === 'credit');
  const known = (cardId: string) => docs(s, 'statement').filter(d => d.data.cardId === cardId && monthOf(d.data.due) === m);
  for (const p of docs(s, 'provision')) {
    if (p.data.month !== m) continue;
    // The combined provision only stands while none of its statements is known.
    if (p.data.cardIds.some(id => known(id).length)) continue;
    const ds = p.data.cardIds.map(id => latestStatement(s, id, x => monthOf(x.due) < m)?.data.due).filter(Boolean).map(x => dayIn(m, dayNum(x!))).sort();
    const date = ds[0] ?? dayIn(m, -1);
    p.data.cardIds.forEach(id => provided.add(id));
    push({ key: `p:${p.id}`, kind: 'card_estimate', month: m, title: p.data.name, refId: p.id, owner: cards.find(k => k.id === p.data.cardIds[0])?.data.owner ?? 'joint',
      assignees: assigneesOf(s, cards.find(k => k.id === p.data.cardIds[0])?.data.owner ?? 'both'), actionDate: date, dueDate: null, date, estimated: true, amountEstimated: true,
      amount: p.data.amount, essential: true, incomplete: true, detail: 'Temporary provision. It is replaced as soon as the new statements are entered.' });
  }
  for (const k of cards) {
    const now = known(k.id);
    for (const st of now) {
      const key = `s:${st.id}`;
      push({ key, kind: 'card', month: m, title: `${k.data.name} minimum`, refId: st.id, owner: k.data.owner, assignees: assigneesOf(s, k.data.owner),
        actionDate: addDays(st.data.due, -3), dueDate: st.data.due, date: st.data.due, estimated: false, amountEstimated: false, amount: st.data.minimum,
        essential: true, verify: st.data.needsCheck ? 'Check with the bank whether this minimum has already been paid.' : undefined, detail: st.data.note });
      const t = out[out.length - 1];
      // A newer statement already contains whatever was left unpaid on this one.
      if (t.remaining > 0 && docs(s, 'statement').some(o => o.data.cardId === k.id && o.data.due > st.data.due)) { t.status = 'rolled'; t.remaining = 0; }
    }
    if (!now.length && !provided.has(k.id)) {
      const last = latestStatement(s, k.id, x => monthOf(x.due) < m);
      if (!last || last.data.balance === 0) continue;
      const date = dayIn(m, dayNum(last.data.due));
      push({ key: `e:${k.id}:${m}`, kind: 'card_estimate', month: m, title: `${k.data.name} minimum (estimate)`, refId: k.id, owner: k.data.owner, assignees: assigneesOf(s, k.data.owner),
        actionDate: date, dueDate: null, date, estimated: true, amountEstimated: true, amount: last.data.minimum, essential: true, incomplete: true,
        detail: `Uses the minimum from the statement due ${fmtDay(last.data.due)}. Enter the new statement when it arrives.` });
    }
  }

  for (const d of docs(s, 'income')) {
    const x = d.data; if (!activeIn(x, m)) continue;
    const r = revAt(x.revisions, m); if (!r) continue;
    const key = `i:${d.id}:${m}`;
    if (r.amount === 0 && !c.byTask.has(key)) continue;
    const date = dayIn(m, r.day ?? x.day);
    push({ key, kind: 'income', month: m, title: x.name, refId: d.id, owner: x.owner, assignees: assigneesOf(s, x.owner), actionDate: date, dueDate: null, date,
      estimated: x.dayEstimated, amountEstimated: true, amount: r.amount, essential: false, detail: x.note });
  }

  for (const d of docs(s, 'routine')) {
    const x = d.data; if (x.archived || m < x.from) continue;
    const dates: Day[] = [];
    if (x.rule.type === 'monthly') dates.push(dayIn(m, x.rule.day));
    else for (let i = 1; i <= daysIn(m); i++) { const y = dayIn(m, i); if (dow(y) === x.rule.dow) dates.push(y); }
    for (const date of dates) push({ key: `r:${d.id}:${date}`, kind: 'routine', month: m, title: x.name, refId: d.id, owner: x.assignee, assignees: assigneesOf(s, x.assignee),
      actionDate: date, dueDate: null, date, estimated: false, amountEstimated: false, amount: 0, detail: x.detail, essential: false });
  }
  out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.title.localeCompare(b.title)));
  c.cache.set(m, out);
  return out;
}
export const isPay = (t: Task) => t.kind === 'bill' || t.kind === 'card' || t.kind === 'card_estimate';

/** Unpaid items from earlier months. They keep their original key and date, so the debt is never copied. */
export function arrears(c: Ctx, m: Month): Task[] {
  const start = settings(c.s).startMonth; const out: Task[] = [];
  const cur = monthOf(c.today); const end = m < cur ? m : cur;
  for (let x = start < addMonths(end, -24) ? addMonths(end, -24) : start; x < end; x = addMonths(x, 1))
    out.push(...tasksFor(c, x).filter(t => isPay(t) && t.kind !== 'card_estimate' && t.remaining > 0));
  return out;
}
export function findTask(c: Ctx, key: string): Task | undefined {
  const m = /(\d{4}-\d{2})(-\d{2})?$/.exec(key);
  if (key.startsWith('s:')) { const st = doc(c.s, 'statement', key.slice(2)); return st && tasksFor(c, monthOf(st.data.due)).find(t => t.key === key); }
  if (key.startsWith('p:')) { const p = doc(c.s, 'provision', key.slice(2)); return p && tasksFor(c, p.data.month).find(t => t.key === key); }
  return m ? tasksFor(c, m[1]).find(t => t.key === key) : undefined;
}

/* ───────────────────────── Accounts and cards ───────────────────────── */

/** A transaction moves a balance only when it happened after that balance was confirmed. */
function afterAnchor(t: Tx, a: { asOf: Day; asOfAt: string }) {
  return t.date > a.asOf || (t.date === a.asOf && t.createdAt > a.asOfAt);
}
export function accountBalance(s: State, id: string): Sen {
  const a = doc(s, 'account', id)!; let b = a.data.balance;
  for (const t of s.txs) {
    if (t.accountId !== id && t.toAccountId !== id) continue;
    if (!afterAnchor(t, a.data)) continue;
    if (t.toAccountId === id) b += t.amount;
    else if (t.kind === 'income' || t.kind === 'refund') b += t.amount;
    else if (t.kind !== 'set_aside') b -= t.amount;
  }
  return b;
}
export const isOperating = (a: Doc<'account'>) => ['bank', 'cash', 'ewallet'].includes(a.data.kind);

export interface CardView {
  id: string; name: string; owner: string; kind: 'credit' | 'paylater'; statement?: Doc<'statement'>; statementBalance: Sen | null; current: Sen;
  purchases: Sen; charges: Sen; credited: Sen; pending: Sen; refunds: Sen; protect: Sen; minimum: Sen | null; minRemaining: Sen; overLimit: boolean | null; data: DocData['card'];
}
export function cardView(c: Ctx, id: string): CardView {
  const { s } = c; const k = doc(s, 'card', id)!;
  const st = latestStatement(s, id); const since = st?.data.asOf ?? '0000-00-00';
  // Purchases older than the first statement we hold are part of the opening debt, not new spending.
  const origin = docs(s, 'statement').filter(d => d.data.cardId === id).map(d => d.data.asOf).sort()[0] ?? '0000-00-00';
  let purchases = 0, charges = 0, credited = 0, pending = 0, refunds = 0;
  let billed = 0, fresh = 0; // new purchases whose cash must stay protected
  const own = s.txs.filter(t => t.cardId === id).sort((a, b) => (a.date + a.createdAt < b.date + b.createdAt ? -1 : 1));
  const minLeft = new Map<string, Sen>(docs(s, 'statement').filter(d => d.data.cardId === id).map(d => [d.id, d.data.minimum]));
  for (const t of own) {
    const isNew = t.date > since;
    if (t.kind === 'expense') { if (isNew) { purchases += t.amount; fresh += t.amount; } else if (t.date > origin) billed += t.amount; }
    else if (t.kind === 'charge') { if (isNew) charges += t.amount; }
    else if (t.kind === 'refund') { if (isNew) refunds += t.amount; const x = Math.min(fresh, t.amount); fresh -= x; billed = Math.max(0, billed - (t.amount - x)); }
    else if (t.kind === 'card_payment') {
      if (!t.creditedOn) pending += t.amount; else if (t.creditedOn > since) credited += t.amount;
      let left = t.amount; const sid = t.taskKey?.startsWith('s:') ? t.taskKey.slice(2) : null;
      if (sid && minLeft.has(sid)) { const x = Math.min(left, minLeft.get(sid)!); minLeft.set(sid, minLeft.get(sid)! - x); left -= x; }
      const b = Math.min(billed, left); billed -= b; left -= b; fresh -= Math.min(fresh, left);
    }
  }
  const current = (st?.data.balance ?? 0) + purchases + charges - credited - refunds;
  const minRemaining = st ? findTask(c, `s:${st.id}`)?.remaining ?? 0 : 0;
  const over = Math.max(0, billed - minRemaining); // the minimum already protects part of billed purchases
  return { id, name: k.data.name, owner: k.data.owner, kind: k.data.kind, statement: st, statementBalance: st?.data.balance ?? null, current, purchases, charges, credited, pending, refunds,
    protect: k.data.kind === 'credit' ? over + fresh : 0, minimum: st?.data.minimum ?? null, minRemaining, overLimit: k.data.limit ? current > k.data.limit : null, data: k.data };
}
export const creditCards = (c: Ctx) => docs(c.s, 'card').filter(k => k.data.kind === 'credit').map(k => cardView(c, k.id));

export function reserves(s: State): Sen {
  return Math.max(0, sum(s.txs.map(t => (t.kind === 'set_aside' ? t.amount : t.reserveOf && t.kind === 'expense' ? -t.amount : 0))));
}
export interface Cash { real: Sen; accounts: { id: string; name: string; owner: string; amount: Sen; confirmed: boolean; asOf: Day }[]; reserved: Sen; stale: boolean; oldest: Day | null; confirmed: boolean }
export function cash(c: Ctx): Cash {
  const accounts = docs(c.s, 'account').filter(isOperating).map(a => ({ id: a.id, name: a.data.name, owner: a.data.owner, amount: accountBalance(c.s, a.id), confirmed: a.data.confirmed, asOf: a.data.asOf }));
  const oldest = accounts.map(a => a.asOf).sort()[0] ?? null;
  const stale = !oldest || dayDiff(oldest, c.today) > settings(c.s).staleDays;
  return { real: sum(accounts.map(a => a.amount)), accounts, reserved: reserves(c.s), stale, oldest, confirmed: accounts.length > 0 && accounts.every(a => a.confirmed) };
}

/* ───────────────────────── Budget ───────────────────────── */

export const isEveryday = (s: State, cat: string | null) => !!cat && !!doc(s, 'category', cat)?.data.everyday;
const spendSign = (t: Tx) => (t.onBehalf ? 0 : t.kind === 'expense' || t.kind === 'charge' ? 1 : t.kind === 'refund' ? -1 : 0);

export interface BudgetView {
  month: Month; hasBudget: boolean; total: Sen; first: Sen; second: Sen; spent: Sen; spentFirst: Sen; spentSecond: Sen; left: Sen;
  halfLeft: Sen; futureHalf: Sen; daysLeft: number; perDay: Sen; half: 1 | 2;
  cats: { id: string; name: string; icon?: string; cap: Sen | null; spent: Sen; left: Sen | null; last: Sen; change: Sen }[];
  compare: { label: string; current: Sen; previous: Sen | null; partial: boolean; note: string };
  bills: { id: string; name: string; spent: Sen }[];
}
export function budgetView(c: Ctx, m: Month): BudgetView {
  const { s, today } = c; const rev = revAt(docs(s, 'budget')[0]?.data.revisions ?? [], m);
  const total = rev?.total ?? 0, first = rev?.first ?? 0, second = rev?.second ?? 0;
  const cur = monthOf(today); const upto = m === cur ? dayNum(today) : daysIn(m);
  const everyday = s.txs.filter(t => isEveryday(s, t.categoryId) && spendSign(t));
  const inMonth = (t: Tx, mm: Month, limit = 31) => monthOf(t.date) === mm && dayNum(t.date) <= limit;
  const tot = (xs: Tx[]) => sum(xs.map(t => t.amount * spendSign(t)));
  const now = everyday.filter(t => inMonth(t, m)); const prevM = addMonths(m, -1);
  const prev = everyday.filter(t => inMonth(t, prevM, m === cur ? upto : 31));
  const spent = tot(now), spentFirst = tot(now.filter(t => dayNum(t.date) <= 14)), spentSecond = spent - spentFirst;
  const left = total - spent;
  const half: 1 | 2 = m > cur ? 1 : m < cur ? 2 : dayNum(today) <= 14 ? 1 : 2;
  // Category limits and the two halves describe the same money, so each is only ever used once.
  const halfLeft = half === 1 ? Math.max(0, Math.min(first - spentFirst, left)) : Math.max(0, left);
  const futureHalf = half === 1 ? Math.max(0, Math.min(second, left - halfLeft)) : 0;
  const daysLeft = m < cur ? 0 : m > cur ? 14 : (half === 1 ? 14 : daysIn(m)) - dayNum(today) + 1;
  const cats = docs(s, 'category').filter(k => k.data.everyday && !k.data.archived).sort((a, b) => a.data.sort - b.data.sort).map(k => {
    const sp = tot(now.filter(t => t.categoryId === k.id)); const last = tot(prev.filter(t => t.categoryId === k.id)); const cap = rev?.caps[k.id] ?? null;
    return { id: k.id, name: k.data.name, icon: k.data.icon, cap, spent: sp, left: cap == null ? null : cap - sp, last, change: sp - last };
  });
  const ref = docs(s, 'reference').filter(r => r.data.month <= prevM).sort((a, b) => (a.data.month < b.data.month ? 1 : -1))[0];
  const compare = prev.length
    ? { label: `${m === cur ? `1–${upto} ` : ''}${fmtMonth(prevM)}`, current: spent, previous: tot(prev), partial: false, note: m === cur ? 'Same number of days in both months.' : 'Full month against full month.' }
    : ref ? { label: ref.data.label, current: spent, previous: ref.data.total, partial: true, note: `${ref.data.note ?? 'Partial reference'} Full ${fmtMonth(ref.data.month)}, not an equal period.` }
    : { label: fmtMonth(prevM), current: spent, previous: null, partial: false, note: 'No spending recorded for the previous period yet.' };
  const billMap = new Map<string, Sen>();
  for (const t of s.txs) {
    if (!inMonth(t, m) || !spendSign(t) || isEveryday(s, t.categoryId)) continue;
    const com = t.taskKey?.startsWith('c:') ? doc(s, 'commitment', t.taskKey.split(':')[1]) : undefined;
    if (com && com.data.counts !== 'spend') continue; // repaying debt or saving is not spending
    const k = t.categoryId ?? com?.data.categoryId ?? 'other'; billMap.set(k, (billMap.get(k) ?? 0) + t.amount * spendSign(t));
  }
  const bills = [...billMap].map(([id, x]) => ({ id, name: doc(s, 'category', id)?.data.name ?? 'Uncategorised', spent: x })).sort((a, b) => b.spent - a.spent);
  return { month: m, hasBudget: !!rev, total, first, second, spent, spentFirst, spentSecond, left, halfLeft, futureHalf, daysLeft, perDay: daysLeft > 0 ? Math.floor(halfLeft / daysLeft) : 0, half, cats, compare, bills };
}

/* ───────────────────────── Month plan (income − commitments, no carried cash) ───────────────────────── */

export interface Line { label: string; amount: Sen; note?: string; key?: string }
export interface Plan {
  month: Month; income: Line[]; oneOff: Line[]; incomeTotal: Sen; oneOffTotal: Sen; byOwner: { owner: string; name: string; total: Sen; lines: Line[] }[];
  household: Sen; nonCard: Sen; capacity: Sen; cards: (Line & { owner: string; estimated: boolean })[]; cardTotal: Sen; cardsKnown: Sen; without: Sen; result: Sen;
  early: { income: Sen; bills: Sen; cards: Sen; needs: Sen; result: Sen; lines: Line[] };
}
/** Income belongs to its own month unless its date was moved. */
function incomeIn(c: Ctx, m: Month): Task[] {
  return [-2, -1, 0, 1].flatMap(n => tasksFor(c, addMonths(m, n)).filter(t => t.kind === 'income' && !t.waived && (c.s.states.find(x => x.key === t.key)?.due && !t.txs.length ? monthOf(t.date) : t.month) === m));
}
const effective = (t: Task) => (t.waived ? 0 : t.kind === 'income' && t.txs.length ? t.paid : Math.max(t.amount, t.paid));

export function plan(c: Ctx, m: Month): Plan {
  const { s } = c; const all = tasksFor(c, m); const inc = incomeIn(c, m);
  const isOne = (t: Task) => doc(s, 'income', t.refId)?.data.kind === 'oneoff';
  const line = (t: Task): Line => ({ label: t.title, amount: effective(t), key: t.key, note: t.kind === 'income' ? (t.txs.length ? 'Received' : `Expected ${shortDay(t.date)}${t.estimated ? ' (estimate)' : ''}`) : `${t.dueDate ? 'Due' : 'Planned'} ${shortDay(t.date)}${t.estimated ? ' (estimate)' : ''}` });
  const income = inc.filter(t => !isOne(t)).map(line), oneOff = inc.filter(isOne).map(line);
  const bills = all.filter(t => t.kind === 'bill'); const cardT = all.filter(t => (t.kind === 'card' || t.kind === 'card_estimate') && t.status !== 'rolled');
  const owners = [...s.members.map(x => x.id), 'joint'];
  const byOwner = owners.map(o => { const lines = bills.filter(t => t.owner === o).map(line); return { owner: o, name: memberName(s, o), lines, total: sum(lines.map(l => l.amount)) }; }).filter(o => o.lines.length);
  const b = budgetView(c, m); const household = Math.max(b.total, b.spent);
  const nonCard = sum(byOwner.map(o => o.total)) + household;
  const incomeTotal = sum(income.map(l => l.amount)), oneOffTotal = sum(oneOff.map(l => l.amount));
  const cards = cardT.map(t => ({ ...line(t), owner: t.owner, estimated: t.amountEstimated })); const cardTotal = sum(cards.map(l => l.amount));
  const e14 = (t: Task) => t.date <= dayIn(m, 14);
  const eInc = sum(inc.filter(e14).map(effective)); const eBills = sum(bills.filter(e14).map(effective)); const eCards = sum(cardT.filter(e14).map(effective));
  const eHouse = Math.max(b.first, b.spentFirst); const needs = eBills + eHouse + eCards;
  return { month: m, income, oneOff, incomeTotal, oneOffTotal, byOwner, household, nonCard, capacity: incomeTotal - nonCard, cards, cardTotal, cardsKnown: sum(cards.filter(k => !k.estimated).map(k => k.amount)),
    without: incomeTotal - nonCard - cardTotal, result: incomeTotal + oneOffTotal - nonCard - cardTotal,
    early: { income: eInc, bills: eBills + eHouse, cards: eCards, needs, result: eInc - needs, lines: [
      { label: 'Income dated 1–14', amount: eInc }, { label: 'Bills dated 1–14', amount: -eBills }, { label: 'Household limit 1–14', amount: -eHouse }, { label: 'Card minimums due 1–14', amount: -eCards }] } };
}

/** A month recorded only from its middle has no income plan, so its result means nothing. */
export const hasIncome = (c: Ctx, m: Month) => tasksFor(c, m).some(t => t.kind === 'income');

/* ───────────────────────── Day-by-day cash forecast ───────────────────────── */

export interface Ev { date: Day; label: string; amount: Sen; kind: 'income' | 'bill' | 'card' | 'household' | 'protected'; estimated: boolean; key?: string }
export interface Forecast { opening: Sen; from: Day; days: { date: Day; balance: Sen; events: Ev[] }[]; low: { date: Day; balance: Sen }; firstShort: { date: Day; balance: Sen; cause: Ev[] } | null; late: Task[]; end: Sen }

export function events(c: Ctx, until: Day): { events: Ev[]; late: Task[] } {
  const { s, today } = c; const out: Ev[] = []; const late: Task[] = []; const cur = monthOf(today);
  const at = (d: Day) => (d < today ? today : d);
  const pay = (t: Task) => { if (t.remaining > 0 && at(t.date) <= until) out.push({ date: at(t.date), label: t.title, amount: -t.remaining, kind: t.kind === 'bill' ? 'bill' : 'card', estimated: t.estimated || t.amountEstimated, key: t.key }); };
  arrears(c, cur).forEach(pay);
  const start = settings(s).startMonth;
  const seenIncome = new Set<string>();
  for (let m = addMonths(cur, -1); m <= monthOf(until); m = addMonths(m, 1)) {
    if (m < start) continue;
    for (const t of tasksFor(c, m)) if (t.kind === 'income' && !t.waived && t.remaining > 0 && !seenIncome.has(t.key)) {
      seenIncome.add(t.key);
      // Money that is late is not counted until someone confirms it arrived.
      if (t.date < today) late.push(t); else if (t.date <= until) out.push({ date: t.date, label: t.title, amount: t.remaining, kind: 'income', estimated: true, key: t.key });
    }
    if (m < cur) continue;
    tasksFor(c, m).filter(isPay).forEach(pay);
    const b = budgetView(c, m); if (!b.hasBudget) continue;
    const put = (from: Day, to: Day, amount: Sen) => { const n = dayDiff(from, to) + 1; spread(amount, n).forEach((a, i) => { const d = addDays(from, i); if (a && d <= until) out.push({ date: d, label: 'Household spending', amount: -a, kind: 'household', estimated: true }); }); };
    const f = m === cur ? today : dayIn(m, 1);
    if (dayNum(f) <= 14) { put(f, dayIn(m, 14), b.halfLeft); put(dayIn(m, 15), dayIn(m, -1), b.futureHalf); } else put(f, dayIn(m, -1), b.halfLeft);
  }
  for (const k of creditCards(c)) if (k.protect > 0) {
    let d = k.statement?.data.due ?? dayIn(cur, -1); while (d < today) d = dayIn(addMonths(monthOf(d), 1), dayNum(k.statement?.data.due ?? d));
    if (d <= until) out.push({ date: d, label: `New purchases on ${k.name}`, amount: -k.protect, kind: 'protected', estimated: true });
  }
  return { events: out, late };
}
export function forecast(c: Ctx, until: Day): Forecast {
  const cs = cash(c); const opening = cs.real - cs.reserved; const { events: ev, late } = events(c, until);
  const by = new Map<Day, Ev[]>(); for (const e of ev) (by.get(e.date) ?? by.set(e.date, []).get(e.date)!).push(e);
  let bal = opening; const days: Forecast['days'] = []; let low = { date: c.today, balance: Infinity }; let firstShort: Forecast['firstShort'] = null;
  for (let d = c.today; d <= until; d = addDays(d, 1)) {
    const e = by.get(d) ?? []; bal += sum(e.map(x => x.amount)); days.push({ date: d, balance: bal, events: e });
    if (bal < low.balance) low = { date: d, balance: bal };
    if (bal < 0 && !firstShort) firstShort = { date: d, balance: bal, cause: e.filter(x => x.amount < 0).sort((a, b) => a.amount - b.amount) };
  }
  if (!days.length) low = { date: c.today, balance: opening };
  return { opening, from: c.today, days, low, firstShort, late, end: bal };
}

/* ───────────────────────── The five answers ───────────────────────── */

export interface Spendable { amount: Sen; until: Day | null; nextIncome: Task | null; lines: Line[]; perDay: Sen; days: number; limitedBy: 'cash' | 'budget'; free: Sen; confirmed: boolean }
export function nextIncome(c: Ctx): Task | null {
  const cur = monthOf(c.today);
  return [0, 1, 2].flatMap(n => tasksFor(c, addMonths(cur, n))).filter(t => t.kind === 'income' && !t.waived && t.remaining > 0 && t.date > c.today && ['salary', 'commission'].includes(doc(c.s, 'income', t.refId)?.data.kind ?? '')).sort((a, b) => (a.date < b.date ? -1 : 1))[0] ?? null;
}
export function spendable(c: Ctx): Spendable {
  const cs = cash(c); const next = nextIncome(c); const last = next ? addDays(next.date, -1) : dayIn(monthOf(c.today), -1);
  const { events: ev } = events(c, last); const st = settings(c.s);
  const bills = sum(ev.filter(e => e.kind === 'bill').map(e => e.amount)), cards = sum(ev.filter(e => e.kind === 'card').map(e => e.amount));
  const prot = sum(creditCards(c).map(k => k.protect));
  const free = cs.real - cs.reserved + bills + cards - prot - st.buffer;
  const house = -sum(ev.filter(e => e.kind === 'household').map(e => e.amount));
  const hasB = budgetView(c, monthOf(c.today)).hasBudget;
  const amount = Math.max(0, hasB ? Math.min(free, house) : free); const days = Math.max(1, dayDiff(c.today, last) + 1);
  const lines: Line[] = [{ label: 'Cash in accounts today', amount: cs.real }, { label: 'Money already set aside', amount: -cs.reserved }, { label: `Bills to pay by ${shortDay(last)}`, amount: bills },
    { label: 'Card minimums due by then', amount: cards }, { label: 'New card purchases to settle', amount: -prot }, { label: 'Safety cash kept untouched', amount: -st.buffer }];
  return { amount, until: next?.date ?? null, nextIncome: next, lines, perDay: Math.floor(amount / days), days, limitedBy: hasB && house < free ? 'budget' : 'cash', free, confirmed: cs.confirmed && !cs.stale };
}

export interface Gate { ok: boolean; label: string; fix: string; go?: string }
export interface SafeExtra { amount: Sen; ceilings: Line[]; gates: Gate[]; freeLines: Line[]; surplusLines: Line[]; target: { id: string; name: string; why: string } | null; targetBlocked: string | null }
export function safeExtra(c: Ctx): SafeExtra {
  const { s, today } = c; const m = monthOf(today); const nm = addMonths(m, 1); const st = settings(s); const cs = cash(c); const p = plan(c, m);
  const end = dayIn(m, -1); const ev = events(c, end).events; const remaining = -sum(ev.filter(e => e.amount < 0 && e.kind !== 'protected').map(e => e.amount));
  const prot = sum(creditCards(c).map(k => k.protect));
  // Next month's early needs, after the pay that is due on time. Future pay can cover them but never becomes surplus.
  const nextEv = events(c, dayIn(nm, 14)).events.filter(e => e.date > end && e.kind !== 'protected'); let run = 0, worst = 0;
  for (const d of [...new Set(nextEv.map(e => e.date))].sort()) { run += sum(nextEv.filter(e => e.date === d && !(e.kind === 'income' && doc(s, 'income', e.key?.split(':')[1])?.data.kind !== 'salary')).map(e => e.amount)); worst = Math.min(worst, run); }
  const freeLines: Line[] = [{ label: 'Cash in accounts today', amount: cs.real }, { label: 'Money already set aside', amount: -cs.reserved }, { label: `Everything still unpaid to ${shortDay(end)}`, amount: -remaining },
    { label: 'New card purchases to settle', amount: -prot }, { label: 'Safety cash', amount: -st.buffer }, { label: 'Savings to put back', amount: -st.savingsReplace }, { label: `Shortfall expected 1–14 ${fmtMonth(nm)}`, amount: worst }];
  const free = sum(freeLines.map(l => l.amount));
  const got = sum(incomeIn(c, m).filter(t => t.txs.length).map(t => t.paid)); const arr = sum(arrears(c, m).map(t => t.remaining));
  const extraPaid = sum(s.txs.filter(t => t.kind === 'card_payment' && monthOf(t.date) === m && !t.taskKey).map(t => t.amount))
    + sum(tasksFor(c, m).filter(t => t.kind === 'card').map(t => Math.max(0, t.paid - t.amount)));
  const mins = sum(tasksFor(c, m).filter(t => (t.kind === 'card' || t.kind === 'card_estimate') && t.status !== 'rolled').map(t => t.amount));
  const surplusLines: Line[] = [{ label: 'Income received this month', amount: got }, { label: 'All commitments and household limit', amount: -p.nonCard }, { label: 'All card minimums', amount: -mins }, { label: 'Overdue from earlier months', amount: -arr }, { label: 'Extra card payments already made', amount: -extraPaid }];
  const surplus = sum(surplusLines.map(l => l.amount));
  const mine = creditCards(c).filter(k => k.owner === st.extraMember); const payable = sum(mine.map(k => Math.max(0, k.current - k.pending)));
  const who = memberName(s, st.extraMember);

  const cardT = [...arrears(c, m).filter(t => t.kind === 'card'), ...tasksFor(c, m).filter(t => t.kind === 'card' || t.kind === 'card_estimate')].filter(t => t.status !== 'rolled');
  const unknown = cardT.filter(t => t.kind === 'card_estimate'); const unpaid = cardT.filter(t => t.kind === 'card' && !t.waived && t.credited < t.amount);
  const f = forecast(c, dayIn(nm, 14)); const b = budgetView(c, m);
  const gates: Gate[] = [
    { ok: cs.confirmed && !cs.stale, label: cs.confirmed ? (cs.stale ? `Balances were last confirmed ${cs.oldest ? fmtDay(cs.oldest) : 'never'}` : 'Balances are confirmed') : 'Some balances are not confirmed', fix: 'Confirm every account balance.', go: 'accounts' },
    { ok: unknown.length === 0, label: unknown.length ? `${unknown.length} card statement${unknown.length > 1 ? 's are' : ' is'} still an estimate` : 'All statements are in', fix: 'Enter the new statement when it arrives.', go: 'debt' },
    { ok: unpaid.length === 0, label: unpaid.length ? `${unpaid.length} card minimum${unpaid.length > 1 ? 's' : ''} not credited yet` : 'All minimums are credited', fix: 'Pay the minimum, then confirm the bank has credited it.', go: 'checklist' },
    { ok: b.hasBudget, label: b.hasBudget ? 'Household limit is set' : `No household limit for ${fmtMonth(m)}`, fix: 'Set a limit so everyday spending is protected.', go: 'budget' },
    { ok: !f.firstShort, label: f.firstShort ? `Cash is short from ${shortDay(f.firstShort.date)}` : 'No cash shortfall ahead', fix: 'Close the shortfall first.', go: 'simulate' },
    { ok: p.result >= 0 || !hasIncome(c, m), label: p.result < 0 && hasIncome(c, m) ? `${fmtMonth(m)} spends more than it earns` : `${fmtMonth(m)} covers itself`, fix: 'Reduce optional costs until the month balances.', go: 'simulate' },
    { ok: f.late.length === 0, label: f.late.length ? `${f.late[0].title} has not been confirmed` : 'Expected income is up to date', fix: 'Record what actually arrived.', go: 'checklist' },
  ];
  const ceiling = Math.max(0, Math.min(free, surplus, payable));
  const amount = gates.every(g => g.ok) ? ceiling : 0;
  let target: SafeExtra['target'] = null, targetBlocked: string | null = null;
  const live = mine.filter(k => k.current > 0); const urgent = live.find(k => k.overLimit || k.data.needsUrgent);
  if (!live.length) targetBlocked = `${who} has no card balance to reduce.`;
  else if (urgent) target = { id: urgent.id, name: urgent.name, why: urgent.overLimit ? 'It is over its limit.' : 'It is flagged as affected or in arrears.' };
  else if (live.some(k => k.data.limit == null)) targetBlocked = 'Add the credit limits first, to rule out a card that is over its limit.';
  else if (live.length > 1 && live.some(k => k.data.rateBp == null || !k.data.rateConfirmed)) targetBlocked = 'Confirm the interest rate of each card first.';
  else { const k = [...live].sort((a, z) => (z.data.rateBp ?? 0) - (a.data.rateBp ?? 0))[0]; target = { id: k.id, name: k.name, why: live.length === 1 ? 'It is the only card with a balance.' : 'It has the highest confirmed rate.' }; }
  return { amount, ceilings: [{ label: 'Cash that is truly free', amount: free }, { label: 'Received income left after everything', amount: surplus }, { label: `Payable balance on ${who}’s cards`, amount: payable }], gates, freeLines, surplusLines, target, targetBlocked };
}

/** Change in debt this calendar month, from recorded activity. */
export function debtChange(c: Ctx, m: Month) {
  const ids = new Set(docs(c.s, 'card').filter(k => k.data.kind === 'credit').map(k => k.id)); let purchases = 0, charges = 0, payments = 0, refunds = 0;
  for (const t of c.s.txs) {
    if (!t.cardId || !ids.has(t.cardId)) continue;
    if (t.kind === 'card_payment') { if (t.creditedOn && monthOf(t.creditedOn) === m) payments += t.amount; }
    else if (monthOf(t.date) !== m) continue;
    else if (t.kind === 'expense') purchases += t.amount; else if (t.kind === 'charge') charges += t.amount; else if (t.kind === 'refund') refunds += t.amount;
  }
  return { purchases, charges, payments, refunds, net: purchases + charges - payments - refunds };
}
export function reminders(c: Ctx): { task: Task; when: string }[] {
  const cur = monthOf(c.today); const all = [...arrears(c, cur), ...tasksFor(c, cur), ...tasksFor(c, addMonths(cur, 1))].filter(t => isPay(t) && t.remaining > 0);
  return all.flatMap(task => { const n = dayDiff(c.today, task.date); return n < 0 ? [{ task, when: 'Overdue' }] : n === 0 ? [{ task, when: 'Today' }] : n === 1 ? [{ task, when: 'Tomorrow' }] : n === 3 ? [{ task, when: 'In 3 days' }] : []; });
}
export { isoToDayKL };
