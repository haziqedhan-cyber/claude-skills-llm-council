import type { LoanInput } from './schema.ts';
import type { Sen } from './money.ts';

export interface DebtIn { id: string; name: string; balance: Sen; rateBp: number; minimum: Sen }
export interface Payoff { months: number | null; interest: Sen; order: string[]; balanceAt: (n: number) => Sen; series: Sen[] }

/** Fixed monthly budget: every card gets its minimum, the rest goes to one target. No new spending or late fees. */
export function payoff(cards: DebtIn[], budget: Sen, strategy: 'highest_rate' | 'smallest_balance', max = 600): Payoff {
  const live = cards.filter(c => c.balance > 0).map(c => ({ ...c })); let interest = 0; const order: string[] = []; const series = [live.reduce((a, c) => a + c.balance, 0)];
  const pick = () => live.filter(c => c.balance > 0).sort((a, b) => (strategy === 'highest_rate' ? b.rateBp - a.rateBp || a.balance - b.balance : a.balance - b.balance || b.rateBp - a.rateBp));
  let n = 0;
  while (live.some(c => c.balance > 0) && n < max) {
    n++;
    for (const c of live) if (c.balance > 0) { const i = Math.round((c.balance * c.rateBp) / 120000); c.balance += i; interest += i; }
    let left = budget;
    for (const c of pick()) { const p = Math.min(c.balance, c.minimum, left); c.balance -= p; left -= p; }
    for (const c of pick()) { const p = Math.min(c.balance, left); c.balance -= p; left -= p; if (left === 0) break; }
    for (const c of live) if (c.balance === 0 && !order.includes(c.name)) order.push(c.name);
    const total = live.reduce((a, c) => a + c.balance, 0); series.push(total);
    if (n > 12 && total >= series[n - 12]) return { months: null, interest, order, series, balanceAt: k => series[Math.min(k, series.length - 1)] };
  }
  return { months: live.some(c => c.balance > 0) ? null : n, interest, order, series, balanceAt: k => series[Math.min(k, series.length - 1)] };
}

export interface LoanResult { total: Sen; received: Sen; cost: Sen; costBeforeFees: Sen; flatPct: number; impliedRatePct: number | null; needs: string[]; balances: Sen[] }
/** Solve the monthly rate that makes the instalments equal the cash actually received. */
export function impliedMonthly(received: Sen, instalment: Sen, months: number): number | null {
  if (received <= 0 || instalment * months < received) return null;
  let lo = 0, hi = 1; const pv = (r: number) => (r === 0 ? instalment * months : (instalment * (1 - (1 + r) ** -months)) / r);
  if (pv(hi) > received) return null;
  for (let i = 0; i < 200; i++) { const mid = (lo + hi) / 2; if (pv(mid) > received) lo = mid; else hi = mid; }
  return (lo + hi) / 2;
}
export function loan(l: LoanInput): LoanResult {
  const total = l.instalment * l.months, received = l.principal - l.deductions; const r = impliedMonthly(received, l.instalment, l.months);
  const balances = [received]; if (r != null) for (let i = 0, b = received; i < l.months; i++) { b = Math.max(0, b * (1 + r) - l.instalment); balances.push(Math.round(b)); }
  const needs: string[] = [];
  if (l.effectiveRateBp == null) needs.push('Effective interest rate (EIR) written in the offer');
  if (!l.deductions) needs.push('Any upfront deductions: processing fee, stamp duty, insurance');
  if (l.settlement == null) needs.push('Early settlement amount and rules');
  needs.push('Official repayment schedule');
  return { total, received, cost: total - received, costBeforeFees: total - l.principal, flatPct: l.principal ? ((total - l.principal) / l.principal) * 100 / (l.months / 12) : 0, impliedRatePct: r == null ? null : r * 1200, needs, balances };
}
