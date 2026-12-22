import { z } from 'zod';
import { isDay, isMonth } from './dates.ts';

export const id = z.string().min(1).max(64).regex(/^[\w:.\-]+$/);
export const day = z.string().refine(isDay, 'Enter a valid date');
export const month = z.string().refine(isMonth, 'Enter a valid month');
const MAX = 100_000_000_00;
export const sen = z.number().int('Amounts are whole sen').min(0).max(MAX);
export const senSigned = z.number().int().min(-MAX).max(MAX);
const name = z.string().trim().min(1, 'Give it a name').max(80);
const note = z.string().max(500).optional();
const dom = z.number().int().min(1).max(31);
const owner = id; // member id or 'joint'

export const revision = z.strictObject({ from: month, amount: sen, actionDay: dom.optional(), dueDay: dom.nullable().optional() });
const incRevision = z.strictObject({ from: month, amount: sen, day: dom.optional() });

export const docSchemas = {
  account: z.strictObject({
    name, owner, kind: z.enum(['bank', 'cash', 'ewallet', 'savings', 'third_party']),
    balance: senSigned, asOf: day, asOfAt: z.string().max(40), confirmed: z.boolean(), note,
  }),
  card: z.strictObject({
    name, bank: z.string().max(40).optional(), owner, kind: z.enum(['credit', 'paylater']),
    limit: sen.nullable().optional(), rateBp: z.number().int().min(0).max(100_00).nullable().optional(), rateConfirmed: z.boolean(),
    lateFee: sen.nullable().optional(), needsUrgent: z.boolean().optional(),
    instalment: sen.nullable().optional(), instalmentMonths: z.number().int().min(0).max(120).nullable().optional(),
    unbilled: sen.nullable().optional(), settlement: sen.nullable().optional(), settlementAsOf: day.nullable().optional(), note,
  }),
  statement: z.strictObject({
    cardId: id, asOf: day, due: day, balance: sen, minimum: sen, needsCheck: z.boolean().optional(), note,
  }),
  provision: z.strictObject({ name, month, cardIds: z.array(id).min(1).max(12), amount: sen }),
  commitment: z.strictObject({
    name, owner, assignee: z.string().max(64), categoryId: id.nullable(), counts: z.enum(['spend', 'debt', 'saving', 'reserve']),
    essential: z.boolean(), protection: z.boolean().optional(), actionDay: dom, dueDay: dom.nullable(), from: month, to: month.nullable(),
    every: z.number().int().min(1).max(60), autoDebit: z.boolean().optional(), salaryDeduction: id.nullable().optional(), verify: z.string().max(300).optional(),
    revisions: z.array(revision).min(1).max(240), note,
  }),
  income: z.strictObject({
    name, owner, kind: z.enum(['salary', 'commission', 'variable', 'oneoff']), day: dom, dayEstimated: z.boolean(),
    from: month, to: month.nullable(), revisions: z.array(incRevision).min(1).max(240), note,
  }),
  category: z.strictObject({ name, icon: z.string().max(8).optional(), everyday: z.boolean(), sort: z.number().int(), archived: z.boolean().optional() }),
  budget: z.strictObject({
    revisions: z.array(z.strictObject({ from: month, total: sen, first: sen, second: sen, caps: z.record(id, sen) })
      .refine(r => r.first + r.second === r.total, 'The two halves must add up to the monthly limit')).min(1).max(240),
  }),
  routine: z.strictObject({
    name, assignee: z.string().max(64), detail: z.string().max(600), from: month,
    rule: z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('monthly'), day: z.number().int().min(-1).max(31) }),
      z.strictObject({ type: z.literal('weekly'), dow: z.number().int().min(0).max(6) }),
    ]), archived: z.boolean().optional(),
  }),
  reference: z.strictObject({ month, label: name, partial: z.boolean(), total: sen, items: z.array(z.strictObject({ label: name, amount: sen })).max(40), note }),
  settings: z.strictObject({
    buffer: sen, savingsReplace: sen, extraMember: z.string().max(64), startMonth: month, staleDays: z.number().int().min(1).max(60),
    oldCardTarget: sen.nullable().optional(),
  }),
  preset: z.strictObject({ name, detail: z.string().max(300).optional(), changes: z.array(z.lazy(() => simChange)).max(20).optional(), loan: z.lazy(() => loanInput).optional() }),
  dismissal: z.strictObject({ recId: z.string().max(120), until: day }),
} as const;

export const simChange = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('commitment'), id, from: month, amount: sen }),
  z.strictObject({ type: z.literal('end'), id, from: month }),
  z.strictObject({ type: z.literal('income'), id, from: month, amount: sen, onlyMonth: z.boolean() }),
  z.strictObject({ type: z.literal('delayIncome'), id, month, to: day }),
  z.strictObject({ type: z.literal('moveBill'), id, from: month, dueDay: dom }),
]);
export const loanInput = z.strictObject({
  principal: sen, deductions: sen, instalment: sen, months: z.number().int().min(1).max(120),
  effectiveRateBp: z.number().int().min(0).max(100_00).nullable(), settlement: sen.nullable(),
});

export type DocType = keyof typeof docSchemas;
export type DocData = { [K in DocType]: z.infer<(typeof docSchemas)[K]> };
export type Doc<K extends DocType = DocType> = { id: string; type: K; version: number; updatedBy?: string | null; updatedAt?: string } & { data: DocData[K] };
export type SimChange = z.infer<typeof simChange>;
export type LoanInput = z.infer<typeof loanInput>;

export const txKinds = ['expense', 'income', 'transfer', 'card_payment', 'refund', 'charge', 'set_aside'] as const;
export const txInput = z.strictObject({
  id: z.uuid(), date: day, kind: z.enum(txKinds), amount: sen.refine(v => v > 0, 'Enter an amount above zero'),
  accountId: id.nullable(), toAccountId: id.nullable(), cardId: id.nullable(), categoryId: id.nullable(),
  memberId: z.string().max(64).nullable(), incomeId: id.nullable(), taskKey: z.string().max(120).nullable(),
  creditedOn: day.nullable(), onBehalf: z.boolean(), reserveOf: id.nullable(), note: z.string().max(300),
}).superRefine((t, c) => {
  const need = (ok: boolean, message: string) => { if (!ok) c.addIssue({ code: 'custom', message }); };
  const src = [t.accountId, t.cardId].filter(Boolean).length;
  if (t.kind === 'expense' || t.kind === 'refund') need(src === 1, 'Choose one account or one card');
  if (t.kind === 'income') need(!!t.accountId && !t.cardId, 'Choose the account that received the money');
  if (t.kind === 'transfer') need(!!t.accountId && !!t.toAccountId && t.accountId !== t.toAccountId && !t.cardId, 'Choose two different accounts');
  if (t.kind === 'card_payment') need(!!t.accountId && !!t.cardId, 'Choose the paying account and the card');
  if (t.kind === 'charge') need(!!t.cardId && !t.accountId, 'Choose the card that was charged');
  if (t.kind === 'set_aside') need(!!t.reserveOf, 'Choose what the money is set aside for');
  need(t.kind === 'transfer' || !t.toAccountId, 'Only transfers have a destination account');
  if (t.creditedOn) need(t.kind === 'card_payment' && t.creditedOn >= t.date, 'A payment cannot be credited before it is made');
});
export type TxInput = z.infer<typeof txInput>;
export type Tx = TxInput & { version: number; createdAt: string; createdBy: string | null; importId: string | null; source: string };
export const emptyTx = (p: Partial<TxInput> & Pick<TxInput, 'id' | 'date' | 'kind' | 'amount'>): TxInput => ({
  accountId: null, toAccountId: null, cardId: null, categoryId: null, memberId: null, incomeId: null, taskKey: null,
  creditedOn: null, onBehalf: false, reserveOf: null, note: '', ...p,
});

export const taskPatch = z.strictObject({
  amount: sen.nullable(), due: day.nullable(), note: z.string().max(500), waived: z.string().max(200).nullable(),
});
export type TaskPatch = z.infer<typeof taskPatch>;
export type TaskState = TaskPatch & { key: string; version: number };
export type Mark = { key: string; memberId: string; at: string; note: string };
export type Member = { id: string; name: string; role: 'owner' | 'partner'; linked: boolean };

export interface State {
  rev: number; household: { id: string; name: string }; me: string;
  members: Member[]; docs: Doc[]; txs: Tx[]; states: TaskState[]; marks: Mark[];
}
