import { dayDiff, daysIn, dayNum, fmtMonth, monthOf, parseDay, type Day } from './dates.ts';
import { similar } from './checklist.ts';
import { arrears, ctx, doc, docs, tasksFor, type Task } from './engine.ts';
import { fmt, parseSen, type Sen } from './money.ts';
import { emptyTx, type State, type Tx, type TxInput } from './schema.ts';

export function parseCsv(text: string): string[][] {
  const t = text.replace(/^\uFEFF/, ''); const first = t.slice(0, 4000); const count = (c: string) => first.split(c).length;
  const sep = [',', ';', '\t', '|'].sort((a, b) => count(b) - count(a))[0];
  const rows: string[][] = []; let row: string[] = [], cell = '', q = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) { if (ch === '"') { if (t[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
    else if (ch === '"' && cell.trim() === '') { q = true; cell = ''; } else if (ch === sep) { row.push(cell.trim()); cell = ''; }
    else if (ch === '\n') { row.push(cell.trim()); rows.push(row); row = []; cell = ''; } else if (ch !== '\r') cell += ch;
  }
  if (cell || row.length) { row.push(cell.trim()); rows.push(row); }
  return rows.filter(r => r.some(c => c !== ''));
}
export interface Mapping { header: number; date: number; desc: number[]; amount: number | null; debit: number | null; credit: number | null; balance: number | null; type: number | null }
export function guessMapping(rows: string[][]): Mapping | null {
  for (let h = 0; h < Math.min(rows.length, 30); h++) {
    const c = rows[h].map(x => x.toLowerCase()); const find = (re: RegExp, not?: RegExp) => { const i = c.findIndex(x => re.test(x) && !(not && not.test(x))); return i < 0 ? null : i; };
    const date = find(/date|tarikh/); if (date === null) continue;
    const debit = find(/debit|withdraw|money out|keluar|paid out/), credit = find(/^(?!.*card).*credit|deposit|money in|masuk|paid in/), amount = find(/amount|amaun|jumlah/, /balance|baki/), balance = find(/balance|baki/);
    if (amount === null && debit === null && credit === null) continue;
    const desc = c.map((x, i) => (/desc|detail|keterangan|butiran|merchant|particular|reference|remark|nota/.test(x) ? i : -1)).filter(i => i >= 0);
    return { header: h, date, desc: desc.length ? desc : [c.findIndex((_, i) => ![date, debit, credit, amount, balance].includes(i))].filter(i => i >= 0), amount: debit !== null || credit !== null ? null : amount, debit, credit, balance, type: find(/type|jenis|status/) };
  }
  return null;
}
export interface BankLine { line: number; date: Day; desc: string; amount: Sen; balance: Sen | null; hash: string }
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
/** Positive = money in, negative = money out, as the account holder sees it. */
export function readLines(rows: string[][], m: Mapping, targetId: string, isCard: boolean): { lines: BankLine[]; bad: { line: number; why: string }[] } {
  const lines: BankLine[] = [], bad: { line: number; why: string }[] = []; const seen = new Map<string, number>();
  for (let i = m.header + 1; i < rows.length; i++) {
    const r = rows[i]; const desc = m.desc.map(k => r[k]).filter(Boolean).join(' · ').slice(0, 280); const date = parseDay(r[m.date]);
    if (!date) { if (r.some(x => parseSen(x) !== null) && !/total|jumlah|balance|baki/i.test(r.join(' '))) bad.push({ line: i + 1, why: 'Date not understood' }); continue; }
    if (/opening balance|closing balance|baki awal|baki akhir|brought forward/i.test(desc)) continue;
    let amount: Sen | null = null;
    if (m.amount !== null) {
      amount = parseSen(r[m.amount]); const type = m.type !== null ? r[m.type] ?? '' : '';
      if (amount !== null && amount > 0 && !/^\s*\+/.test(r[m.amount])) {
        const inn = /credit|reload|receive|refund|deposit|masuk|cr\b/i.test(type) || (isCard && /payment|refund|bayaran/i.test(desc)); const out = /debit|payment|purchase|keluar|dr\b|spend/i.test(type);
        if (out || (isCard && !inn)) amount = -amount; else if (/CR$/i.test(r[m.amount])) amount = Math.abs(amount);
      }
    } else {
      const d = m.debit !== null ? parseSen(r[m.debit] || '0') : 0, c = m.credit !== null ? parseSen(r[m.credit] || '0') : 0;
      if (d !== null && c !== null) amount = Math.abs(c) - Math.abs(d);
    }
    if (amount === null) { bad.push({ line: i + 1, why: 'Amount not understood' }); continue; } if (amount === 0) continue;
    const base = [targetId, date, amount, norm(desc)].join('|'); const n = (seen.get(base) ?? 0) + 1; seen.set(base, n);
    lines.push({ line: i + 1, date, desc, amount, balance: m.balance !== null ? parseSen(r[m.balance]) : null, hash: `${base}|${n}` });
  }
  return { lines, bad };
}
export function statementWarnings(lines: BankLine[], accountName: string): string[] {
  const out: string[] = []; if (!lines.length) return ['No transactions were found in this file.'];
  const ds = lines.map(l => l.date).sort(); const a = ds[0], z = ds[ds.length - 1];
  if (dayNum(a) > 3 || dayNum(z) < daysIn(monthOf(z)) - 3) out.push(`This file covers ${a.split('-').reverse().join('/')} to ${z.split('-').reverse().join('/')}, not full months. Totals for ${fmtMonth(monthOf(z))} may be incomplete for ${accountName}.`);
  for (let i = 1; i < ds.length; i++) if (dayDiff(ds[i - 1], ds[i]) > 14) { out.push(`There is a gap of ${dayDiff(ds[i - 1], ds[i])} days without transactions. A page may be missing.`); break; }
  const b = lines.filter(l => l.balance !== null);
  if (b.length === lines.length && b.length > 1) { const ok = (xs: BankLine[]) => xs.slice(1).filter((l, i) => xs[i].balance! + l.amount !== l.balance!).length; const breaks = Math.min(ok(b), ok([...b].reverse())); if (breaks) out.push(`The running balance does not add up in ${breaks} place${breaks > 1 ? 's' : ''}. Some lines may be missing.`); }
  return out;
}

export interface Match { txId: string; label: string; reason: string }
export interface ImportRow { line: BankLine; tx: TxInput; action: 'add' | 'link' | 'skip'; match: Match | null; why: string }
const RULES: [RegExp, string][] = [
  [/grab ?food|food ?panda|shopee ?food|delivery/i, 'delivery'], [/petron|petronas|shell|caltex|bhp|setel|toll|tol\b|plus|parking|parkir|charge ?ev|gentari|jomcharge|rfid/i, 'transport'],
  [/restoran|restaurant|cafe|kopi|mcd|kfc|zus|starbucks|makan|nasi|bakery|tealive/i, 'makan'], [/lotus|aeon|mydin|jaya grocer|econsave|99 ?speed|mart|grocer|pasar|watson|guardian|baby|farmasi/i, 'dapur'],
];
function guessCategory(s: State, desc: string): string | null {
  // Learn from this household's own history first.
  const words = norm(desc).split(' ').filter(w => w.length > 3); const past = [...s.txs].reverse().find(t => t.categoryId && t.note && words.length && norm(t.note).startsWith(words.slice(0, 2).join(' ')));
  if (past?.categoryId) return past.categoryId; const hit = RULES.find(([re]) => re.test(desc))?.[1];
  return hit && doc(s, 'category', hit) ? hit : null;
}
const near = (a: Day, b: Day, n = 3) => Math.abs(dayDiff(a, b)) <= n;

/** Suggest one action per bank line so that every purchase, top-up and card payment is counted once. */
export function proposeRows(s: State, lines: BankLine[], target: { accountId: string | null; cardId: string | null }, known: Map<string, string>, newId: () => string): ImportRow[] {
  const used = new Set<string>(); const member = target.accountId ? doc(s, 'account', target.accountId)?.data.owner : doc(s, 'card', target.cardId!)?.data.owner; const memberId = member === 'joint' ? null : member ?? null;
  const label = (t: Tx) => `${t.note || t.kind.replace('_', ' ')}, ${fmt(t.amount)}, ${t.date.split('-').reverse().join('/')}`;
  const others = docs(s, 'account').filter(a => a.id !== target.accountId && a.data.kind !== 'third_party');
  const c = ctx(s, lines.map(l => l.date).sort().at(-1) ?? '2000-01-01'); const taken = new Set<string>();
  const openTask = (l: BankLine, kind: 'bill' | 'income'): Task | undefined => [...tasksFor(c, monthOf(l.date)), ...(kind === 'bill' ? arrears(c, monthOf(l.date)) : [])]
    .find(t => t.kind === kind && !taken.has(t.key) && t.remaining === Math.abs(l.amount) && (kind === 'income' ? t.owner === member && Math.abs(dayDiff(t.date, l.date)) <= 7 : similar(t.title, l.desc) >= 0.5));
  return lines.map(line => {
    const abs = Math.abs(line.amount), inn = line.amount > 0; const base = emptyTx({ id: newId(), date: line.date, kind: 'expense', amount: abs, memberId, note: line.desc.slice(0, 300) });
    if (target.accountId) base.accountId = target.accountId; else base.cardId = target.cardId;
    const d = line.desc; const isCardPay = /card (payment|pymt)|credit ?card|kad kredit|cc payment|bayaran kad/i.test(d); const isTopup = /reload|top ?up|tng|touch.?n.?go|setel|boost|shopeepay|grabpay|duitnow.*(own|sendiri)|tambah nilai/i.test(d);
    if (target.cardId) {
      if (inn) base.kind = /payment|bayaran|thank/i.test(d) ? 'card_payment' : 'refund'; else if (/interest|finance charge|late (charge|fee|payment)|caj|annual fee|service tax/i.test(d)) base.kind = 'charge';
    } else if (inn) { base.kind = /refund|reversal|bayaran balik|cashback/i.test(d) ? 'refund' : 'income'; } else if (isCardPay) base.kind = 'card_payment';
    let categoryId = base.kind === 'charge' ? (doc(s, 'category', 'fees') ? 'fees' : null) : ['expense', 'refund'].includes(base.kind) ? guessCategory(s, d) : null; base.categoryId = categoryId;
    const row = (action: ImportRow['action'], why: string, m: Tx | null, reason = ''): ImportRow => { if (m) used.add(m.id); return { line, tx: base, action, why, match: m ? { txId: m.id, label: label(m), reason } : null }; };

    const prior = known.get(line.hash); if (prior) return { line, tx: base, action: 'skip', why: 'Already imported', match: null };
    const free = (t: Tx) => !used.has(t.id) && t.amount === abs;
    const sameSide = s.txs.find(t => free(t) && near(t.date, line.date) && (target.accountId ? (inn ? (t.accountId === target.accountId && ['income', 'refund'].includes(t.kind)) || t.toAccountId === target.accountId : t.accountId === target.accountId && ['expense', 'card_payment', 'transfer'].includes(t.kind))
      : t.cardId === target.cardId && (inn ? ['card_payment', 'refund'].includes(t.kind) : ['expense', 'charge'].includes(t.kind))));
    if (sameSide) return row('link', sameSide.kind === 'card_payment' && target.cardId && !sameSide.creditedOn ? 'The bank has credited your recorded payment' : 'Matches a record you already have', sameSide, 'same');
    if (base.kind === 'expense') {
      const twin = s.txs.find(t => free(t) && t.kind === 'expense' && near(t.date, line.date) && t.accountId !== target.accountId && (t.cardId !== target.cardId || !target.cardId) && isWalletSide(s, t, target) );
      if (twin) return row('skip', 'Looks like the same purchase, already recorded from the app or card', twin, 'purchase');
      if (target.accountId && isTopup) { const w = others.find(a => a.data.kind === 'ewallet' && norm(d).includes(norm(a.data.name).split(' ')[0])) ?? others.find(a => a.data.kind === 'ewallet' && a.data.owner === member); if (w) { base.kind = 'transfer'; base.toAccountId = w.id; base.categoryId = null; return row('add', 'E-wallet top-up. It moves money and is not spending', null); } }
    }
    if (target.accountId && base.kind === 'income') { const from = s.txs.find(t => free(t) && t.kind === 'transfer' && near(t.date, line.date) && t.toAccountId === target.accountId); if (from) return row('link', 'The other side of a transfer', from, 'transfer'); if (/transfer|duitnow|ibg/i.test(d)) return row('skip', 'Money in by transfer. Choose what it is before adding', null); }
    if (base.kind === 'card_payment') {
      if (target.cardId) { const p = s.txs.find(t => free(t) && t.kind === 'card_payment' && t.cardId === target.cardId && near(t.date, line.date, 5)); if (p) return row('link', 'The bank has credited your recorded payment', p, 'credit'); return row('skip', 'Card payment with no matching bank record. Import the paying account, or record the payment first', null); }
      return row('skip', 'Card payment. Choose the card before adding', null);
    }
    if (target.accountId && (base.kind === 'expense' || base.kind === 'income')) {
      const t = openTask(line, base.kind === 'income' ? 'income' : 'bill');
      if (t) { taken.add(t.key); base.taskKey = t.key; if (t.kind === 'income') base.incomeId = t.refId; else base.categoryId = doc(s, 'commitment', t.refId)?.data.categoryId ?? null; return row('add', `Pays “${t.title}”`.replace('Pays', t.kind === 'income' ? 'Received' : 'Pays'), null); }
    }
    return row('add', base.categoryId ? 'New' : ['expense', 'refund'].includes(base.kind) ? 'New, choose a category' : 'New', null);
  });
}
/** A Setel or e-wallet purchase and the card or bank charge behind it are one purchase. */
function isWalletSide(s: State, t: Tx, target: { accountId: string | null; cardId: string | null }) {
  const kind = (id: string | null) => doc(s, 'account', id)?.data.kind; const tw = kind(t.accountId) === 'ewallet', me = kind(target.accountId) === 'ewallet';
  return tw !== me && (tw || me || !!t.cardId || !!target.cardId);
}
export const csvCell = (v: unknown) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`; return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export function exportCsv(s: State): string {
  const n = (t: 'account' | 'card' | 'category' | 'income', id: string | null) => (doc(s, t, id)?.data as { name?: string } | undefined)?.name ?? '';
  const head = ['Date', 'Type', 'Amount (RM)', 'From account', 'To account', 'Card', 'Category', 'Person', 'Credited on', 'For someone else', 'Bill', 'Note', 'Source'];
  return '\uFEFF' + [head, ...s.txs.map(t => [t.date.split('-').reverse().join('/'), t.kind, (t.amount / 100).toFixed(2), n('account', t.accountId), n('account', t.toAccountId), n('card', t.cardId), n('category', t.categoryId), s.members.find(m => m.id === t.memberId)?.name ?? '', t.creditedOn?.split('-').reverse().join('/') ?? '', t.onBehalf ? 'yes' : '', t.taskKey ?? '', t.note, t.source])].map(r => r.map(csvCell).join(',')).join('\r\n');
}
