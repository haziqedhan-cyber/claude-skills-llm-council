import * as webpush from 'web-push';
import { ctx, reminders } from '../shared/engine.ts';
import { fmt } from '../shared/money.ts';
import { todayKL } from '../shared/dates.ts';
import { secretFor } from './auth.ts';
import type { Db } from './db.ts';
import { loadState, whoIs } from './store.ts';

const HOSTS = [/(^|\.)push\.apple\.com$/, /(^|\.)googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/];
export const validEndpoint = (u: string) => { try { const x = new URL(u); return x.protocol === 'https:' && HOSTS.some(h => h.test(x.hostname)); } catch { return false; } };
export async function vapid(db: Db) { return JSON.parse(await secretFor(db, 'vapid', () => JSON.stringify(webpush.generateVAPIDKeys()))) as { publicKey: string; privateKey: string }; }

export function message(items: { title: string; when: string; amount: number }[], showAmounts: boolean) {
  const f = items[0]; const more = items.length > 1 ? ` and ${items.length - 1} more` : '';
  return { title: showAmounts ? `${f.title}: ${f.when.toLowerCase()}${more}` : `${items.length} payment${items.length > 1 ? 's' : ''} to look at`, body: showAmounts ? items.slice(0, 4).map(i => `${i.title} ${fmt(i.amount)}`).join('\n') : 'Open Duit Kita to see the details.' };
}
type Send = (sub: any, payload: string) => Promise<unknown>;
/** Once a day per device, and only for people who switched notifications on. */
export async function runReminders(db: Db, contact: string, now = new Date(), send?: Send): Promise<number> {
  const today = todayKL(now); const keys = await vapid(db);
  const deliver: Send = send ?? ((s, p) => webpush.sendNotification(s, p, { vapidDetails: { subject: contact, ...keys }, TTL: 43200 }));
  const subs = await db.admin(q => q('SELECT p.id, p.endpoint, p.keys, p.show_amounts, m.user_id FROM push_sub p JOIN member m ON m.id = p.member_id WHERE m.user_id IS NOT NULL AND (p.last_sent IS NULL OR p.last_sent < $1)', [today])); let sent = 0;
  for (const s of subs) {
    const state = await db.asUser(s.user_id, async q => loadState(q, (await whoIs(q, s.user_id))!)); const list = reminders(ctx(state, today)).filter(r => r.task.assignees.includes(state.me));
    const [claim] = await db.admin(q => q('UPDATE push_sub SET last_sent = $2 WHERE id = $1 AND (last_sent IS NULL OR last_sent < $2) RETURNING id', [s.id, today])); if (!claim || !list.length) continue;
    try { await deliver({ endpoint: s.endpoint, keys: s.keys }, JSON.stringify(message(list.map(r => ({ title: r.task.title, when: r.when, amount: r.task.remaining })), s.show_amounts))); sent++; }
    catch (e: any) { if ([404, 410].includes(e?.statusCode)) await db.admin(q => q('DELETE FROM push_sub WHERE id = $1', [s.id])); else console.error('push failed', e?.statusCode ?? 'network'); }
  }
  return sent;
}
