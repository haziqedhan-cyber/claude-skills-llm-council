import { useEffect, useId, useRef, useState, type ReactNode, type SubmitEvent } from 'react';
import { parseSen, toInput } from '../shared/money.ts';
import { useStore } from './store.tsx';

const P: Record<string, string> = {
  today: 'M4 11.5 12 5l8 6.5V20h-5.5v-5h-5v5H4z', checklist: 'M4 6.5l1.5 1.5L8 5.5M4 13l1.5 1.5L8 12M4 19.5l1.5 1.5L8 18.5M11.5 7H20M11.5 13.5H20M11.5 20H20', budget: 'M12 3a9 9 0 1 0 9 9h-9zM15.5 3.6A9 9 0 0 1 20.4 8.5h-4.9z', debt: 'M3 6.5h18v11H3zM3 10.5h18M6.5 14.5h4',
  simulate: 'M4 7h9M17 7h3M15 5v4M4 12h3M11 12h9M9 10v4M4 17h9M17 17h3M15 15v4', plus: 'M12 5v14M5 12h14', eye: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12zM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z', eyeoff: 'M4 4l16 16M9.5 5.8A9 9 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a17 17 0 0 1-3 3.7M6 7.8A16 16 0 0 0 2.5 12S6 18.5 12 18.5c1.5 0 2.8-.4 4-1',
  menu: 'M4 7h16M4 12h16M4 17h16', close: 'M6 6l12 12M18 6L6 18', left: 'M14.5 5.5 8 12l6.5 6.5', right: 'M9.5 5.5 16 12l-6.5 6.5', check: 'M5 12.500l4.5 4.500L19 7.5', alert: 'M12 4 2.8 20h18.4zM12 10v4.500M12 17.2v.1', clock: 'M12 3.500a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM12 7.500V12l3 2',
};
export const Icon = ({ n, size = 22 }: { n: string; size?: number }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={P[n]} /></svg>;
export type Tone = 'good' | 'warn' | 'bad' | 'plain';
export const Tag = ({ tone, children }: { tone: Tone; children: ReactNode }) => <span className={`tag ${tone}`}>{tone !== 'plain' && <Icon n={tone === 'good' ? 'check' : tone === 'warn' ? 'clock' : 'alert'} size={13} />}{children}</span>;
export function Btn({ children, onClick, kind = 'main', busy, disabled, type = 'button', wide }: { children: ReactNode; onClick?: () => unknown; kind?: 'main' | 'soft' | 'text' | 'danger'; busy?: boolean; disabled?: boolean; type?: 'button' | 'submit'; wide?: boolean }) {
  const [on, setOn] = useState(false); const live = useRef(true); useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  return <button type={type} className={`btn ${kind}${wide ? ' wide' : ''}`} disabled={disabled || busy || on} onClick={onClick && (async () => { const r = onClick(); if (r instanceof Promise) { setOn(true); try { await r; } finally { if (live.current) setOn(false); } } })}>{busy || on ? 'Working…' : children}</button>;
}
export function Sheet({ title, onClose, children, foot }: { title: string; onClose: () => void; children: ReactNode; foot?: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null); const tid = useId();
  useEffect(() => { const d = ref.current!; if (!d.open) d.showModal(); document.body.classList.add('locked'); return () => { d.close(); if (!document.querySelector('dialog[open]')) document.body.classList.remove('locked'); }; }, []);
  return <dialog ref={ref} className="sheet" aria-labelledby={tid} onCancel={e => { e.preventDefault(); onClose(); }} onMouseDown={e => { if (e.target === ref.current) onClose(); }}>
    <div className="sheet-in"><header><h2 id={tid}>{title}</h2><button className="icon-btn" aria-label="Close" onClick={onClose}><Icon n="close" /></button></header><div className="sheet-body">{children}</div>{foot && <footer>{foot}</footer>}</div></dialog>;
}
export function Field({ label, hint, error, children }: { label: string; hint?: ReactNode; error?: string; children: ReactNode }) { return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}{error && <small className="err" role="alert">{error}</small>}</label>; }
/** Amount box: keeps what was typed and reports sen, or null while it is not a valid amount. */
export function MoneyInput({ value, onChange, big, autoFocus, placeholder = '0.00', signed }: { value: number | null; onChange: (v: number | null) => void; big?: boolean; autoFocus?: boolean; placeholder?: string; signed?: boolean }) {
  const [t, setT] = useState(toInput(value)); const last = useRef(value);
  useEffect(() => { if (value !== last.current) { last.current = value; setT(toInput(value)); } }, [value]);
  const bad = t.trim() !== '' && (parseSen(t) === null || (!signed && parseSen(t)! < 0));
  return <span className={`money-in${big ? ' big' : ''}${bad ? ' bad' : ''}`}><b>RM</b><input inputMode={signed ? 'text' : 'decimal'} autoComplete="off" autoFocus={autoFocus} placeholder={placeholder} value={t} aria-invalid={bad} onChange={e => { const v = e.target.value; setT(v); const p = parseSen(v); const n = p !== null && (signed || p >= 0) ? p : null; last.current = n; onChange(n); }} /></span>;
}
export function Seg<T extends string>({ value, onChange, options, label }: { value: T; onChange: (v: T) => void; options: { id: T; name: string }[]; label: string }) { return <div className="seg" role="group" aria-label={label}>{options.map(o => <button type="button" key={o.id} aria-pressed={o.id === value} onClick={() => onChange(o.id)}>{o.name}</button>)}</div>; }
export const Toggle = ({ on, set, label, hint }: { on: boolean; set: (v: boolean) => void; label: string; hint?: string }) => <label className="toggle"><span>{label}{hint && <small>{hint}</small>}</span><input type="checkbox" role="switch" checked={on} onChange={e => set(e.target.checked)} /><i aria-hidden="true" /></label>;
export function Amt({ v, sign, tone }: { v: number; sign?: boolean; tone?: boolean }) { const { money } = useStore(); return <span className={`amt${tone && v < 0 ? ' neg' : ''}`}>{money(v, sign)}</span>; }
export function Lines({ lines, total }: { lines: { label: string; amount: number; note?: string }[]; total?: { label: string; amount: number } }) {
  return <dl className="lines">{lines.map((l, i) => <div key={i}><dt>{l.label}{l.note && <small>{l.note}</small>}</dt><dd><Amt v={l.amount} /></dd></div>)}{total && <div className="total"><dt>{total.label}</dt><dd><Amt v={total.amount} tone /></dd></div>}</dl>;
}
export function Meter({ part, whole, label }: { part: number; whole: number; label: string }) { const p = whole > 0 ? part / whole : part > 0 ? 1.01 : 0; const tone = p > 1 ? 'bad' : p >= 0.85 ? 'warn' : 'good'; return <div className={`meter ${tone}`} role="img" aria-label={label}><i style={{ width: `${Math.min(100, Math.max(0, p * 100))}%` }} /></div>; }
export const Card = ({ title, action, children, className = '' }: { title?: ReactNode; action?: ReactNode; children: ReactNode; className?: string }) => <section className={`card ${className}`}>{(title || action) && <header><h2>{title}</h2>{action}</header>}{children}</section>;
export const Empty = ({ title, children }: { title: string; children?: ReactNode }) => <div className="empty"><strong>{title}</strong>{children && <p>{children}</p>}</div>;
export const onSubmit = (fn: () => unknown) => (e: SubmitEvent<HTMLFormElement>) => { e.preventDefault(); void fn(); };
export const when = (iso: string) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kuala_Lumpur', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
