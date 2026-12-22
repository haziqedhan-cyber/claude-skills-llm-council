import { addMonths, monthOf, todayKL, type Day } from './dates.ts';
import type { SetupFile } from './setup.ts';

/** Entirely made-up household used for the demo and for automated tests. */
export function demoSetup(today: Day = todayKL()): SetupFile {
  const O = '@owner', P = '@partner', M = monthOf(today), at = `${today}T00:00:00.000Z`; const docs: SetupFile['docs'] = []; const add = (type: string, id: string, data: object) => docs.push({ type, id, data });
  const acc = (id: string, name: string, owner: string, kind: string, balance: number) => add('account', id, { name, owner, kind, balance, asOf: today, asOfAt: at, confirmed: true });
  acc('d-bank-o', 'Main bank', O, 'bank', 120000); acc('d-bank-p', 'Second bank', P, 'bank', 80000); acc('d-wallet', 'E-wallet', O, 'ewallet', 5000); acc('d-save', 'Rainy day savings', 'joint', 'savings', 300000);
  add('budget', 'budget', { revisions: [{ from: M, total: 180000, first: 90000, second: 90000, caps: { dapur: 90000, transport: 50000, makan: 30000, delivery: 10000 } }] });
  const inc = (id: string, name: string, owner: string, kind: string, amount: number, day: number, est = false, to: string | null = null) => add('income', id, { name, owner, kind, day, dayEstimated: est, from: M, to, revisions: [{ from: M, amount }] });
  inc('d-sal-o', 'First salary', O, 'salary', 400000, 1); inc('d-com', 'Commission', O, 'commission', 250000, 15); inc('d-sal-p', 'Second salary', P, 'salary', 350000, 1); inc('d-bonus', 'One-off payout', O, 'oneoff', 50000, 25, true, M);
  const com = (id: string, name: string, owner: string, amount: number, actionDay: number, categoryId: string, x: object = {}) => add('commitment', id, { name, owner, assignee: owner === 'joint' ? 'both' : owner, categoryId, counts: 'spend', essential: true, actionDay, dueDay: null, from: M, to: null, every: 1, revisions: [{ from: M, amount }], ...x });
  com('d-rent', 'Rent', 'joint', 240000, 3, 'home', { dueDay: 5 }); com('d-car-o', 'Car loan', O, 65000, 5, 'vehicle'); com('d-car-p', 'EV loan', P, 48000, 1, 'vehicle', { autoDebit: true, salaryDeduction: 'd-sal-p' });
  com('d-elec', 'Electricity', O, 18000, 8, 'utilities'); com('d-water', 'Water', O, 2000, 8, 'utilities'); com('d-mobile', 'Mobile plan', O, 8800, 8, 'utilities'); com('d-net', 'Home internet', P, 12000, 8, 'utilities');
  com('d-school', 'School fees', P, 150000, 7, 'family'); com('d-later', 'PayLater bill', O, 20000, 5, 'paylater', { counts: 'debt' }); com('d-goal', 'Education fund', P, 15000, 4, 'saving', { counts: 'saving' });
  com('d-parents', 'Parents', P, 30000, 15, 'family'); com('d-cover', 'Family takaful', O, 24000, 16, 'cover', { protection: true });
  com('d-tv', 'Streaming', O, 5500, 20, 'apps', { essential: false }); com('d-music', 'Music', O, 1700, 20, 'apps', { essential: false }); com('d-cloud', 'Cloud storage', O, 1200, 20, 'apps', { essential: false }); com('d-tax', 'Road tax, set aside', O, 2500, 24, 'yearly', { counts: 'reserve' });
  const card = (id: string, name: string, owner: string, limit: number, rateBp: number) => add('card', id, { name, owner, kind: 'credit', limit, rateBp, rateConfirmed: true });
  card('d-c1', 'Blue card', O, 1000000, 1800); card('d-c2', 'Green card', P, 500000, 1500); card('d-c3', 'Red card', O, 300000, 1700);
  const st = (cardId: string, balance: number, minimum: number, d: string) => add('statement', `${cardId}-s1`, { cardId, asOf: `${addMonths(M, -1)}-20`, due: `${M}-${d}`, balance, minimum });
  st('d-c1', 620000, 100000, '08'); st('d-c2', 150000, 75000, '23'); st('d-c3', 90000, 4500, '10');
  add('settings', 'settings', { buffer: 20000, savingsReplace: 0, extraMember: O, startMonth: M, staleDays: 7 });
  add('preset', 'd-p1', { name: 'Cheaper mobile plan', detail: '88 → 58 a month', changes: [{ type: 'commitment', id: 'd-mobile', from: M, amount: 5800 }] });
  add('preset', 'd-p2', { name: 'Stop streaming and music', changes: [{ type: 'end', id: 'd-tv', from: M }, { type: 'end', id: 'd-music', from: M }] });
  add('preset', 'd-p3', { name: 'Example financing', detail: '10,000 over 24 months', loan: { principal: 1000000, deductions: 0, instalment: 50000, months: 24, effectiveRateBp: null, settlement: null } });
  const rt = (id: string, name: string, rule: object, detail: string) => add('routine', id, { name, assignee: 'both', detail, from: M, rule });
  rt('d-r1', 'Confirm both salaries', { type: 'monthly', day: 1 }, 'Record what arrived and check the balance through the 14th.'); rt('d-r2', 'Sunday money check', { type: 'weekly', dow: 0 }, 'Match balances, check limits and look at the next seven days.'); rt('d-r3', 'Month-end review', { type: 'monthly', day: -1 }, 'Match banks and cards, then save the summary.');
  return { format: 'duit-kita-setup', version: 1, referenceDate: today, members: { owner: 'Aiman', partner: 'Sara' }, docs };
}
export const DEMO_CATEGORIES = [['dapur', true], ['transport', true], ['makan', true], ['delivery', true], ['home', false], ['vehicle', false], ['utilities', false], ['family', false], ['cover', false], ['apps', false], ['paylater', false], ['saving', false], ['yearly', false], ['fees', false], ['other', false]].map(([id, everyday], sort) => ({ type: 'category', id: String(id), data: { name: String(id), everyday, sort } }));
