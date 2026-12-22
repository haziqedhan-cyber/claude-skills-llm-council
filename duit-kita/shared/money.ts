/** All money is integer sen. Never use floating point ringgit in calculations. */
export type Sen = number;

const nf = new Intl.NumberFormat('en-MY', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function fmt(sen: Sen, opts: { sign?: boolean; hide?: boolean } = {}): string {
  if (opts.hide) return 'RM ••••';
  const s = sen < 0 ? '−' : opts.sign && sen > 0 ? '+' : '';
  return `${s}RM ${nf.format(Math.abs(sen) / 100)}`;
}

/** Parse "1,234.50", "RM 12", "(12.00)", "-3.5". Returns null when it is not a clean amount. */
export function parseSen(input: unknown): Sen | null {
  if (typeof input === 'number') return Number.isFinite(input) ? Math.round(input * 100 + (input < 0 ? -1e-6 : 1e-6)) : null;
  if (typeof input !== 'string') return null;
  let s = input.replace(/\u2212/g, '-').replace(/myr|rm/gi, '').replace(/[\s,]/g, '');
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (/(DR|CR)$/i.test(s)) { if (/DR$/i.test(s)) neg = true; s = s.slice(0, -2); }
  const m = /^([+-]?)(\d*)(?:\.(\d{0,2}))?0*$/.exec(s);
  if (!m || (m[2] === '' && !m[3])) return null;
  const v = Number(m[2] || '0') * 100 + Number((m[3] ?? '').padEnd(2, '0') || '0');
  if (!Number.isSafeInteger(v)) return null;
  return (neg || m[1] === '-') && v !== 0 ? -v : v;
}

export const toInput = (sen: Sen | null | undefined) => (sen == null ? '' : (sen / 100).toFixed(2));

/** Split a total into n parts that add back exactly. */
export function spread(total: Sen, n: number): Sen[] {
  if (n <= 0) return [];
  const base = Math.trunc(total / n);
  let rest = total - base * n;
  return Array.from({ length: n }, () => {
    if (rest === 0) return base;
    const d = Math.sign(rest); rest -= d;
    return base + d;
  });
}
export const sum = (xs: Sen[]) => xs.reduce((a, b) => a + b, 0);
