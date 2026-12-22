import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import { after, before, test } from 'node:test';
import writeXlsx from 'write-excel-file/node';
import { createApp } from '../server/app.ts';
import { migrate, openDb, type Db } from '../server/db.ts';
import { message, runReminders, validEndpoint } from '../server/push.ts';
import { demoSetup } from '../shared/demo.ts';
import { ctx, findTask, accountBalance } from '../shared/engine.ts';
import { emptyTx, type Doc, type State, type TxInput } from '../shared/schema.ts';

const T = '2030-03-10'; let db: Db; let app: Awaited<ReturnType<typeof createApp>>; let owner: Client, partner: Client;
class Client {
  cookie = '';
  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const r = await app.request(`http://app.test${path}`, { method, headers: { host: 'app.test', origin: 'http://app.test', 'content-type': 'application/json', cookie: this.cookie, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of r.headers.getSetCookie()) if (c.includes('session_token')) this.cookie = c.split(';')[0]; const t = await r.text(); let j: any = t; try { j = JSON.parse(t); } catch { /* text */ } return { status: r.status, body: j, headers: r.headers };
  }
  async ok(m: string, p: string, b?: unknown) { const r = await this.req(m, p, b); assert.ok(r.status < 300, `${m} ${p} → ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`); return r.body; }
  state(): Promise<State> { return this.ok('GET', '/api/state'); }
}
const tx = (p: Partial<TxInput> & Pick<TxInput, 'kind' | 'amount'>): TxInput => emptyTx({ id: uuid(), date: T, ...p });
const get = (s: State, id: string) => s.docs.find(d => d.id === id) as any;
const task = (s: State, key: string) => findTask(ctx(s, T), key)!;

before(async () => {
  // Set TEST_DATABASE_URL to run the same tests on a real Postgres server.
  db = await openDb({ url: process.env.TEST_DATABASE_URL }); assert.equal((await migrate(db)).length, 1); assert.equal((await migrate(db)).length, 0, 'migrations run once');
  app = await createApp(db, { setupCode: 'code', secret: 'x'.repeat(40), today: () => T }); owner = new Client(); partner = new Client();
});
after(() => db.close());

test('first-run setup needs the code and can only happen once', async () => {
  const b = { name: 'Aiman', email: 'a@example.test', password: 'correct horse 1', partner: 'Sara' };
  assert.equal((await owner.req('GET', '/api/state')).status, 401); assert.equal((await owner.req('POST', '/api/setup', { ...b, code: 'nope' })).status, 403); assert.equal((await owner.req('POST', '/api/setup', { ...b, code: 'code', password: 'short' })).status, 400);
  await owner.ok('POST', '/api/setup', { ...b, code: 'code' }); assert.equal((await new Client().req('POST', '/api/setup', { ...b, email: 'z@example.test', code: 'code' })).status, 409);
  const s = await owner.state(); assert.equal(s.members.length, 2); assert.equal(s.members.find(m => m.role === 'partner')!.linked, false, 'the partner profile has no access'); assert.equal((await new Client().req('POST', '/api/auth/sign-up/email', b)).status, 401, 'public sign-up is closed');
});
test('requests from another site are refused and secrets are not cached', async () => {
  assert.equal((await owner.req('POST', '/api/mark', { key: 'x', on: true }, { origin: 'http://evil.test' })).status, 403); const r = await owner.req('GET', '/api/state'); assert.equal(r.headers.get('cache-control'), 'no-store'); assert.match(r.headers.get('content-security-policy')!, /default-src 'self'/);
});
test('private setup: preview, import, repeat and conflicts', async () => {
  const file = demoSetup(T); const p = await owner.ok('POST', '/api/import/setup/preview', { file }); assert.equal(p.errors.length, 0); assert.ok(p.rows.every((r: any) => r.status === 'new')); assert.equal((await owner.state()).docs.some(d => d.type === 'account'), false, 'preview saves nothing');
  assert.ok((await owner.ok('POST', '/api/import/setup', { file })).added > 30); const s = await owner.state(); assert.equal(s.txs.length, 0, 'setup never invents transactions'); assert.equal((await owner.ok('POST', '/api/import/setup', { file })).added, 0); assert.equal((await owner.state()).docs.length, s.docs.length);
  const f2 = structuredClone(file); (f2.docs.find(d => d.id === 'd-mobile')!.data as any).revisions[0].amount = 9900; const q = await owner.ok('POST', '/api/import/setup/preview', { file: f2 }); assert.deepEqual(q.rows.filter((r: any) => r.status === 'conflict').map((r: any) => r.doc.id), ['d-mobile']); await owner.ok('POST', '/api/import/setup', { file: f2 }); assert.equal(get(await owner.state(), 'd-mobile').data.revisions[0].amount, 8800, 'a conflict keeps the app value unless chosen');
  assert.equal((await owner.req('POST', '/api/import/setup', { file: { format: 'x' } })).status, 400);
});
test('invitation: manual, single use, and the partner sees the same records', async () => {
  const a = await owner.ok('POST', '/api/invite'); const b = await owner.ok('POST', '/api/invite'); const who = { name: 'Sara', email: 's@example.test', password: 'another long one' };
  assert.equal((await partner.req('POST', '/api/invite/accept', { ...who, token: a.token })).status, 404, 'a new link replaces the old one'); assert.equal((await partner.ok('POST', '/api/invite/check', { token: b.token })).name, 'Sara'); await partner.ok('POST', '/api/invite/accept', { ...who, token: b.token });
  assert.equal((await new Client().req('POST', '/api/invite/accept', { ...who, email: 'q@example.test', token: b.token })).status, 404); assert.equal((await partner.state()).docs.length, (await owner.state()).docs.length);
  for (const [m, p, body] of [['POST', '/api/invite', {}], ['POST', '/api/import/setup/preview', { file: {} }], ['POST', '/api/backup', { password: '' }], ['POST', '/api/restore', {}], ['DELETE', '/api/partner', undefined]] as const) assert.equal((await partner.req(m, p, body)).status, 403, p);
});
test('payment: retry is safe, double payment is stopped, ticks are single', async () => {
  const key = 'c:d-elec:2030-03'; const t = tx({ kind: 'expense', amount: 18000, accountId: 'd-bank-o', taskKey: key, categoryId: 'utilities' }); await owner.ok('POST', '/api/tx', { txs: [t], mark: true }); assert.equal((await owner.ok('POST', '/api/tx', { txs: [t], mark: true })).saved, 0);
  let s = await owner.state(); assert.equal(s.txs.length, 1); assert.equal(task(s, key).status, 'done'); const again = await owner.req('POST', '/api/tx', { txs: [{ ...t, id: uuid() }] }); assert.equal(again.status, 409); assert.equal(again.body.code, 'already_recorded');
  await owner.ok('POST', '/api/mark', { key, on: true }); await owner.ok('POST', '/api/mark', { key, on: true }); s = await owner.state(); assert.equal(s.marks.filter(m => m.key === key).length, 1); await owner.ok('POST', '/api/mark', { key, on: false }); s = await owner.state(); assert.equal(s.txs.length, 1, 'removing a tick keeps the payment'); assert.equal(task(s, key).status, 'awaiting_mark'); assert.equal((await partner.req('POST', '/api/mark', { key, on: true })).status, 403);
});
test('two people paying the same bill at the same moment create one payment', async () => {
  const key = 'c:d-rent:2030-03'; const mk = () => ({ txs: [tx({ kind: 'expense', amount: 240000, accountId: 'd-bank-o', taskKey: key })], mark: true }); const r = await Promise.all([owner.req('POST', '/api/tx', mk()), partner.req('POST', '/api/tx', mk())]); assert.deepEqual(r.map(x => x.status).sort(), [200, 409]);
  const s = await owner.state(); assert.equal(s.txs.filter(t => t.taskKey === key).length, 1); await Promise.all([owner.ok('POST', '/api/mark', { key, on: true }), partner.ok('POST', '/api/mark', { key, on: true })]); assert.equal(task(await owner.state(), key).status, 'done');
});
test('two people editing the same bill: the second one is told', async () => {
  const d = get(await owner.state(), 'd-water'); const edit = (amount: number) => ({ type: 'commitment', id: d.id, version: d.version, data: { ...d.data, revisions: [{ from: '2030-03', amount }] } }); const r = await Promise.all([owner.req('PUT', '/api/doc', edit(2100)), partner.req('PUT', '/api/doc', edit(2200))]); assert.deepEqual(r.map(x => x.status).sort(), [200, 409]); assert.equal(get(await owner.state(), 'd-water').version, d.version + 1);
  const v = { key: 'c:d-net:2030-03', version: 0, patch: { amount: 12500, due: null, note: '', waived: null } }; const q = await Promise.all([owner.req('PUT', '/api/task', v), partner.req('PUT', '/api/task', { ...v, patch: { ...v.patch, amount: 13000 } })]); assert.equal(q.filter(x => x.status === 200).length, 1);
});
test('partial card payment stays open until the bank credits it', async () => {
  const key = 's:d-c3-s1'; const a = tx({ kind: 'card_payment', amount: 2000, accountId: 'd-bank-o', cardId: 'd-c3', taskKey: key, creditedOn: T }), b = tx({ kind: 'card_payment', amount: 2500, accountId: 'd-bank-o', cardId: 'd-c3', taskKey: key }); await owner.ok('POST', '/api/tx', { txs: [a], mark: true }); assert.equal(task(await owner.state(), key).status, 'partial'); await owner.ok('POST', '/api/tx', { txs: [b] }); const s = await owner.state(); assert.equal(task(s, key).status, 'awaiting_credit');
  await partner.ok('PUT', '/api/tx', { tx: { ...b, creditedOn: T }, version: 1 }); assert.equal(task(await owner.state(), key).status, 'done');
  assert.equal((await owner.req('POST', '/api/tx', { txs: [tx({ kind: 'expense', amount: 4500, accountId: 'd-bank-o', taskKey: 's:d-c2-s1' })] })).status, 400, 'a card minimum cannot be saved as spending');
});
test('salary after a payroll deduction is one income and one loan payment', async () => {
  const r = [tx({ kind: 'income', amount: 350000, accountId: 'd-bank-p', incomeId: 'd-sal-p', taskKey: 'i:d-sal-p:2030-03' }), tx({ kind: 'expense', amount: 48000, accountId: 'd-bank-p', taskKey: 'c:d-car-p:2030-03' })]; const s0 = await partner.state(); const acc = get(s0, 'd-bank-p'); await partner.ok('POST', '/api/balances', { items: [{ id: acc.id, version: acc.version, balance: 81000 }] }); const was = accountBalance(await partner.state(), 'd-bank-p'); assert.equal(was, 81000); await partner.ok('POST', '/api/tx', { txs: r, mark: true }); const s = await partner.state(); assert.equal(accountBalance(s, 'd-bank-p') - was, 302000); assert.equal(task(s, 'c:d-car-p:2030-03').status, 'done'); assert.equal((await owner.req('POST', '/api/tx', { txs: [tx({ kind: 'income', amount: 1, accountId: 'd-bank-p', incomeId: 'd-sal-p', taskKey: 'i:d-sal-p:2030-03' })] })).status, 409);
});
test('rules on transactions', async () => {
  const bad = async (t: any, st = 400) => assert.equal((await owner.req('POST', '/api/tx', { txs: [t] })).status, st, JSON.stringify(t)); await bad(tx({ kind: 'expense', amount: 0, accountId: 'd-bank-o' })); await bad(tx({ kind: 'expense', amount: 1.5, accountId: 'd-bank-o' })); await bad(tx({ kind: 'expense', amount: 5 })); await bad(tx({ kind: 'expense', amount: 5, accountId: 'd-save' })); await bad(tx({ kind: 'expense', amount: 5, accountId: 'd-c1' })); await bad(tx({ kind: 'expense', amount: 5, accountId: 'nope' })); await bad({ ...tx({ kind: 'expense', amount: 5, accountId: 'd-bank-o' }), date: '2030-02-30' }); await bad({ ...tx({ kind: 'expense', amount: 5, accountId: 'd-bank-o' }), date: '2030-03-11' }); await bad(tx({ kind: 'transfer', amount: 5, accountId: 'd-bank-o', toAccountId: 'd-bank-o' }));
});
test('simulation confirm, history and undo', async () => {
  const before = get(await owner.state(), 'd-mobile'); const changes = [{ type: 'commitment', id: 'd-mobile', from: '2030-04', amount: 5800 }]; assert.equal((await owner.req('POST', '/api/changes', { changes, versions: { 'd-mobile': 99 } })).status, 409); const r = await owner.ok('POST', '/api/changes', { changes, versions: { 'd-mobile': before.version } }); assert.equal(get(await owner.state(), 'd-mobile').data.revisions.length, 2); await owner.ok('POST', `/api/history/${r.historyId}/undo`); assert.deepEqual(get(await owner.state(), 'd-mobile').data, before.data); assert.equal((await owner.req('POST', `/api/history/${r.historyId}/undo`)).status, 409);
  const r2 = await owner.ok('POST', '/api/changes', { changes, versions: { 'd-mobile': get(await owner.state(), 'd-mobile').version } }); const d = get(await owner.state(), 'd-mobile'); await partner.ok('PUT', '/api/doc', { type: 'commitment', id: d.id, version: d.version, data: { ...d.data, note: 'edited' } }); assert.equal((await owner.req('POST', `/api/history/${r2.historyId}/undo`)).status, 409, 'undo never overwrites a later edit');
});
test('bank CSV: preview, matching, repeat import and cancel', async () => {
  const text = 'Date,Description,Debit,Credit,Balance\n09/03/2030,"NASI LEMAK, STALL 5",12.50,,1000.00\n09/03/2030,"NASI LEMAK, STALL 5",12.50,,987.50\n10/03/2030,E-WALLET RELOAD,50.00,,937.50\n10/03/2030,ELECTRICITY BILL,180.00,,757.50\n10/03/2030,PAY RED CARD,25.00,,700.00\n'; const b = { text, name: 'bank.csv', accountId: 'd-bank-o', cardId: null }; const n = (await owner.state()).txs.length;
  const p = await owner.ok('POST', '/api/import/csv/preview', b); assert.deepEqual(p.rows.map((r: any) => r.action), ['add', 'add', 'add', 'link', 'link']); assert.equal(p.rows[2].tx.kind, 'transfer'); assert.equal(p.rows[0].tx.categoryId, 'makan'); assert.ok(p.warnings.some((w: string) => /full months/.test(w))); assert.ok(p.warnings.some((w: string) => /running balance/.test(w))); assert.equal((await owner.state()).txs.length, n);
  const rows = p.rows.map((r: any) => ({ hash: r.line.hash, action: r.action, tx: r.tx, txId: r.match?.txId ?? null })); const [x, y] = await Promise.all([owner.req('POST', '/api/import/csv', { name: 'bank.csv', rows }), partner.req('POST', '/api/import/csv', { name: 'bank.csv', rows })]); assert.equal(x.status, 200); assert.equal(y.status, 200); assert.equal(x.body.added + y.body.added, 3); assert.equal((await owner.state()).txs.length, n + 3);
  assert.ok((await owner.ok('POST', '/api/import/csv/preview', b)).rows.every((r: any) => r.action === 'skip'));
  // The same meal seen from the e-wallet side is one purchase.
  const w = await owner.ok('POST', '/api/import/csv/preview', { text: 'Tarikh,Butiran,Jenis,Amaun\n9/3/2030,Nasi lemak stall 5,Payment,12.50\n10/3/2030,Reload from bank,Reload,50.00\n10/3/2030,Tea,Payment,3.00', name: 'w.csv', accountId: 'd-wallet', cardId: null }); assert.deepEqual(w.rows.map((r: any) => r.action), ['skip', 'link', 'add']);
  for (const i of (await owner.ok('GET', '/api/imports')).filter((i: any) => i.kind === 'csv' && !i.cancelled)) await owner.ok('POST', `/api/imports/${i.id}/cancel`); const s = await owner.state(); assert.equal(s.txs.length, n); assert.equal(s.txs.filter(t => t.taskKey === 'c:d-elec:2030-03').length, 1, 'cancelling keeps records that were only matched'); assert.equal((await owner.ok('POST', '/api/import/csv/preview', b)).rows[0].action, 'add');
});
test('plan workbook: budget and cards are read, logs and summaries are not', async () => {
  const c = (v: any) => (v === null ? null : { value: v, type: typeof v === 'number' ? Number : v instanceof Date ? Date : String, ...(v instanceof Date ? { format: 'dd/mm/yyyy' } : {}) }); const D = (d: string) => new Date(`${d}T00:00:00Z`); const tab = (sheet: string, rows: any[][]) => ({ sheet, data: rows.map(r => r.map(c)) });
  const st = await owner.state(); const com = st.docs.find(d => d.id === 'd-mobile')! as any; const who = st.members.find(m => m.id === com.data.owner)?.name ?? 'Bersama'; const amount = com.data.revisions.at(-1).amount / 100;
  const buf = await (writeXlsx as any)([
    tab('Bajet', [[null, 'Perkara', 'Pembayar', 'Rujukan', 'Sasaran'], [null, 'Telefon bimbit', who, amount, 10], [null, 'Kelas renang', 'Sara', 77, 0], [null, 'Had belanja', 'Bersama', 900, 900], [null, 'Jumlah', null, 977, 900], [null, 'Hartanah', 'Pembayar', 'Progresif', 'Penuh'], [null, 'Rumah', 'Sara', 300, 900]]),
    tab('Kad', [[null, 'Kad', 'Pemilik', 'Penyata', 'Baki bil', 'Minimum', 'Tarikh akhir'], [null, 'Blue card', 'Aiman', D('2030-03-20'), 6500, 1100, D('2030-04-08')], [null, null, null, null, null, null, null], [null, 'Blue card', 'Aiman', null, 6100, 10, D('2030-05-08')]]),
    tab('Mac', [[null, 'Catatan / Mac 2030'], [null, 'Hari', 'Dapur', 'Minyak', 'Makan luar', 'Penghantaran'], [null, D('2030-03-01'), 90, 70, 300, 100]]),
    tab('Butiran', [[null, 'Transaksi Mac 2030'], [null, 'Kategori', 'Tarikh', 'Akaun', 'Sumber', 'Kedai', null, 'Mac'], [null, 'Makan', D('2030-03-02'), 'Sara', 'Bank akaun', 'Kedai A', null, 37]]),
  ]).toBuffer(); const p = await owner.ok('POST', '/api/import/xlsx/preview', { data: buf.toString('base64'), name: 'plan.xlsx' });
  assert.deepEqual(p.groups.map((g: any) => [g.name, g.action, g.match?.id ?? null, g.months[0].amount]), [['Telefon bimbit', 'ignore', 'd-mobile', amount * 100], ['Kelas renang', 'ignore', null, 7700]]); assert.equal(p.groups[1].owner, st.members.find(m => m.name === 'Sara')!.id);
  assert.deepEqual(p.cards.map((k: any) => [k.cardId, k.balance, k.minimum, k.due]), [['d-c1', 650000, 110000, '2030-04-08']]); assert.deepEqual(p.unread, ['Mac', 'Butiran']);
});
test('monthly checklist wording: cards, set-asides and combined rows never become new bills', async () => {
  const c = (v: any) => (v === null ? null : { value: v, type: typeof v === 'number' ? Number : typeof v === 'boolean' ? Boolean : v instanceof Date ? Date : String, ...(v instanceof Date ? { format: 'dd/mm/yyyy' } : {}) }); const due = (d: number) => new Date(Date.UTC(2030, 3, d));
  const A = (d: string, e: string, f: number | null, g: Date | null = null) => [null, false, null, d, e, f, g].map(c), B = (d: string, e: string, f: number | null, g: Date | null = null) => [null, null, false, d, e, f, g].map(c), AB = (d: string, e: string, f: number | null) => [null, false, false, d, e, f, null].map(c);
  const rows = [[null, 'April 2030'].map(c), [null, 'Aiman', 'Sara', 'Hari', 'Tindakan', 'RM', 'Akhir bil', 'RM sebenar', 'Nota'].map(c), [null, '0 / 9', '0 / 9', 'Jumlah', '0 / 18 tanda selesai', 'Tanda selepas bank sahkan'].map(c),
    A('1 hb', 'Sahkan gaji asas', 4000), AB('1 hb', 'Sediakan dua kad awal', 1750), A('1 hb', 'Bayar Blue card · akhir 8 Apr', 1000, due(8)), B('1 hb', 'Bayar Green card · akhir 24 Apr', 750, due(24)), A('1 hb', 'Bayar Red card ikut bil', 45), AB('1 hb', 'Bahagi had belanja', 1800),
    A('6 hb', 'Semak atau bayar Electricity', 190), A('6 hb', 'Semak atau bayar bil air', 20), A('7 hb', 'Semak atau bayar bil gas', 33), A('17 hb', 'Audit caj aplikasi', 84), A('17 hb', 'Semak baki akaun', 500), B('4 hb', 'Semak simpanan anak', 150), AB('15 hb', 'Asingkan baki untuk kad', 1600)];
  const other = [[null, 'Mac 2030'].map(c), [null, 'Semua cukup?', false, false, false].map(c)];
  const buf = await (writeXlsx as any)([{ data: rows, sheet: 'Apr 30' }, { data: other, sheet: 'Pelan' }]).toBuffer(); const p = await owner.ok('POST', '/api/import/xlsx/preview', { data: buf.toString('base64'), name: 'm.xlsx' });
  assert.deepEqual(p.groups.map((g: any) => [g.name, g.action, g.match?.id ?? null, g.conflicts.length]), [['Electricity', 'ignore', 'd-elec', 1], ['Air', 'ignore', 'd-water', 1], ['Gas', 'ignore', null, 0], ['Aplikasi', 'ignore', null, 0], ['Simpanan anak', 'ignore', 'd-goal', 0]]);
  assert.match(p.groups[3].why, /3 bills: Cloud storage, Music, Streaming/); assert.deepEqual(p.cards.map((k: any) => [k.cardId, k.minimum, k.due, k.action]), [['d-c1', 100000, '2030-04-08', 'ignore'], ['d-c2', 75000, '2030-04-24', 'ignore']]);
  assert.ok(['Sediakan dua kad awal', 'Bahagi had belanja', 'Asingkan baki untuk kad', 'Bayar Red card ikut bil', 'Semak baki akaun', 'Sahkan gaji asas'].every(t => p.ignored.some((i: any) => i.text === t))); assert.deepEqual(p.unread, ['Pelan']);
});
test('checklist spreadsheet: totals, limits and reminders are not bills', async () => {
  const c = (value: any, type?: any) => (value === null ? null : { value, type: type ?? (typeof value === 'number' ? Number : typeof value === 'boolean' ? Boolean : value instanceof Date ? Date : String), ...(value instanceof Date ? { format: 'dd/mm/yyyy' } : {}) }); const row = (b: any, cc: any, d: any, e: any, f: any, g: any, h: any, i: any) => [null, b, cc, d, e, f, g, h, i].map(x => c(x as any));
  const sheet = [row('A', 'S', 'Hari', 'Tugas', 'Amaun', 'Tarikh akhir', 'Sebenar', 'Nota'), row(true, false, 3, 'Piano lessons', 200, new Date('2030-03-06T00:00:00Z'), 210, 'paid'), row(false, false, 8, 'Mobile plan', 95, null, null, ''), row(false, false, 15, 'Gaji bibik', 900, null, null, ''), row(false, false, null, 'JUMLAH', 1195, null, null, ''), row(false, false, null, 'Had belanja', 2000, null, null, ''), row(false, false, 1, 'Semak baki akaun', 500, null, null, '')];
  const cards = [['Pemilik', 'Bank', 'Baki bil', 'Minimum', 'Tarikh akhir'].map(x => c(x)), [c('Aiman'), c('Blue card'), c(6500), c(1100), c(new Date('2030-04-08T00:00:00Z'))], [c('Jumlah'), c(''), c(6500), c(1100), null]];
  const buf = await (writeXlsx as any)([{ data: sheet, sheet: 'Mac 2030' }, { data: cards, sheet: 'Pelan kad' }]).toBuffer(); const p = await owner.ok('POST', '/api/import/xlsx/preview', { data: buf.toString('base64'), name: 'c.xlsx' });
  assert.deepEqual(p.groups.map((g: any) => [g.name, g.action, g.conflicts.length]), [['Piano lessons', 'ignore', 0], ['Mobile plan', 'ignore', 1], ['Gaji bibik', 'ignore', 0]]); assert.equal(p.ignored.length, 3); assert.equal(p.groups[0].months[0].actual, 21000); assert.deepEqual([p.cards.length, p.cards[0].cardId, p.cards[0].due], [1, 'd-c1', '2030-04-08']);
  const g = p.groups[0]; const body = { name: 'c.xlsx', hash: p.hash, payAccount: 'd-bank-o', tasks: [{ name: g.name, action: 'create', id: null, owner: owner && (await owner.state()).me, months: g.months }], cards: p.cards.map((k: any) => ({ cardId: k.cardId, due: k.due, asOf: k.asOf, balance: k.balance, minimum: k.minimum })) }; const r = await owner.ok('POST', '/api/import/xlsx', body); assert.equal(r.paid, 1); assert.equal((await owner.req('POST', '/api/import/xlsx', body)).status, 409, 'the same file cannot create the bill twice');
  const id = (await owner.ok('GET', '/api/imports'))[0].id; assert.deepEqual((await owner.ok('POST', `/api/imports/${id}/cancel`)).kept, []); assert.equal((await owner.state()).docs.some(d => d.id.startsWith('x-')), false); assert.equal((await owner.req('POST', '/api/import/xlsx/preview', { data: Buffer.from('hello').toString('base64'), name: 'x' })).status, 400);
});
test('row level security isolates households inside the database', async () => {
  const { uid } = await db.admin(async q => { const uid = 'outsider'; await q(`INSERT INTO "user"(id, name, email) VALUES ($1,'Out','o@example.test')`, [uid]); const [h] = await q(`INSERT INTO household(name) VALUES ('Other') RETURNING id`); await q(`INSERT INTO member(household_id, user_id, name, role) VALUES ($1,$2,'Out','owner')`, [h.id, uid]); await q(`INSERT INTO doc(household_id, id, type, data) VALUES ($1,'secret','category','{}')`, [h.id]); return { uid }; });
  const s = await owner.state(); const hh = s.household.id; await db.asUser(uid, async q => { for (const t of ['doc', 'tx', 'task_mark', 'history', 'import_batch', 'bank_line', 'invitation', 'push_sub']) assert.equal((await q(`SELECT count(*)::int n FROM ${t} WHERE household_id = $1`, [hh]))[0].n, 0, t); assert.equal((await q('SELECT count(*)::int n FROM household'))[0].n, 1); assert.equal((await q(`UPDATE doc SET deleted = true WHERE household_id = $1 RETURNING id`, [hh])).length, 0); });
  await assert.rejects(db.asUser(uid, q => q(`INSERT INTO doc(household_id, id, type, data) VALUES ($1,'x','category','{}')`, [hh])), /row-level security/); for (const t of ['"user"', '"session"', '"account"', 'app_secret']) await assert.rejects(db.asUser(uid, q => q(`SELECT * FROM ${t}`)), /permission denied/, t); await assert.rejects(db.asUser(uid, q => q(`UPDATE member SET user_id = 'x'`)), /permission denied/);
  await db.asUser('nobody', async q => assert.equal((await q('SELECT count(*)::int n FROM doc'))[0].n, 0)); assert.equal(s.docs.some(d => d.id === 'secret'), false); await db.admin(q => q(`DELETE FROM household WHERE name = 'Other'`));
});
test('backup and restore, plain and password protected', async () => {
  const s = await owner.state(); const key = (x: State) => JSON.stringify([x.docs.map(d => [d.id, d.data]), x.txs.map(t => [t.id, t.amount, t.createdAt, t.taskKey]), x.marks.length, x.states.map(v => [v.key, v.amount])]); const plain = await owner.ok('POST', '/api/backup', { password: '' }); const sealed = await owner.ok('POST', '/api/backup', { password: 'long password' }); assert.ok(!JSON.stringify(sealed).includes('Rent'));
  await owner.ok('POST', '/api/tx', { txs: [tx({ kind: 'expense', amount: 999, accountId: 'd-bank-o', categoryId: 'dapur' })] }); assert.equal((await owner.req('POST', '/api/restore/preview', { file: sealed, password: 'wrong password' })).status, 400); const p = await owner.ok('POST', '/api/restore/preview', { file: sealed, password: 'long password' }); assert.equal(p.current.transactions - p.backup.transactions, 1); await owner.ok('POST', '/api/restore', { file: sealed, password: 'long password' }); assert.equal(key(await owner.state()), key(s));
  const broken = structuredClone(plain); broken.txs[0].amount = -5; assert.equal((await owner.req('POST', '/api/restore', { file: broken, password: '' })).status, 400); assert.equal(key(await owner.state()), key(s), 'a bad file changes nothing'); const csv = await owner.ok('GET', '/api/export.csv'); assert.match(csv, /Date,Type,Amount/); assert.match(csv, /2400\.00/);
});
test('device reminders are opt-in, once a day, with amounts hidden by default', async () => {
  assert.equal(validEndpoint('https://web.push.apple.com/abc'), true); assert.equal(validEndpoint('http://169.254.169.254/'), false); assert.equal(validEndpoint('https://push.apple.com.evil.test/'), false); const sent: string[] = []; const at = new Date('2030-03-21T02:00:00Z'); const go = () => runReminders(db, 'https://x.test', at, async (_s, p) => { sent.push(p); }); await go(); assert.equal(sent.length, 0);
  await owner.ok('POST', '/api/push', { endpoint: 'https://web.push.apple.com/abc', keys: { p256dh: 'a', auth: 'b' } }); await go(); await go(); assert.equal(sent.length, 1); assert.doesNotMatch(sent[0], /RM|\d\.\d\d/); assert.match(message([{ title: 'Rent', when: 'Today', amount: 100 }], true).body, /RM 1\.00/);
});
test('sign-in is limited, and removing the partner ends their access', async () => {
  const c = new Client(); await c.ok('POST', '/api/auth/sign-in/email', { email: 's@example.test', password: 'another long one' }); await c.state(); await owner.ok('DELETE', '/api/partner'); assert.equal((await c.req('GET', '/api/state')).status, 401); assert.equal((await owner.state()).members.find(m => m.role === 'partner')!.linked, false);
  for (let i = 0; i < 8; i++) assert.equal((await c.req('POST', '/api/auth/sign-in/email', { email: 'a@example.test', password: 'wrong' })).status, 401); assert.equal((await c.req('POST', '/api/auth/sign-in/email', { email: 'a@example.test', password: 'correct horse 1' })).status, 429);
});
export type { Doc };
