/** Dates are plain strings: 'YYYY-MM-DD' for days and 'YYYY-MM' for months. No time-zone surprises. */
export const TZ = 'Asia/Kuala_Lumpur';
export type Day = string;
export type Month = string;

const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
export const todayKL = (now: Date = new Date()): Day => dayFmt.format(now);
export const isoToDayKL = (iso: string): Day => dayFmt.format(new Date(iso));

export const monthOf = (d: Day): Month => d.slice(0, 7);
export const dayNum = (d: Day) => Number(d.slice(8, 10));
export function daysIn(m: Month): number {
  const [y, mo] = m.split('-').map(Number);
  return new Date(Date.UTC(y, mo, 0)).getUTCDate();
}
/** Day 29–31 clamps to the last day of a short month. Day -1 means last day. */
export function dayIn(m: Month, day: number): Day {
  const last = daysIn(m);
  const d = day < 1 ? last : Math.min(day, last);
  return `${m}-${String(d).padStart(2, '0')}`;
}
export function addMonths(m: Month, n: number): Month {
  const [y, mo] = m.split('-').map(Number);
  const t = y * 12 + (mo - 1) + n;
  return `${String(Math.floor(t / 12)).padStart(4, '0')}-${String((t % 12) + 1).padStart(2, '0')}`;
}
export function monthDiff(a: Month, b: Month): number {
  const [ay, am] = a.split('-').map(Number), [by, bm] = b.split('-').map(Number);
  return (by - ay) * 12 + (bm - am);
}
export function addDays(d: Day, n: number): Day {
  const t = new Date(d + 'T00:00:00Z');
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}
export const dayDiff = (a: Day, b: Day) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 864e5);
export const dow = (d: Day) => new Date(d + 'T00:00:00Z').getUTCDay();
export function isDay(s: unknown): s is Day {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [, m, d] = s.split('-').map(Number);
  return m >= 1 && m <= 12 && d >= 1 && d <= daysIn(s.slice(0, 7));
}
export const isMonth = (s: unknown): s is Month => typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);

export const fmtDay = (d: Day) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const FULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const shortDay = (d: Day) => `${Number(d.slice(8, 10))} ${MON[Number(d.slice(5, 7)) - 1]}`;
export const fmtMonth = (m: Month) => `${FULL[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
export const shortMonth = (m: Month) => `${MON[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;

const MONTH_WORDS: Record<string, number> = {
  jan: 1, januari: 1, january: 1, feb: 2, februari: 2, february: 2, mac: 3, mar: 3, march: 3, apr: 4, april: 4,
  mei: 5, may: 5, jun: 6, june: 6, jul: 7, julai: 7, july: 7, ogos: 8, ogo: 8, aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  okt: 10, oktober: 10, oct: 10, october: 10, nov: 11, november: 11, dis: 12, disember: 12, dec: 12, december: 12,
};
/** Read dd/mm/yyyy (Malaysian order), ISO, or "3 Jan 2027" / "3 Jan" with a default year. */
export function parseDay(v: unknown, defaultYear?: number): Day | null {
  if (v instanceof Date) return Number.isNaN(+v) ? null : v.toISOString().slice(0, 10);
  if (typeof v !== 'string') return null;
  const s = v.trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  let y: number, mo: number, d: number;
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else if ((m = /^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})(?!\d)/.exec(s))) { d = +m[1]; mo = +m[2]; y = +m[3]; }
  else if ((m = /^(\d{1,2})[\s\-]*([A-Za-z]+)[\s\-,]*(\d{2,4})?/.exec(s)) && MONTH_WORDS[m[2].toLowerCase()]) {
    d = +m[1]; mo = MONTH_WORDS[m[2].toLowerCase()]; y = m[3] ? +m[3] : defaultYear ?? NaN;
  } else return null;
  if (y < 100) y += 2000;
  const out = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return isDay(out) ? out : null;
}
/** "Jan 2027", "Januari 27", "Dis 2026" -> month */
export function parseMonthName(s: string): Month | null {
  const m = /([A-Za-z]+)[\s\-_']*(\d{4}|\d{2})\b/.exec(s.trim());
  if (!m) return null;
  const mo = MONTH_WORDS[m[1].toLowerCase()];
  if (!mo) return null;
  const y = m[2].length === 2 ? 2000 + +m[2] : +m[2];
  return `${y}-${String(mo).padStart(2, '0')}`;
}
