import { addDays, addMonths, dayDiff, dayIn, dayNum, fmtDay, fmtMonth, monthOf, shortDay } from './dates.ts';
import { arrears, budgetView, cash, creditCards, doc, docs, forecast, isPay, plan, safeExtra, tasksFor, accountBalance, hasIncome, nextIncome, type Ctx, type Line, type Task } from './engine.ts';
import { fmt, sum, type Sen } from './money.ts';
import { compare, optionalCuts } from './simulate.ts';
import type { SimChange } from './schema.ts';

export type Go = 'accounts' | 'checklist' | 'budget' | 'debt' | 'simulate' | 'import';
export interface Rec {
  id: string; level: 'urgent' | 'attention' | 'good'; title: string; why: string; figures: Line[]; effective: string; after: { label: string; amount: Sen } | null;
  steps?: string[]; action: { label: string; go: Go; taskKey?: string; changes?: SimChange[] };
}
/** Plain, inspectable rules in priority order. No external AI is involved. */
export function recommend(c: Ctx): Rec[] {
  const { s, today } = c; const out: Rec[] = []; const m = monthOf(today), nm = addMonths(m, 1); const cs = cash(c);
  const f = forecast(c, dayIn(nm, -1));
  const hidden = new Set(docs(s, 'dismissal').filter(d => d.data.until >= today).map(d => d.data.recId));

  if (!cs.confirmed || cs.stale) out.push({ id: `balance:${cs.oldest ?? 'none'}`, level: 'attention', title: cs.accounts.length ? 'Confirm your account balances' : 'Add your accounts and balances',
    why: cs.accounts.length ? `The oldest balance is from ${fmtDay(cs.oldest!)}. Every other answer depends on it.` : 'Without a real balance the app cannot tell what is safe to spend.',
    figures: cs.accounts.map(a => ({ label: a.name, amount: a.amount })), effective: 'Straight away', after: null, action: { label: 'Update balances', go: 'accounts' } });

  const checks = [...arrears(c, m), ...tasksFor(c, m)].filter(t => t.kind === 'card' && t.verify && t.remaining > 0 && dayDiff(today, t.date) <= 7).sort((a, b) => (a.date < b.date ? -1 : 1));
  if (checks.length) { const t = checks[0]; const total = sum(checks.map(x => x.remaining)); const gap = cs.real - cs.reserved - total;
    out.push({ id: `check:${t.key}`, level: dayDiff(today, t.date) <= 1 ? 'urgent' : 'attention', title: `Check if ${t.title} is already paid`, why: `It ${t.date < today ? 'was' : 'is'} due ${fmtDay(t.date)}. It was unpaid at the last check, so look at the bank app before paying.`,
      figures: [...checks.map(x => ({ label: `${x.title}, due ${shortDay(x.date)}`, amount: x.remaining })), { label: 'Cash available today', amount: cs.real - cs.reserved }],
      effective: `Before ${fmtDay(t.date < today ? today : t.date)}`, after: { label: 'Cash left if all are still unpaid', amount: gap },
      steps: gap < 0 ? ['If it is not paid, pay the earliest due date first.', 'Call the bank before the due date about the remaining one.'] : undefined, action: { label: 'Open this payment', go: 'checklist', taskKey: t.key } }); }

  const over = [...arrears(c, m), ...tasksFor(c, m)].filter(t => isPay(t) && t.date < today && t.remaining > 0 && !checks.includes(t));
  if (over.length) out.push({ id: `overdue:${over.map(t => t.key).join(',')}`.slice(0, 118), level: 'urgent', title: over.length === 1 ? `${over[0].title} is past its date` : `${over.length} payments are past their date`,
    why: 'Pay it, or link the payment if you already made it.', figures: over.slice(0, 6).map(t => ({ label: `${t.title}, ${shortDay(t.date)}`, amount: t.remaining })), effective: 'Today', after: { label: 'Cash left after paying these', amount: cs.real - cs.reserved - sum(over.map(t => t.remaining)) }, action: { label: 'Open checklist', go: 'checklist', taskKey: over[0].key } });

  if (f.late.length) { const t = f.late[0]; out.push({ id: `late:${t.key}`, level: 'attention', title: `Has ${t.title} arrived?`, why: `It was expected ${fmtDay(t.date)}. It is left out of your cash until you confirm it.`, figures: [{ label: 'Expected', amount: t.amount }], effective: 'Straight away', after: null, action: { label: 'Record what arrived', go: 'checklist', taskKey: t.key } }); }

  const short = f.firstShort; const next = nextIncome(c);
  // A gap before the next pay can only be solved with money already held, so it gets its own advice.
  const near = short && (!next || short.date < next.date) ? short : null;
  if (near) {
    const upTo = next ? addDays(next.date, -1) : dayIn(m, -1); const gap = -Math.min(...f.days.filter(d => d.date <= upTo).map(d => d.balance));
    const pause = [...arrears(c, m), ...tasksFor(c, m)].filter(t => t.kind === 'bill' && t.remaining > 0 && t.date <= upTo).filter(t => { const x = doc(s, 'commitment', t.refId)!.data; return !x.essential && !x.protection; });
    const steps = ['Pay food, housing and card minimums first, in date order.'];
    if (pause.length) steps.push(`Optional costs still unpaid: ${pause.slice(0, 4).map(t => `${t.title} (${fmt(t.remaining)})`).join(', ')}.`);
    const save = sum(docs(s, 'account').filter(a => a.data.kind === 'savings').map(a => accountBalance(s, a.id)));
    if (save > 0) steps.push('Savings can cover it only if their owner agrees and the money is actually moved. Record that as a transfer.');
    steps.push(`If it is still short, call the bank before ${fmtDay(near.date)} and ask about a payment arrangement.`);
    out.push({ id: `near:${near.date}:${gap}`, level: 'urgent', title: `Cash runs short on ${fmtDay(near.date)}`, why: `${fmt(gap)} more is needed before the next pay${next ? ` on ${fmtDay(next.date)}` : ''}. ${near.cause[0]?.label ?? 'Spending'} takes the balance below zero.`,
      figures: [{ label: 'Cash available today', amount: f.opening }, { label: `Needed by ${shortDay(upTo)}`, amount: -(f.opening + gap) }], effective: `Before ${fmtDay(near.date)}`, after: { label: 'Lowest balance if nothing changes', amount: -gap }, steps, action: { label: 'Open checklist', go: 'checklist', taskKey: near.cause[0]?.key } });
  }
  const months = [m, nm].filter(x => hasIncome(c, x) && plan(c, x).result < 0);
  if (months.length || (short && !near)) {
    const tm = months[0] ?? monthOf(short!.date); const p = plan(c, tm); const gap = months.length ? -p.result : -f.low.balance;
    const from = tm < m ? m : tm; const cuts = optionalCuts(s, from); const chosen: typeof cuts = []; let saved = 0;
    // Smallest single cut that closes the gap, otherwise the largest ones added together.
    const single = [...cuts].reverse().find(x => x.amount >= gap);
    if (single) { chosen.push(single); saved = single.amount; } else for (const x of cuts) { if (saved >= gap) break; chosen.push(x); saved += x.amount; }
    const move = !months.length || p.early.result < 0 ? tasksFor(c, from).filter(t => t.kind === 'bill' && t.estimated && t.remaining > 0 && dayNum(t.date) <= 14 && doc(s, 'commitment', t.refId)?.data.counts === 'spend' && !doc(s, 'commitment', t.refId)?.data.autoDebit).sort((a, b) => b.amount - a.amount)[0] : undefined;
    const enough = saved >= gap; const steps: string[] = ['Pay food, housing and card minimums first, in date order.'];
    if (chosen.length) steps.push(`Optional costs you could pause: ${chosen.map(x => `${x.name} (${fmt(x.amount)})`).join(', ')}.`);
    if (move) steps.push(`Ask the provider whether ${move.title} (${fmt(move.amount)}) can fall after the 15th.`);
    if (!enough) steps.push('That is not enough on its own. Call the banks early, before any due date, and ask about a payment arrangement.');
    const changes: SimChange[] = chosen.map(x => ({ type: 'end', id: x.id, from }));
    out.push({ id: `short:${tm}:${gap}`, level: 'urgent', title: months.length ? `${fmtMonth(tm)} is short by ${fmt(gap)}` : `Cash runs short on ${fmtDay(short!.date)}`,
      why: months.length ? `Planned costs are higher than expected income.${p.early.result < 0 ? ` Days 1–14 alone need ${fmt(-p.early.result)} more than the pay that lands by then.` : ''}` : `Cash is expected to go below zero on ${fmtDay(short!.date)}, when ${short!.cause[0]?.label ?? 'spending'} is paid.`,
      figures: months.length ? [{ label: 'Expected income', amount: p.incomeTotal + p.oneOffTotal }, { label: 'Commitments and household', amount: -p.nonCard }, { label: 'Card minimums', amount: -p.cardTotal }] : [{ label: 'Cash today', amount: f.opening }, { label: `Lowest point, ${shortDay(f.low.date)}`, amount: f.low.balance }],
      effective: `From ${fmtMonth(from)}`, after: chosen.length ? { label: 'Month result with these paused', amount: compare(s, today, changes, from).after.plan.result } : null, steps,
      action: chosen.length ? { label: 'Try this', go: 'simulate', changes } : { label: 'Open simulator', go: 'simulate' } });
  }
  const b = budgetView(c, m);
  if (b.hasBudget) { const o = b.cats.filter(k => k.cap != null && k.spent > k.cap!).sort((x, y) => x.left! - y.left!)[0];
    if (o) out.push({ id: `cat:${o.id}:${m}`, level: 'attention', title: `${o.name} is over its limit`, why: 'Slow this category down, or move room from another one. The monthly limit stays the same.', figures: [{ label: 'Limit', amount: o.cap! }, { label: 'Spent', amount: -o.spent }], effective: 'Now', after: { label: 'Household money left this month', amount: b.left }, action: { label: 'See spending', go: 'budget' } });
  } else out.push({ id: `budget:${m}`, level: 'attention', title: `No household limit for ${fmtMonth(m)}`, why: 'Food, fuel and other daily costs are not in the forecast until you set one.', figures: [{ label: 'Recorded so far', amount: b.spent }], effective: fmtMonth(m), after: null, action: { label: 'Set a limit', go: 'budget' } });

  const newSt = creditCards(c).filter(k => tasksFor(c, m).some(t => t.kind === 'card_estimate' && (t.refId === k.id || doc(s, 'provision', t.refId)?.data.cardIds.includes(k.id)))); 
  if (newSt.length && dayNum(today) >= 10) out.push({ id: `stmt:${m}:${newSt.length}`, level: 'attention', title: `Enter the new statement for ${newSt.map(k => k.name).join(' and ')}`, why: 'An estimate is holding the space. The real minimum and due date may differ.', figures: newSt.map(k => ({ label: `${k.name}, last minimum`, amount: k.minimum ?? 0 })), effective: 'As soon as it arrives', after: null, action: { label: 'Open debt', go: 'debt' } });

  const x = safeExtra(c);
  if (x.amount > 0) out.push({ id: `extra:${today}`, level: 'good', title: x.target ? `${fmt(x.amount)} can safely go to ${x.target.name}` : `${fmt(x.amount)} is safe to pay towards a card`, why: x.target?.why ?? x.targetBlocked ?? '', figures: x.ceilings, effective: 'Today', after: { label: 'Free cash after paying', amount: x.ceilings[0].amount - x.amount }, action: { label: 'Open debt', go: 'debt' } });
  else if (!short && !months.length && x.ceilings[0].amount > 0) out.push({ id: `save:${m}`, level: 'good', title: 'Keep the surplus as cash for now', why: `${x.gates.filter(g => !g.ok).length || 'No'} check(s) still block a safe card payment. Protect next month first, then build savings.`, figures: [x.ceilings[0]], effective: 'Now', after: null, action: { label: 'See what is blocking', go: 'debt' } });

  const v = tasksFor(c, m < docs(s, 'commitment').map(d => d.data.from).sort()[0] ? nm : m).filter((t: Task) => t.kind === 'bill' && t.verify && t.remaining > 0)[0];
  if (v) out.push({ id: `verify:${v.refId}`, level: 'attention', title: `Check ${v.title}`, why: v.verify!, figures: [{ label: 'Planned amount', amount: v.amount }], effective: fmtMonth(v.month), after: null, action: { label: 'Open this bill', go: 'checklist', taskKey: v.key } });
  const rank = { urgent: 0, attention: 1, good: 2 };
  return out.filter(r => !hidden.has(r.id)).sort((a, z) => rank[a.level] - rank[z.level]);
}
