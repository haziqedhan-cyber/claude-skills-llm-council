import { addMonths, dayDiff, dayNum, monthOf, parseDay, parseMonthName, type Day, type Month } from './dates.ts';
import { docs, revAt } from './engine.ts';
import { parseSen, type Sen } from './money.ts';
import type { State } from './schema.ts';

export type Cell = string | number | boolean | Date | null; export interface Sheet { name: string; rows: Cell[][] }
export interface CheckLine { sheet: string; row: number; month: Month; task: string; day: number | null; amount: Sen | null; due: Day | null; actual: Sen | null; ticks: [boolean, boolean]; who: [boolean, boolean]; heads: [string, string]; remind: boolean; note: string }
export interface Ignored { sheet: string; row: number; text: string; why: string }
export interface TaskGroup { key: string; name: string; months: { month: Month; amount: Sen; day: number | null; due: Day | null; actual: Sen | null; ticks: [boolean, boolean] }[]; match: { id: string; name: string } | null; conflicts: { month: Month; file: Sen; app: Sen }[]; action: 'create' | 'update' | 'ignore'; why: string; owner?: string; sheet?: string }
export interface CardLine { sheet: string; row: number; owner: string; bank: string; balance: Sen | null; minimum: Sen; due: Day; cardId: string | null; conflict: string | null; action: 'add' | 'ignore'; asOf: Day }

const TOTAL = /^\s*(jumlah|total|subtotal|baki|lebihan|kurang(an)?|had|limit|bajet|budget)\b/i;
const INCOME = /^\s*(pendapatan|income|gaji|komisen|terimaan|salary)\b(?!.*(bibik|pembantu|helper|maid))/i;
const REMIND = /^\s*(peringatan|reminder|nota|note|semak|sahkan|pastikan|ingat|check|padankan|review|tip)\b/i;
const yes = (v: Cell) => v === true || (typeof v === 'string' && /^(true|x|✓|✔|☑|ya|yes|done)$/i.test(v.trim())) || v === 1;
const PLAN = /^\s*(bantu|setuju|asing(kan)?|tetapkan|sedia(kan)?|bahagi|ganti|rancang|rekod|tutup|hentikan|set aside|plan|agree|transfer to savings)\b/i;
const txt = (v: Cell) => (v == null ? '' : v instanceof Date ? '' : String(v).trim());
/** "Semak atau bayar bil air" -> "air", "Bayar SPayLater jika aktif" -> "SPayLater" */
const bare = (s: string) => s.replace(/^\s*((semak|sahkan|check)\s+(atau|dan|or|and)\s+(bayar|pay)|bayar(an)?|pay|semak|sahkan|check|audit|pindah|asingkan)\s+(?:(bayaran|debit|bil|caj|untuk|for)\s+)*/i, '').replace(/\s+(jika aktif|if active)\s*$/i, '').trim() || s.trim();
const title = (s: string) => { const b = bare(s); return (b === s.trim() ? b : b[0].toUpperCase() + b.slice(1)).slice(0, 80); };
/** The same bill is often Malay in the file and English in the app. */
const SAME: Record<string, string> = { air: 'water', elektrik: 'electricity', tnb: 'electricity', bibik: 'helper', pembantu: 'helper', maid: 'helper', telefon: 'phone', kereta: 'car', motor: 'motorcycle', sewa: 'rent', gaji: 'salary', caruman: 'contribution', sejuk: 'fridge', perubatan: 'medical', simpanan: 'savings', yuran: 'fees', sekolah: 'school' };
const words = (s: string) => new Set(s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').split(' ').filter(w => w.length > 1 && !/^(bayar|bayaran|bil|bill|ansuran|pay|untuk|the|and|dan|rm|\d+)$/.test(w)).map(w => SAME[w] ?? w));
export function similar(a: string, b: string): number { const x = words(a), y = words(b); if (!x.size || !y.size) return 0; let n = 0; for (const w of x) if (y.has(w)) n++; return n / Math.min(x.size, y.size) - Math.abs(x.size - y.size) * 0.05; }

/** Other tabs can also name a month, so a checklist must show a task heading or tick boxes. */
function isChecklist(sh: Sheet) { return sh.rows.some(r => typeof r[4] === 'string' && (/^\s*(tugas|task|perkara|tindakan)\s*$/i.test(r[4]) || ((typeof r[1] === 'boolean' || typeof r[2] === 'boolean') && !!r[4].trim()))); }

/** Checklist layout: B/C ticks, D action day, E task, F reference amount, G due date, H actual amount, I note. */
export function readChecklist(sheets: Sheet[]): { lines: CheckLine[]; ignored: Ignored[] } {
  const lines: CheckLine[] = [], ignored: Ignored[] = [];
  for (const sh of sheets) {
    let month = parseMonthName(sh.name); if (!month) for (const r of sh.rows.slice(0, 5)) for (const c of r) if (!month && typeof c === 'string') month = parseMonthName(c);
    if (!month || findCardHeader(sh) || !isChecklist(sh)) continue;
    const head = sh.rows.find(r => /^(tugas|task|perkara|tindakan)$/i.test(txt(r[4]))); const heads: [string, string] = [txt(head?.[1] ?? null), txt(head?.[2] ?? null)];
    sh.rows.forEach((r, i) => {
      const task = txt(r[4]); if (!/\p{L}/u.test(task)) return; const amount = r[5] == null || r[5] === '' ? null : parseSen(r[5] as string | number), actual = r[7] == null || r[7] === '' ? null : parseSen(r[7] as string | number);
      const add = (why: string) => ignored.push({ sheet: sh.name, row: i + 1, text: task.slice(0, 120), why });
      if (/^(tugas|task|perkara|tindakan)$/i.test(task) || r === head) return; if (TOTAL.test(task) || INCOME.test(bare(task))) return add('Total, limit or income line');
      const remind = REMIND.test(task) && !/^\s*\S+\s+(atau|dan|or|and)\s+(bayar|pay)\b/i.test(task); if (remind && amount === null) return add('Reminder, not a payment');
      if (amount === null && actual === null) return add('No amount'); if ((amount ?? 0) < 0) return add('Negative amount');
      const dRaw = r[3]; const day = typeof dRaw === 'number' && dRaw >= 1 && dRaw <= 31 ? Math.trunc(dRaw) : dRaw instanceof Date ? dayNum(parseDay(dRaw)!) : (() => { const m = /^\s*(\d{1,2})/.exec(txt(dRaw)); return m && +m[1] >= 1 && +m[1] <= 31 ? +m[1] : null; })();
      const g = r[6]; const due = typeof g === 'number' && g >= 1 && g <= 31 ? parseDay(`${g}/${month!.slice(5)}/${month!.slice(0, 4)}`) : parseDay(g, Number(month!.slice(0, 4)));
      lines.push({ sheet: sh.name, row: i + 1, month: month!, task: task.slice(0, 80), day, amount, due, actual, ticks: [yes(r[1]), yes(r[2])], who: [r[1] != null, r[2] != null], heads, remind, note: txt(r[8]).slice(0, 300) });
    });
  }
  return { lines, ignored };
}
/** Sorts checklist rows into bills, card minimums and rows that are not payments. Nothing already in the app is proposed again. */
export function groupChecklist(s: State, lines: CheckLine[]): { groups: TaskGroup[]; cards: CardLine[]; ignored: Ignored[] } {
  const g = new Map<string, TaskGroup & { remind: boolean; plan: boolean; rows: CheckLine[] }>(), cards: CardLine[] = [], ignored: Ignored[] = []; const all = docs(s, 'commitment'), credit = docs(s, 'card').filter(c => c.data.kind === 'credit');
  const drop = (l: CheckLine, why: string) => ignored.push({ sheet: l.sheet, row: l.row, text: l.task.slice(0, 120), why });
  const ownerOf = (l: CheckLine) => { if (l.who[0] === l.who[1]) return 'joint'; const i = l.who[0] ? 0 : 1; return (s.members.find(m => m.name.toLowerCase() === l.heads[i].toLowerCase()) ?? s.members.find(m => m.role === (i ? 'partner' : 'owner')))?.id ?? 'joint'; };
  for (const l of lines) {
    const owner = ownerOf(l), name = title(l.task), plan = PLAN.test(l.task); const w = words(l.task);
    if (!plan && !l.remind && /^\s*(bayar|pay)\b/i.test(l.task)) { const mine = credit.filter(c => [...words(c.data.bank ?? c.data.name)].some(x => !/^(kad|card|bank|kredit|credit)$/.test(x) && w.has(x)) && (owner === 'joint' || c.data.owner === owner)); const bill = all.some(c => similar(c.data.name, name) >= 0.6);
      if (mine.length && !bill) { if (!l.due || l.amount === null) { drop(l, 'Card payment without a minimum and due date'); continue; }
        const c = mine.length === 1 ? mine[0] : null; const same = c && docs(s, 'statement').find(x => x.data.cardId === c.id && monthOf(x.data.due) === monthOf(l.due!)); const paid = l.actual ? ' A paid amount is in the file. Record it in the app.' : '';
        cards.push({ sheet: l.sheet, row: l.row, owner: s.members.find(m => m.id === owner)?.name ?? '', bank: mine[0].data.bank ?? mine[0].data.name, balance: null, minimum: l.amount, due: l.due, cardId: c?.id ?? null, action: 'ignore', asOf: l.due, conflict: (!c ? 'More than one card fits. Add the statement in Debt.' : !same ? 'The checklist has no statement balance. Add this statement in Debt.' : same.data.minimum === l.amount && same.data.due === l.due ? 'Already in the app.' : 'The app has a different minimum or due date. Check it in Debt.') + paid }); continue; } }
    const key = `${owner}:${[...words(name)].sort().join(' ') || name.toLowerCase()}`; let t = g.get(key);
    if (!t) { t = { key, name, owner, sheet: l.sheet, months: [], match: null, conflicts: [], action: 'create', why: 'New commitment', remind: l.remind, plan, rows: [] }; g.set(key, t); }
    t.rows.push(l); const dup = t.months.find(m => m.month === l.month); const amt = l.amount ?? l.actual ?? 0;
    if (dup) { if (dup.amount !== amt) t.conflicts.push({ month: l.month, file: amt, app: dup.amount }); continue; }
    t.months.push({ month: l.month, amount: amt, day: l.day, due: l.due, actual: l.actual, ticks: l.ticks });
  }
  const list = [...g.values()], out: TaskGroup[] = []; const used = new Set<string>();
  const price = (c: (typeof all)[number], m: Month) => revAt(c.data.revisions, m < c.data.from ? c.data.from : m)?.amount ?? null; const fits = (t: TaskGroup, c: (typeof all)[number]) => t.owner === 'joint' || c.data.owner === t.owner;
  const take = (t: TaskGroup, c: (typeof all)[number]) => { used.add(c.id); t.match = { id: c.id, name: c.data.name }; t.conflicts = [...t.conflicts, ...t.months.flatMap(m => { const app = m.month < c.data.from ? null : price(c, m.month); return app !== null && app !== m.amount ? [{ month: m.month, file: m.amount, app }] : []; })]; t.action = 'ignore'; t.why = t.conflicts.length ? 'Different amount from the app. Choose which to keep' : 'Already in the app'; };
  for (const t of list) t.months.sort((a, b) => (a.month < b.month ? -1 : 1));
  const equal = (t: TaskGroup, c: (typeof all)[number]) => price(c, t.months[0].month) === t.months[0].amount;
  // Same name first, then several bills written as one row, then the same person and amount under another name.
  for (const t of list) { const best = all.filter(c => fits(t, c)).map(c => ({ c, n: similar(c.data.name, t.name) })).sort((a, b) => b.n - a.n)[0]; if (best && best.n >= 0.6 && ((!t.remind && !t.plan) || equal(t, best.c)) && !parts(t)) take(t, best.c); }
  function parts(t: (typeof list)[number]) {
    const m = t.months[0]; if (t.plan || t.owner === 'joint' || all.some(c => fits(t, c) && equal(t, c) && similar(c.data.name, t.name) >= 0.6)) return null;
    for (const cat of new Set(all.map(c => c.data.categoryId))) { if (!cat) continue; const l = all.filter(c => c.data.categoryId === cat && fits(t, c)); if (l.length < 2) continue; const v = l.map(c => price(c, m.month) ?? 0); if (v.reduce((a, b) => a + b, 0) === m.amount) return l; for (let i = 0; i < l.length; i++) for (let k = i + 1; k < l.length; k++) if (v[i] + v[k] === m.amount) return [l[i], l[k]]; }
    return null;
  }
  for (const t of list) { if (t.match) continue; const p = parts(t); if (p) { p.forEach(c => used.add(c.id)); t.action = 'ignore'; t.why = `Already in the app as ${p.length} bills: ${p.map(c => c.data.name).join(', ')}`; } }
  for (const t of list) { if (t.match || t.action === 'ignore' || t.plan) continue; const c = all.find(x => !used.has(x.id) && x.data.owner === t.owner && equal(t, x)); if (c) take(t, c); }
  for (const { remind, plan, rows, ...t } of list) {
    if (!t.match && t.action === 'create' && (remind || plan)) { rows.forEach(l => drop(l, plan ? 'Set-aside or planning step, not a payment' : 'Reminder, not a payment')); continue; }
    if (!t.match && t.action === 'create' && (/minimum|kad kredit|credit card/i.test(t.name) || credit.some(c => similar(c.data.name, t.name) >= 0.95 && /kad|card|min/i.test(t.name)))) { t.action = 'ignore'; t.why = 'Card payments come from statements, so this is not added twice'; }
    // With a plan already in the app, an unknown row may be an old bill under a new name, so adding it is a choice.
    if (t.action === 'create' && all.length) { t.action = 'ignore'; t.why = 'Not found in the app. Add it only if it is missing'; }
    out.push(t);
  }
  return { groups: out, cards, ignored };
}
/** Budget tab: item, payer and the amount paid now. A proposed target is not used, because it is not agreed yet. */
export function readBudget(s: State, sheets: Sheet[], today: Day): TaskGroup[] {
  const month = addMonths(monthOf(today), 1), out: TaskGroup[] = []; const all = docs(s, 'commitment'); const used = new Set<string>();
  for (const sh of sheets) {
    let h: { item: number; payer: number; amount: number } | null = null;
    for (const r of sh.rows) {
      const t = r.map(txt); const payer = t.findIndex(c => /^(pembayar|payer|paid by)$/i.test(c));
      if (payer >= 0) { const item = t.findIndex(c => /^(perkara|item|bil|bill)$/i.test(c)), amount = t.findIndex(c => /^(rujukan|semasa|amaun|amount|current)$/i.test(c)); h = item >= 0 && amount >= 0 ? { item, payer, amount } : null; continue; }
      if (!h) continue; const name = t[h.item], who = t[h.payer]; const amount = r[h.amount] == null || r[h.amount] === '' ? null : parseSen(r[h.amount] as string | number);
      if (!name || !who || !amount || amount < 0 || TOTAL.test(name)) continue;
      const m = s.members.find(x => x.name.toLowerCase() === who.toLowerCase()); const owner = m?.id ?? 'joint';
      out.push({ key: `b:${sh.name}:${out.length}`, sheet: sh.name, name: name.slice(0, 80), owner, months: [{ month, amount, day: null, due: null, actual: null, ticks: [false, false] }], match: null, conflicts: [], action: all.length ? 'ignore' : 'create', why: all.length ? 'Not found in the app. Add it only if it is missing' : 'New commitment' });
    }
  }
  // Names often differ between the file and the app, so the same payer and amount also counts as a match.
  const price = (c: (typeof all)[number]) => revAt(c.data.revisions, month < c.data.from ? c.data.from : month)?.amount ?? null;
  const pair = (test: (g: TaskGroup, c: (typeof all)[number]) => boolean) => { for (const g of out) { if (g.match) continue; const c = all.find(x => !used.has(x.id) && x.data.owner === g.owner && test(g, x)); if (!c) continue; used.add(c.id); g.match = { id: c.id, name: c.data.name }; const app = price(c), file = g.months[0].amount; g.action = 'ignore'; if (app !== null && app !== file) g.conflicts = [{ month, file, app }]; g.why = g.conflicts.length ? 'Different amount from the app. Choose which to keep' : 'Already in the app'; } };
  const same = (g: TaskGroup, c: (typeof all)[number]) => price(c) === g.months[0].amount;
  pair((g, c) => same(g, c) && similar(c.data.name, g.name) >= 0.6); pair(same); pair((g, c) => similar(c.data.name, g.name) >= 0.6);
  return out;
}
const H = { owner: /pemilik|owner/i, bank: /bank|kad|card/i, bal: /baki|balance|penyata/i, min: /minimum|min\b/i, due: /akhir|due/i };
function findCardHeader(sh: Sheet) {
  for (let i = 0; i < Math.min(40, sh.rows.length); i++) { const r = sh.rows[i].map(txt); const at = (re: RegExp, skip: number[] = []) => r.findIndex((c, k) => re.test(c) && !skip.includes(k));
    const min = at(H.min), due = at(H.due, [min]), bank = at(H.bank, [min, due]), bal0 = at(/baki|balance/i, [min, due, bank]), bal = bal0 >= 0 ? bal0 : at(H.bal, [min, due, bank]); if (min >= 0 && due >= 0 && bank >= 0 && bal >= 0) return { row: i, min, due, bank, bal, owner: at(H.owner) }; }
  return null;
}
export function readCards(s: State, sheets: Sheet[], today: Day): CardLine[] {
  const out: CardLine[] = [];
  for (const sh of sheets) { const h = findCardHeader(sh); if (!h) continue; let seen = false;
    for (let i = h.row + 1; i < sh.rows.length; i++) { const r = sh.rows[i]; if (seen && r.every(c => c == null || c === '')) break; const bank = txt(r[h.bank]); if (!bank || TOTAL.test(bank) || TOTAL.test(txt(r[h.owner]))) continue;
      const balance = parseSen(r[h.bal] as string), minimum = parseSen(r[h.min] as string), due = parseDay(r[h.due], +today.slice(0, 4)); if (balance === null || minimum === null || !due || balance < 0 || minimum < 0) continue; seen = true;
      const owner = h.owner >= 0 ? txt(r[h.owner]) : ''; const label = `${bank} ${owner}`; const c = docs(s, 'card').filter(k => k.data.kind === 'credit').map(k => ({ k, n: similar(`${k.data.name}`, label) })).sort((a, b) => b.n - a.n)[0]; const card = c && c.n >= 0.9 ? c.k : null;
      const sts = card ? docs(s, 'statement').filter(x => x.data.cardId === card.id) : []; const same = sts.find(x => monthOf(x.data.due) === monthOf(due));
      const equal = same && same.data.balance === balance && same.data.minimum === minimum && same.data.due === due;
      out.push({ sheet: sh.name, row: i + 1, owner, bank, balance, minimum, due, cardId: card?.id ?? null, conflict: !card ? 'No matching card. Add the card first.' : equal ? 'Already in the app' : same ? `The app has a different statement due ${same.data.due.split('-').reverse().join('/')}` : null, action: card && !same ? 'add' : 'ignore', asOf: dayDiff(due, today) >= 0 ? due : today }); }
  }
  return out;
}
