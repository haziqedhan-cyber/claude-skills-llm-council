import type { State, TxInput } from '../shared/schema.ts';

export class ApiError extends Error { code: string; status: number; extra: any; constructor(status: number, code: string, message: string, extra?: unknown) { super(message); this.status = status; this.code = code; this.extra = extra; } }
export const isOffline = (e: unknown) => e instanceof ApiError && e.code === 'offline';

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  let r: Response;
  try { r = await fetch(path, { method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin', signal: AbortSignal.timeout(30_000) }); }
  catch { throw new ApiError(0, 'offline', 'No connection. Nothing was saved, and what you typed is still here.'); }
  if (r.status === 204) return null as T;
  const type = r.headers.get('content-type') ?? ''; const data = type.includes('json') ? await r.json().catch(() => null) : await r.text();
  if (!r.ok) throw new ApiError(r.status, data?.code ?? 'server', data?.message ?? 'Something went wrong. Nothing was saved.', data?.extra);
  return data as T;
}
/* Everyday spending can be saved without a connection. Each entry has its own id, so sending it twice is harmless. */
export interface Queued { txs: TxInput[]; error?: string }
const Q = 'dk.queue', COPY = 'dk.copy', KEEP = 'dk.keep';
const get = <T,>(k: string, d: T): T => { try { return JSON.parse(localStorage.getItem(k) ?? '') as T; } catch { return d; } };
const put = (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked */ } };
export const queue = { all: () => get<Queued[]>(Q, []), set: (q: Queued[]) => put(Q, q), add: (q: Queued) => put(Q, [...get<Queued[]>(Q, []), q]) };
export const copy = {
  keep: () => get(KEEP, false), setKeep: (v: boolean) => { put(KEEP, v); if (!v) localStorage.removeItem(COPY); },
  save: (s: State) => { if (get(KEEP, false)) put(COPY, s); }, load: () => (get(KEEP, false) ? get<State | null>(COPY, null) : null),
  wipe: () => { [Q, COPY, KEEP].forEach(k => localStorage.removeItem(k)); },
};
export const prefs = { get: (k: string) => localStorage.getItem('dk.p.' + k), set: (k: string, v: string) => { try { localStorage.setItem('dk.p.' + k, v); } catch { /* ignore */ } } };
/** crypto.randomUUID needs https, but home use may be plain http on the local network. */
export function newId(): string { const b = crypto.getRandomValues(new Uint8Array(16)); b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128; const h = [...b].map(x => x.toString(16).padStart(2, '0')).join(''); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; }
export async function saveFile(name: string, content: string, type: string) {
  const file = new File([content], name, { type });
  if (navigator.canShare?.({ files: [file] }) && /iPhone|iPad/.test(navigator.userAgent)) { try { await navigator.share({ files: [file] }); return; } catch (e) { if ((e as Error).name === 'AbortError') return; } }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
