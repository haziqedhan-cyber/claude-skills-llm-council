import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { monthOf, todayKL, type Month } from '../shared/dates.ts';
import { ctx, type Ctx } from '../shared/engine.ts';
import { fmt } from '../shared/money.ts';
import type { State, TxInput } from '../shared/schema.ts';
import { api, ApiError, copy, isOffline, prefs, queue, type Queued } from './api.ts';

export type Tab = 'today' | 'checklist' | 'budget' | 'debt' | 'simulate';
export interface Toast { text: string; tone: 'good' | 'bad'; undo?: string; n: number }
export interface Ask { title: string; text: string; yes: string; danger?: boolean; go: () => void }
interface Store {
  s: State; c: Ctx; month: Month; setMonth(m: Month): void; tab: Tab; go(t: Tab): void; hide: boolean; setHide(v: boolean): void; offline: boolean; pending: Queued[]; dropPending(i: number): void; retryPending(): void;
  refresh(): Promise<void>; act<T>(fn: () => Promise<T>, done?: string): Promise<T | null>; say(text: string, tone?: 'good' | 'bad'): void; toast: Toast | null; clearToast(): void; ask: Ask | null; setAsk(a: Ask | null): void;
  saveTx(txs: TxInput[], o?: { mark?: boolean; markNote?: string; done?: string; onSaved?: () => void }): Promise<boolean>;
  open: Sheet | null; setOpen(s: Sheet | null): void; signOut(): void; email: string; money(n: number, sign?: boolean): string; mask(t: string): string;
}
export type Sheet = { type: 'add'; date?: string } | { type: 'task'; key: string } | { type: 'more'; page?: string } | { type: 'statement'; cardId: string } | { type: 'editTx'; id: string } | { type: 'lines'; title: string; intro?: string; lines: { label: string; amount: number; note?: string }[]; total: { label: string; amount: number }; extra?: ReactNode };
const Ctx0 = createContext<Store>(null!); export const useStore = () => useContext(Ctx0);
let toastN = 0;

export function StoreProvider({ first, email, onSignedOut, children }: { first: State; email: string; onSignedOut: () => void; children: ReactNode }) {
  const [s, setS] = useState(first); const [today, setToday] = useState(() => todayKL()); const [month, setMonth] = useState<Month>(() => monthOf(todayKL())); const [tab, setTab] = useState<Tab>('today');
  const [hide, setHide0] = useState(prefs.get('hide') === '1'); const [offline, setOffline] = useState(false); const [toast, setToast] = useState<Toast | null>(null); const [ask, setAsk] = useState<Ask | null>(null); const [open, setOpen] = useState<Sheet | null>(null); const [pending, setPending] = useState(queue.all);
  const rev = useRef(first.rev); const sending = useRef(false);
  const say = useCallback((text: string, tone: 'good' | 'bad' = 'good', undo?: string) => setToast({ text, tone, undo, n: ++toastN }), []);
  const load = useCallback(async () => { const n = await api<State | null>('GET', `/api/state?rev=${rev.current}`); setOffline(false); if (n) { rev.current = n.rev; setS(n); copy.save(n); } }, []);
  const refresh = useCallback(async () => {
    setToday(todayKL()); try { await load(); } catch (e) { if (isOffline(e)) setOffline(true); else if (e instanceof ApiError && e.status === 401) onSignedOut(); }
  }, [load, onSignedOut]);
  const flush = useCallback(async () => {
    if (sending.current || !queue.all().some(q => !q.error)) return; sending.current = true;
    try { for (const q of queue.all()) { if (q.error) continue; const drop = (r?: Queued) => queue.set(queue.all().flatMap(x => (x.txs[0].id === q.txs[0].id ? (r ? [r] : []) : [x])));
      try { await api('POST', '/api/tx', { txs: q.txs }); drop(); } catch (e) { if (isOffline(e)) break; drop({ ...q, error: (e as Error).message }); } } }
    finally { sending.current = false; setPending(queue.all()); await refresh(); }
  }, [refresh]);
  useEffect(() => {
    const wake = () => { if (document.visibilityState === 'visible') { void refresh(); void flush(); } }; const off = () => setOffline(true);
    const t = setInterval(wake, 20_000); document.addEventListener('visibilitychange', wake); window.addEventListener('online', wake); window.addEventListener('offline', off); wake();
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', wake); window.removeEventListener('online', wake); window.removeEventListener('offline', off); };
  }, [refresh, flush]);
  const act = useCallback(async <T,>(fn: () => Promise<T>, done?: string): Promise<T | null> => {
    try { const r = await fn(); await refresh(); if (done) say(done, 'good', (r as any)?.historyId ?? undefined); return r; }
    catch (e) { if (isOffline(e)) setOffline(true); else await refresh(); say((e as Error).message, 'bad'); return null; }
  }, [refresh, say]);
  const saveTx: Store['saveTx'] = useCallback(async (txs, o = {}) => {
    const send = (force: boolean) => api('POST', '/api/tx', { txs, mark: !!o.mark, markNote: o.markNote ?? '', force }); const ok = async (r: any) => { await refresh(); say(o.done ?? 'Saved', 'good', r?.historyId ?? undefined); o.onSaved?.(); return true; };
    try { return await ok(await send(false)); }
    catch (e) {
      if (isOffline(e)) { setOffline(true); if (txs.every(t => !t.taskKey)) { queue.add({ txs }); setPending(queue.all()); say('Saved on this phone. It will be sent when you are back online.'); o.onSaved?.(); return true; } say((e as Error).message, 'bad'); return false; }
      if (e instanceof ApiError && ['already_recorded', 'more_than_bill'].includes(e.code)) { await refresh(); setAsk({ title: e.code === 'already_recorded' ? 'Already recorded' : 'More than the bill', text: e.message, yes: 'Save anyway', go: () => { void send(true).then(ok).catch(x => say(x.message, 'bad')); } }); return false; }
      await refresh(); say((e as Error).message, 'bad'); return false;
    }
  }, [refresh, say]);
  const c = useMemo(() => ctx(s, today), [s, today]);
  const value: Store = {
    s, c, month, setMonth, tab, go: t => { setTab(t); setOpen(null); window.scrollTo(0, 0); }, hide, setHide: v => { setHide0(v); prefs.set('hide', v ? '1' : '0'); }, offline, pending,
    dropPending: i => { queue.set(queue.all().filter((_, k) => k !== i)); setPending(queue.all()); }, retryPending: () => { queue.set(queue.all().map(({ txs }) => ({ txs }))); setPending(queue.all()); void flush(); },
    refresh, act, say, toast, clearToast: () => setToast(null), ask, setAsk, saveTx, open, setOpen, email, money: (n, sign) => fmt(n, { hide, sign }), mask: t => (hide ? t.replace(/−?RM [\d,.]*\d/g, 'RM ••••') : t),
    signOut: () => { void api('POST', '/api/auth/sign-out', {}).then(() => { copy.wipe(); onSignedOut(); }).catch(e => say(isOffline(e) ? 'Connect to the internet to sign out.' : e.message, 'bad')); },
  };
  return <Ctx0.Provider value={value}>{children}</Ctx0.Provider>;
}
