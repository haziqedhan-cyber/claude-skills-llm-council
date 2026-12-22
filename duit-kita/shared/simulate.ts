import { addMonths, dayIn, fmtMonth, monthOf, type Day, type Month } from './dates.ts';
import { ctx, doc, forecast, plan, revAt, safeExtra, settings, activeIn, type Forecast, type Plan } from './engine.ts';
import { sum, type Sen } from './money.ts';
import type { Doc, SimChange, State, TaskState } from './schema.ts';

export interface Applied { state: State; docs: Doc[]; states: TaskState[] }

/** Returns a changed copy. The input is never touched, so "Try first" cannot alter saved data. */
export function applyChanges(input: State, changes: SimChange[]): Applied {
  const s: State = { ...input, docs: structuredClone(input.docs), states: structuredClone(input.states) };
  const touched = new Map<string, Doc>(); const touchedStates = new Map<string, TaskState>();
  for (const ch of changes) {
    if (ch.type === 'commitment' || ch.type === 'end' || ch.type === 'moveBill') {
      const d = doc(s, 'commitment', ch.id); if (!d) throw new Error('That commitment no longer exists.');
      const x = d.data;
      if (ch.type === 'end') { x.to = addMonths(ch.from, -1); }
      else if (ch.type === 'commitment') {
        const cur = revAt(x.revisions, ch.from);
        const { amount: _a, from: _f, ...dates } = cur ?? { amount: 0, from: ch.from };
        x.revisions = [...x.revisions.filter(r => r.from < ch.from), { ...dates, from: ch.from, amount: ch.amount }];
      } else {
        const cur = revAt(x.revisions, ch.from);
        const later = x.revisions.filter(r => r.from > ch.from).map(r => ({ ...r, dueDay: ch.dueDay }));
        x.revisions = [...x.revisions.filter(r => r.from < ch.from), { ...(cur ?? { amount: 0 }), from: ch.from, dueDay: ch.dueDay }, ...later];
      }
      touched.set(d.id, d);
    } else {
      const d = doc(s, 'income', ch.id); if (!d) throw new Error('That income no longer exists.');
      if (ch.type === 'income') {
        const x = d.data; const cur = revAt(x.revisions, ch.from); const next = addMonths(ch.from, 1); const after = revAt(x.revisions, next);
        const dayPart = cur?.day ? { day: cur.day } : {};
        x.revisions = ch.onlyMonth
          ? [...x.revisions.filter(r => r.from !== ch.from && r.from !== next), { from: ch.from, amount: ch.amount, ...dayPart }, ...(after ? [{ ...after, from: next }] : [])].sort((a, b) => (a.from < b.from ? -1 : 1))
          : [...x.revisions.filter(r => r.from < ch.from), { from: ch.from, amount: ch.amount, ...dayPart }];
        touched.set(d.id, d);
      } else {
        const key = `i:${ch.id}:${ch.month}`; let st = s.states.find(t => t.key === key);
        if (!st) { st = { key, amount: null, due: null, note: '', waived: null, version: 0 }; s.states.push(st); }
        st.due = ch.to; touchedStates.set(key, st);
      }
    }
  }
  return { state: s, docs: [...touched.values()], states: [...touchedStates.values()] };
}

export interface Side { plan: Plan; months: { month: Month; result: Sen }[]; year: Sen; forecast: Forecast }
export interface Comparison { month: Month; before: Side; after: Side; monthly: Sen; yearly: Sen; safeBefore: Sen; safeAfter: Sen; allocation: { label: string; amount: Sen; why: string }[]; headline: string }
export const simStart = (changes: SimChange[], fallback: Month): Month => changes.map(c => ('month' in c ? c.month : c.from)).sort()[0] ?? fallback;

function side(s: State, today: Day, from: Month): Side {
  const c = ctx(s, today); const months = Array.from({ length: 12 }, (_, i) => { const m = addMonths(from, i); return { month: m, result: plan(c, m).result }; });
  return { plan: plan(c, from), months, year: sum(months.map(x => x.result)), forecast: forecast(c, dayIn(addMonths(from < monthOf(today) ? monthOf(today) : from, 11), -1)) };
}
export function compare(s: State, today: Day, changes: SimChange[], month?: Month): Comparison {
  const from = month ?? simStart(changes, monthOf(today)); const after = applyChanges(s, changes).state;
  const a = side(s, today, from), b = side(after, today, from);
  const safeBefore = safeExtra(ctx(s, today)).amount, safe = safeExtra(ctx(after, today)); const monthly = b.plan.result - a.plan.result;
  const r = b.plan.result; const allocation: Comparison['allocation'] = []; let headline: string;
  if (r < 0) {
    headline = monthly > 0 ? `${fmtMonth(from)} is still short. The saving makes the gap smaller.` : `${fmtMonth(from)} is short.`;
    if (monthly > 0) allocation.push({ label: 'Shrink the shortfall', amount: monthly, why: 'There is no surplus yet, so none of this should go to a card.' });
  } else {
    headline = a.plan.result < 0 ? `${fmtMonth(from)} now covers itself.` : `${fmtMonth(from)} stays positive.`;
    const next = plan(ctx(after, today), addMonths(from, 1)); const need = Math.max(0, -next.early.result); const keep = Math.min(r, need); let left = r;
    if (keep > 0) { allocation.push({ label: `Protect cash for 1–14 ${fmtMonth(addMonths(from, 1))}`, amount: keep, why: 'Early bills land before the mid-month pay.' }); left -= keep; }
    const extra = Math.min(left, safe.amount); const save = left - extra;
    if (save > 0) allocation.push({ label: 'Build savings first', amount: save, why: settings(after).buffer ? 'Keep it until every check for a safe card payment is met.' : 'A cash cushion comes before extra card payments.' });
    if (extra > 0) allocation.push({ label: 'Safe extra card payment', amount: extra, why: 'All safety checks are met.' });
  }
  return { month: from, before: a, after: b, monthly, yearly: b.year - a.year, safeBefore, safeAfter: safe.amount, allocation, headline };
}
/** Commitments that are optional by the household's own labels. Protection cover is never offered as a cut. */
export function optionalCuts(s: State, m: Month) {
  return (s.docs.filter(d => d.type === 'commitment') as Doc<'commitment'>[]).filter(d => !d.data.essential && !d.data.protection && d.data.counts === 'spend' && activeIn(d.data, m))
    .map(d => ({ id: d.id, name: d.data.name, amount: revAt(d.data.revisions, m)?.amount ?? 0 })).filter(d => d.amount > 0).sort((a, b) => b.amount - a.amount);
}
