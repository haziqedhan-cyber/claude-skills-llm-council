import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addMonths, dayIn, parseDay, todayKL } from '../shared/dates.ts';
import { loan, payoff } from '../shared/debt.ts';
import { arrears, accountBalance, budgetView, cardView, cash, ctx, debtChange, doc, findTask, forecast, plan, reminders, safeExtra, spendable, tasksFor } from '../shared/engine.ts';
import { recommend } from '../shared/advice.ts';
import { fmt, parseSen, spread, sum } from '../shared/money.ts';
import { emptyTx, txInput, type State, type Tx, type TxInput } from '../shared/schema.ts';
import { DEMO_CATEGORIES, demoSetup } from '../shared/demo.ts';
import { setupState } from '../shared/setup.ts';
import { applyChanges, compare } from '../shared/simulate.ts';

const T = '2030-03-01', M = '2030-03'; let n = 0;
const base = (today = T): State => { const f = demoSetup(today); f.docs.unshift(...DEMO_CATEGORIES); return setupState(f); };
const tx = (p: Partial<TxInput> & Pick<TxInput, 'date' | 'kind' | 'amount'>): Tx => ({ ...txInput.parse(emptyTx({ id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, ...p })), version: 1, createdAt: `${p.date}T05:00:00.${String(n % 1000).padStart(3, '0')}Z`, createdBy: null, importId: null, source: 'manual' });
const withTx = (s: State, ...t: Tx[]): State => ({ ...s, txs: [...s.txs, ...t] });
const setBal = (s: State, id: string, balance: number) => { doc(s, 'account', id)!.data.balance = balance; return s; };

test('money parses and formats without rounding drift', () => {
  assert.equal(parseSen('RM 1,234.50'), 123450); assert.equal(parseSen('(12.3)'), -1230); assert.equal(parseSen('0.29'), 29); assert.equal(parseSen(1.005 * 100), 10050); assert.equal(parseSen(''), null); assert.equal(parseSen('1.234'), null); assert.equal(parseSen('abc'), null); assert.equal(parseSen('0'), 0);
  assert.equal(fmt(-108291), '−RM 1,082.91'); assert.equal(fmt(5, { hide: true }), 'RM ••••'); assert.equal(sum(spread(100001, 14)), 100001);
});
test('short months, leap years, time zone and Malaysian dates', () => {
  assert.equal(dayIn('2031-02', 31), '2031-02-28'); assert.equal(dayIn('2032-02', 30), '2032-02-29'); assert.equal(dayIn('2031-04', -1), '2031-04-30'); assert.equal(addMonths('2030-12', 1), '2031-01');
  assert.equal(todayKL(new Date('2030-12-31T16:30:00Z')), '2031-01-01'); assert.equal(parseDay('03/01/2031'), '2031-01-03'); assert.equal(parseDay('31/02/2031'), null); assert.equal(parseDay('5 Dis 2030'), '2030-12-05');
});
test('month plan separates income, one-off money, commitments and cards', () => {
  const p = plan(ctx(base(), T), M);
  assert.equal(p.incomeTotal, 1_000_000); assert.equal(p.oneOffTotal, 50_000); assert.equal(p.nonCard, 823_700); assert.equal(p.capacity, 176_300); assert.equal(p.cardTotal, 179_500); assert.equal(p.without, -3_200); assert.equal(p.result, 46_800);
  assert.equal(p.early.income, 750_000); assert.equal(p.early.bills, 578_800 + 90_000); assert.equal(p.early.cards, 104_500); assert.equal(p.early.result, 750_000 - 773_300);
});
test('moving a bill after the 15th changes the early gap and not the month', () => {
  const s = base(); const r = compare(s, T, [{ type: 'moveBill', id: 'd-elec', from: M, dueDay: 20 }]);
  assert.equal(r.after.plan.early.result - r.before.plan.early.result, 18_000); assert.equal(r.after.plan.result, r.before.plan.result);
});
test('a price cut saves 30 a month and 360 over twelve full months, without inventing income', () => {
  const s = base(); const snap = structuredClone(s); const r = compare(s, T, [{ type: 'commitment', id: 'd-mobile', from: M, amount: 5800 }]);
  assert.equal(r.monthly, 3000); assert.equal(r.yearly, 36000); assert.equal(r.after.plan.incomeTotal, r.before.plan.incomeTotal); assert.deepEqual(s, snap, 'trying must not change the data');
});
test('a saving in a month that is still short only shrinks the gap', () => {
  const s = base(); doc(s, 'commitment', 'd-rent')!.data.revisions[0].amount += 60_000; const r = compare(s, T, [{ type: 'commitment', id: 'd-mobile', from: M, amount: 5800 }]);
  assert.equal(r.after.plan.result, 46_800 - 60_000 + 3000); assert.deepEqual(r.allocation.map(a => a.label), ['Shrink the shortfall']); assert.equal(r.safeAfter, 0);
});
test('effective dates: earlier months keep the old price, ended bills stop, long horizon works', () => {
  const s = base(); const a = applyChanges(s, [{ type: 'commitment', id: 'd-mobile', from: '2030-05', amount: 5800 }, { type: 'end', id: 'd-tv', from: '2030-06' }]).state; const c = ctx(a, T); const amt = (m: string, id: string) => tasksFor(c, m).find(t => t.refId === id)?.amount;
  assert.equal(amt('2030-04', 'd-mobile'), 8800); assert.equal(amt('2030-05', 'd-mobile'), 5800); assert.equal(amt('2035-05', 'd-mobile'), 5800); assert.equal(amt('2030-05', 'd-tv'), 5500); assert.equal(amt('2030-06', 'd-tv'), undefined);
});
test('one-month income drop and late payout', () => {
  const s = base(); const r = compare(s, T, [{ type: 'income', id: 'd-com', from: M, amount: 200_000, onlyMonth: true }]); assert.equal(r.monthly, -50_000); assert.equal(r.yearly, -50_000);
  const l = compare(s, T, [{ type: 'delayIncome', id: 'd-bonus', month: M, to: '2030-04-10' }]); assert.equal(l.monthly, -50_000); assert.equal(l.yearly, 0);
});
test('partial payments stay open; card payments wait for the bank; ticks never create payments', () => {
  let s = base(); const key = `s:d-c1-s1`; s.marks.push({ key, memberId: 'mo', at: '', note: '' });
  assert.equal(findTask(ctx(s, T), key)!.status, 'ticked_unpaid'); assert.equal(s.txs.length, 0);
  s = withTx(s, tx({ date: T, kind: 'card_payment', amount: 40_000, accountId: 'd-bank-o', cardId: 'd-c1', taskKey: key })); let t = findTask(ctx(s, T), key)!; assert.equal(t.status, 'partial'); assert.equal(t.remaining, 60_000);
  s = withTx(s, tx({ date: T, kind: 'card_payment', amount: 60_000, accountId: 'd-bank-o', cardId: 'd-c1', taskKey: key })); assert.equal(findTask(ctx(s, T), key)!.status, 'awaiting_credit');
  s.txs.forEach(x => (x.creditedOn = T)); t = findTask(ctx(s, T), key)!; assert.equal(t.status, 'done'); assert.equal(t.paid, 100_000);
});
test('a joint task needs both ticks', () => {
  const s = withTx(base(), tx({ date: T, kind: 'expense', amount: 240_000, accountId: 'd-bank-o', taskKey: `c:d-rent:${M}` })); const k = `c:d-rent:${M}`;
  s.marks.push({ key: k, memberId: 'mo', at: '', note: '' }); assert.equal(findTask(ctx(s, T), k)!.status, 'awaiting_mark'); s.marks.push({ key: k, memberId: 'mp', at: '', note: '' }); assert.equal(findTask(ctx(s, T), k)!.status, 'done');
  assert.equal(tasksFor(ctx(s, T), '2030-04').find(t => t.refId === 'd-rent')!.status, 'open', 'ticks do not carry into the next month');
});
test('arrears keep one record with the original date', () => {
  const s = base(); const c = ctx(s, '2030-05-02'); const rent = arrears(c, '2030-05').filter(t => t.refId === 'd-rent'); assert.deepEqual(rent.map(t => t.date), ['2030-03-05', '2030-04-05']); assert.equal(tasksFor(c, '2030-05').filter(t => t.refId === 'd-rent').length, 1);
});
test('a new statement absorbs the unpaid older one', () => {
  const s = base(); s.docs.push({ id: 'n1', type: 'statement', version: 1, data: { cardId: 'd-c1', asOf: '2030-03-20', due: '2030-04-08', balance: 640_000, minimum: 190_000 } }); const c = ctx(s, '2030-04-02');
  assert.equal(arrears(c, '2030-04').some(t => t.key === 's:d-c1-s1'), false); assert.equal(findTask(c, 's:n1')!.remaining, 190_000); assert.equal(cardView(c, 'd-c1').current, 640_000);
});
test('the provision covers both cards once, then gives way to real statements', () => {
  const s = base(); s.docs.push({ id: 'pv', type: 'provision', version: 1, data: { name: 'Two statements', month: '2030-04', cardIds: ['d-c1', 'd-c2'], amount: 160_000 } }); const cards = (x: State) => plan(ctx(x, T), '2030-04').cards;
  assert.equal(cards(s).reduce((a, b) => a + b.amount, 0), 160_000 + 4500);
  s.docs.push({ id: 'n2', type: 'statement', version: 1, data: { cardId: 'd-c1', asOf: '2030-03-20', due: '2030-04-08', balance: 1, minimum: 111_00 } }); const one = cards(s); assert.equal(one.reduce((a, b) => a + b.amount, 0), 11_100 + 75_000 + 4500); assert.equal(one.filter(x => x.estimated).length, 2);
});
test('card spending uses the budget once and protects the cash once', () => {
  const s = base(); const before = spendable(ctx(s, T)), pb = plan(ctx(s, T), M);
  const s2 = withTx(s, tx({ date: '2030-03-02', kind: 'expense', amount: 10_000, cardId: 'd-c1', categoryId: 'dapur' })); const c = ctx(s2, '2030-03-02');
  assert.equal(plan(c, M).result, pb.result); assert.equal(cash(c).real, cash(ctx(s, T)).real); assert.equal(cardView(c, 'd-c1').current, 630_000); assert.equal(cardView(c, 'd-c1').protect, 10_000); assert.equal(budgetView(c, M).spent, 10_000);
  const endA = forecast(ctx(s, '2030-03-02'), '2030-04-08').end, endB = forecast(c, '2030-04-08').end; assert.equal(endA, endB, 'total cash need is unchanged'); assert.ok(before);
  const s3 = withTx(s2, tx({ date: '2030-03-02', kind: 'card_payment', amount: 110_000, accountId: 'd-bank-o', cardId: 'd-c1', taskKey: 's:d-c1-s1', creditedOn: '2030-03-02' })); assert.equal(cardView(ctx(s3, '2030-03-02'), 'd-c1').protect, 0); assert.equal(budgetView(ctx(s3, '2030-03-02'), M).spent, 10_000, 'paying a card is not a second expense'); assert.equal(debtChange(ctx(s3, '2030-03-02'), M).net, -100_000);
});
test('transfers, savings, refunds and money for others are not family spending', () => {
  const s = withTx(base(), tx({ date: '2030-03-02', kind: 'transfer', amount: 5000, accountId: 'd-bank-o', toAccountId: 'd-wallet' }), tx({ date: '2030-03-02', kind: 'expense', amount: 3000, accountId: 'd-wallet', categoryId: 'makan' }), tx({ date: '2030-03-02', kind: 'refund', amount: 1000, accountId: 'd-wallet', categoryId: 'makan' }), tx({ date: '2030-03-02', kind: 'expense', amount: 9000, accountId: 'd-bank-o', categoryId: 'other', onBehalf: true }));
  const c = ctx(s, '2030-03-02'); assert.equal(budgetView(c, M).spent, 2000); assert.equal(accountBalance(s, 'd-wallet'), 5000 + 5000 - 3000 + 1000); assert.equal(budgetView(c, M).bills.length, 0); assert.equal(cash(c).accounts.some(a => a.id === 'd-save'), false);
});
test('a confirmed balance already contains earlier transactions', () => {
  const s = withTx(base('2030-03-10'), tx({ date: '2030-03-08', kind: 'expense', amount: 7000, accountId: 'd-bank-o', categoryId: 'dapur' })); assert.equal(accountBalance(s, 'd-bank-o'), 120_000);
});
test('money set aside is protected exactly once and used by the yearly bill', () => {
  const s = withTx(base(), tx({ date: '2030-03-24', kind: 'set_aside', amount: 2500, reserveOf: 'd-tax', taskKey: `c:d-tax:${M}` })); assert.equal(cash(ctx(s, '2030-03-24')).reserved, 2500); assert.equal(cash(ctx(s, '2030-03-24')).real, 205_000);
  const s2 = withTx(s, tx({ date: '2030-03-25', kind: 'expense', amount: 2500, accountId: 'd-bank-o', categoryId: 'yearly', reserveOf: 'd-tax' })); assert.equal(cash(ctx(s2, '2030-03-25')).reserved, 0);
});
test('forecast names the first short day and ignores late income', () => {
  const s = base(); const f = forecast(ctx(s, '2030-03-02'), '2030-03-31'); assert.equal(f.late.length, 2); assert.ok(f.firstShort); assert.equal(f.firstShort!.date, '2030-03-05', 'rent day, while pay is unconfirmed');
  const z = setBal(base(), 'd-bank-o', 0); assert.doesNotThrow(() => recommend(ctx(z, T))); const empty: State = { ...base(), docs: [], txs: [] }; const c = ctx(empty, T); assert.equal(plan(c, M).result, 0); assert.equal(safeExtra(c).amount, 0); assert.ok(recommend(c).length);
});
test('household halves and categories describe the same money', () => {
  const s = withTx(base(), tx({ date: '2030-03-02', kind: 'expense', amount: 100_000, accountId: 'd-bank-o', categoryId: 'dapur' })); const b = budgetView(ctx(s, '2030-03-03'), M); assert.equal(b.left, 80_000); assert.equal(b.halfLeft, 0); assert.equal(b.futureHalf, 80_000); assert.equal(b.cats[0].left, -10_000); assert.ok(recommend(ctx(s, '2030-03-03')).some(r => r.id.startsWith('cat:dapur')));
});
test('equal-period comparison', () => {
  const s = base(); doc(s, 'settings', 'settings')!.data.startMonth = '2030-02'; const x = withTx(s, tx({ date: '2030-02-05', kind: 'expense', amount: 4000, accountId: 'd-bank-o', categoryId: 'dapur' }), tx({ date: '2030-02-20', kind: 'expense', amount: 90_000, accountId: 'd-bank-o', categoryId: 'dapur' }), tx({ date: '2030-03-04', kind: 'expense', amount: 6000, accountId: 'd-bank-o', categoryId: 'dapur' })); const b = budgetView(ctx(x, '2030-03-10'), M); assert.equal(b.compare.previous, 4000); assert.equal(b.cats[0].change, 2000);
});
/** A month with everything received and paid. */
function settled(balance = 900_000) {
  const D = '2030-03-28'; let s = base(D); setBal(s, 'd-bank-o', balance); const c0 = ctx(s, D);
  for (const t of tasksFor(c0, M)) { const p = { date: D, amount: t.amount, taskKey: t.key };
    if (t.kind === 'income') s = withTx(s, { ...tx({ ...p, date: '2030-03-15', kind: 'income', accountId: 'd-bank-o', incomeId: t.refId }) });
    else if (t.kind === 'bill') s = withTx(s, doc(s, 'commitment', t.refId)!.data.counts === 'reserve' ? tx({ ...p, date: '2030-03-24', kind: 'set_aside', reserveOf: t.refId }) : tx({ ...p, date: '2030-03-20', kind: 'expense', accountId: 'd-bank-o' }));
    else if (t.kind === 'card') s = withTx(s, tx({ ...p, date: '2030-03-08', kind: 'card_payment', accountId: 'd-bank-o', cardId: doc(s, 'statement', t.refId)!.data.cardId, creditedOn: '2030-03-09' })); }
  return { s, D };
}
test('safe extra opens only when every gate passes, and equals the lowest ceiling', () => {
  const { s, D } = settled(); const x = safeExtra(ctx(s, D)); assert.deepEqual(x.gates.filter(g => !g.ok), []); assert.equal(x.amount, Math.min(...x.ceilings.map(c => c.amount))); assert.equal(x.amount, 46_800); assert.equal(x.target?.id, 'd-c1');
  const unpaid = structuredClone(s); unpaid.txs.find(t => t.kind === 'card_payment')!.creditedOn = null; assert.equal(safeExtra(ctx(unpaid, D)).amount, 0);
  const stale = structuredClone(s); doc(stale, 'account', 'd-bank-o')!.data.confirmed = false; assert.equal(safeExtra(ctx(stale, D)).amount, 0);
  const poor = settled(60_000).s; assert.equal(safeExtra(ctx(poor, D)).amount, 0); const norate = structuredClone(s); doc(norate, 'card', 'd-c3')!.data.rateConfirmed = false; assert.equal(safeExtra(ctx(norate, D)).target, null);
  const paid = withTx(s, tx({ date: D, kind: 'card_payment', amount: 46_800, accountId: 'd-bank-o', cardId: 'd-c1', creditedOn: D })); assert.equal(safeExtra(ctx(paid, D)).amount, 0, 'the same surplus cannot be spent twice');
});
test('advice never suggests cutting protection', () => { const s = base(); doc(s, 'commitment', 'd-rent')!.data.revisions[0].amount += 400_000; const text = JSON.stringify(recommend(ctx(s, T))); assert.ok(text.includes('Streaming')); assert.ok(!/pause[^"]*takaful/i.test(text)); assert.ok(/bank/i.test(text)); });
test('reminders appear three days before, one day before and on the day', () => { const s = base(); const w = (d: string) => reminders(ctx(s, d)).filter(r => r.task.refId === 'd-c1-s1').map(r => r.when)[0]; assert.equal(w('2030-03-05'), 'In 3 days'); assert.equal(w('2030-03-06'), undefined); assert.equal(w('2030-03-07'), 'Tomorrow'); assert.equal(w('2030-03-08'), 'Today'); assert.equal(w('2030-03-09'), 'Overdue'); });
test('payoff strategies and financing', () => {
  const cards = [{ id: 'a', name: 'A', balance: 500_000, rateBp: 1800, minimum: 25_000 }, { id: 'b', name: 'B', balance: 100_000, rateBp: 1200, minimum: 5_000 }]; const hi = payoff(cards, 60_000, 'highest_rate'), lo = payoff(cards, 60_000, 'smallest_balance'); assert.ok(hi.interest <= lo.interest); assert.equal(lo.order[0], 'B'); assert.equal(payoff(cards, 5_000, 'highest_rate').months, null);
  const l = loan({ principal: 1_000_000, deductions: 0, instalment: 50_000, months: 24, effectiveRateBp: null, settlement: null }); assert.equal(l.total, 1_200_000); assert.equal(l.cost, 200_000); assert.ok(l.impliedRatePct! > 18 && l.impliedRatePct! < 19); assert.ok(l.balances.at(-1)! < 5); assert.ok(l.needs.length >= 3);
});
