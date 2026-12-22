import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
/** Optional password protection for backup files (scrypt + AES-256-GCM). */
export function seal(text: string, password: string) {
  const salt = randomBytes(16), iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', scryptSync(password, salt, 32, { N: 32768, maxmem: 128 * 1024 * 1024 }), iv);
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return JSON.stringify({ format: 'duit-kita-sealed', version: 1, salt: salt.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') });
}
export function unseal(f: any, password: string): string {
  const b = (k: string) => Buffer.from(String(f[k]), 'base64'); const d = createDecipheriv('aes-256-gcm', scryptSync(password, b('salt'), 32, { N: 32768, maxmem: 128 * 1024 * 1024 }), b('iv'), { authTagLength: 16 });
  d.setAuthTag(b('tag')); return Buffer.concat([d.update(b('data')), d.final()]).toString('utf8');
}
