import { dayDiff, dayNum, monthOf, parseDay, parseMonthName, type Day, type Month } from './dates.ts';
import { docs, revAt } from './engine.ts';
import { parseSen, type Sen } from './money.ts';
import type { State } from './schema.ts';

export type Cell = string | number | boolean | Date | null; export interface Sheet { name: string; rows: Cell[][] }
export interface CheckLine { sheet: string; row: number; month: Month; task: string; day: number | null; amount: Sen | null; due: Day | null; actual: Sen | null; ticks: [boolean, boolean]; note: string }
export interface Ignored { sheet: string; row: number; text: string; why: string }
export interface TaskGroup { key: string; name: string; months: { month: Month; amount: Sen; day: number | null; due: Day | null; actual: Sen | null; ticks: [boolean, boolean] }[]; match: { id: string; name: string } | null; conflicts: { month: Month; file: Sen; app: Sen }[]; action: 'create' | 'update' | 'ignore'; why: string }
export interface CardLine { sheet: string; row: number; owner: string; bank: string; balance: Sen; minimum: Sen; due: Day; cardId: string | null; conflict: string | null; action: 'add' | 'ignore'; asOf: Day }

const TOTAL = /^\s*(jumlah|total|subtotal|baki|lebihan|kurang(an)?|had|limit|bajet|budget)\b/i;
const INCOME = /^\s*(pendapatan|income|gaji|komisen|salary)\b(?!.*(bibik|pembantu|helper|maid))/i;
const REMIND = /^\s*(peringatan|reminder|nota|note|semak|sahkan|pastikan|ingat|check|padankan|review|tip)\b/i;
const yes = (v: Cell) => v === true || (typeof v === 'string' && /^(true|x|✓|✔|☑|ya|yes|done)$/i.test(v.trim())) || v === 1;
const txt = (v: Cell) => (v == null ? '' : v instanceof Date ? '' : String(v).trim());
const words = (s: string) => new Set(s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').split(' ').filter(w => w.length > 1 && !/^(bayar|bayaran|bil|bill|ansuran|pay|untuk|the|and|dan|rm|\d+)$/.test(w)));
export function similar(a: string, b: string): number { const x = words(a), y = words(b); if (!x.size || !y.size) return 0; let n = 0; for (const w of x) if (y.has(w)) n++; return n / Math.min(x.size, y.size) - Math.abs(x.size - y.size) * 0.05; }

/** Checklist layout: B/C ticks, D action day, E task, F reference amount, G due date, H actual amount, I note. */
export function readChecklist(sheets: Sheet[]): { lines: CheckLine[]; ignored: Ignored[] } {
  const lines: CheckLine[] = [], ignored: Ignored[] = [];
  for (const sh of sheets) {
    let month = parseMonthName(sh.name); if (!month) for (const r of sh.rows.slice(0, 5)) for (const c of r) if (!month && typeof c === 'string') month = parseMonthName(c);
    if (!month || findCardHeader(sh)) continue;
    sh.rows.forEach((r, i) => {
      const task = txt(r[4]); if (!task) return; const amount = r[5] == null || r[5] === '' ? null : parseSen(r[5] as string | number), actual = r[7] == null || r[7] === '' ? null : parseSen(r[7] as string | number);
      const add = (why: string) => ignored.push({ sheet: sh.name, row: i + 1, text: task.slice(0, 120), why });
      if (/^(tugas|task|perkara)$/i.test(task)) return; if (TOTAL.test(task) || INCOME.test(task)) return add('Total, limit or income line'); if (REMIND.test(task)) return add('Reminder, not a payment');
      if (amount === null && actual === null) return add('No amount'); if ((amount ?? 0) < 0) return add('Negative amount');
      const dRaw = r[3]; const day = typeof dRaw === 'number' && dRaw >= 1 && dRaw <= 31 ? Math.trunc(dRaw) : dRaw instanceof Date ? dayNum(parseDay(dRaw)!) : (() => { const m = /^\s*(\d{1,2})/.exec(txt(dRaw)); return m && +m[1] >= 1 && +m[1] <= 31 ? +m[1] : null; })();
      const g = r[6]; const due = typeof g === 'number' && g >= 1 && g <= 31 ? parseDay(`${g}/${month!.slice(5)}/${month!.slice(0, 4)}`) : parseDay(g, Number(month!.slice(0, 4)));
      lines.push({ sheet: sh.name, row: i + 1, month: month!, task: task.slice(0, 80), day, amount, due, actual, ticks: [yes(r[1]), yes(r[2])], note: txt(r[8]).slice(0, 300) });
    });
  }
  return { lines, ignored };
}
export function groupChecklist(s: State, lines: CheckLine[]): TaskGroup[] {
  const g = new Map<string, TaskGroup>(); const cards = docs(s, 'card'); const coms = docs(s, 'commitment');
  for (const l of lines) {
    const key = [...words(l.task)].sort().join(' ') || l.task.toLowerCase(); let t = g.get(key);
    if (!t) { t = { key, name: l.task, months: [], match: null, conflicts: [], action: 'create', why: 'New commitment' }; g.set(key, t); }
    const dup = t.months.find(m => m.month === l.month); const amt = l.amount ?? l.actual ?? 0;
    if (dup) { if (dup.amount !== amt) t.conflicts.push({ month: l.month, file: amt, app: dup.amount }); continue; }
    t.months.push({ month: l.month, amount: amt, day: l.day, due: l.due, actual: l.actual, ticks: l.ticks });
  }
  for (const t of g.values()) {
    t.months.sort((a, b) => (a.month < b.month ? -1 : 1));
    if (/minimum|kad kredit|credit card/i.test(t.name) || cards.some(c => c.data.kind === 'credit' && similar(c.data.name, t.name) >= 0.95 && /kad|card|min/i.test(t.name))) { t.action = 'ignore'; t.why = 'Card payments come from statements, so this is not added twice'; continue; }
    const best = coms.map(c => ({ c, n: similar(c.data.name, t.name) })).sort((a, b) => b.n - a.n)[0];
    if (best && best.n >= 0.6) { t.match = { id: best.c.id, name: best.c.data.name }; t.conflicts = [...t.conflicts, ...t.months.flatMap(m => { const app = m.month < best.c.data.from ? null : revAt(best.c.data.revisions, m.month)?.amount ?? null; return app !== null && app !== m.amount ? [{ month: m.month, file: m.amount, app }] : []; })];
      t.action = 'ignore'; t.why = t.conflicts.length ? 'Different amount from the app. Choose which to keep' : 'Already in the app'; }
  }
  return [...g.values()];
}
const H = { owner: /pemilik|owner/i, bank: /bank|kad|card/i, bal: /baki|balance|penyata/i, min: /minimum|min\b/i, due: /akhir|due/i };
function findCardHeader(sh: Sheet) {
  for (let i = 0; i < Math.min(40, sh.rows.length); i++) { const r = sh.rows[i].map(txt); const at = (re: RegExp, skip: number[] = []) => r.findIndex((c, k) => re.test(c) && !skip.includes(k));
    const min = at(H.min), due = at(H.due, [min]), bank = at(H.bank, [min, due]), bal = at(H.bal, [min, due, bank]); if (min >= 0 && due >= 0 && bank >= 0 && bal >= 0) return { row: i, min, due, bank, bal, owner: at(H.owner) }; }
  return null;
}
export function readCards(s: State, sheets: Sheet[], today: Day): CardLine[] {
  const out: CardLine[] = [];
  for (const sh of sheets) { const h = findCardHeader(sh); if (!h) continue;
    for (let i = h.row + 1; i < sh.rows.length; i++) { const r = sh.rows[i]; const bank = txt(r[h.bank]); if (!bank || TOTAL.test(bank) || TOTAL.test(txt(r[h.owner]))) continue;
      const balance = parseSen(r[h.bal] as string), minimum = parseSen(r[h.min] as string), due = parseDay(r[h.due], +today.slice(0, 4)); if (balance === null || minimum === null || !due || balance < 0 || minimum < 0) continue;
      const owner = h.owner >= 0 ? txt(r[h.owner]) : ''; const label = `${bank} ${owner}`; const c = docs(s, 'card').filter(k => k.data.kind === 'credit').map(k => ({ k, n: similar(`${k.data.name}`, label) })).sort((a, b) => b.n - a.n)[0]; const card = c && c.n >= 0.9 ? c.k : null;
      const sts = card ? docs(s, 'statement').filter(x => x.data.cardId === card.id) : []; const same = sts.find(x => monthOf(x.data.due) === monthOf(due));
      const equal = same && same.data.balance === balance && same.data.minimum === minimum && same.data.due === due;
      out.push({ sheet: sh.name, row: i + 1, owner, bank, balance, minimum, due, cardId: card?.id ?? null, conflict: !card ? 'No matching card. Add the card first.' : equal ? 'Already in the app' : same ? `The app has a different statement due ${same.data.due.split('-').reverse().join('/')}` : null, action: card && !same ? 'add' : 'ignore', asOf: dayDiff(due, today) >= 0 ? due : today }); }
  }
  return out;
}
