import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs'; import { createRequire } from 'node:module'; import os from 'node:os'; import path from 'node:path';
const root = path.join(import.meta.dirname, '..');
/** Runs the real server with throw-away storage. */
export class Server {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duit-kita-e2e-')); port: number; proc?: ChildProcess; constructor(port: number) { this.port = port; } get url() { return `http://localhost:${this.port}`; }
  async start() { this.proc = spawn(process.execPath, ['server/index.ts'], { cwd: root, env: { ...process.env, DATABASE_URL: '', PORT: String(this.port), HOST: '127.0.0.1', DATA_DIR: path.join(this.dir, 'db'), SETUP_CODE: 'e2e-code', APP_URL: '' }, stdio: ['ignore', 'pipe', 'inherit'] }); for (let i = 0; i < 100; i++) { try { if ((await fetch(`${this.url}/api/session`)).ok) return; } catch { /* starting */ } await new Promise(r => setTimeout(r, 200)); } throw new Error('server did not start'); }
  async stop() { const p = this.proc; if (!p) return; await new Promise(r => { p.once('exit', r); p.kill('SIGTERM'); }); this.proc = undefined; }
  clean() { fs.rmSync(this.dir, { recursive: true, force: true }); }
}
export const browser = () => createRequire(import.meta.url)('playwright').chromium.launch();
export const phone = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: 'en-MY', timezoneId: 'Asia/Kuala_Lumpur' };
