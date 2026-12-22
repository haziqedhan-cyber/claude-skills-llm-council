import { spawn } from 'node:child_process';
const run = (cmd: string, args: string[]) => spawn(cmd, args, { stdio: 'inherit' });
const kids = [run(process.execPath, ['--watch', 'server/index.ts']), run(process.execPath, ['node_modules/vite/bin/vite.js'])];
const stop = () => { kids.forEach(k => k.kill()); process.exit(); }; process.on('SIGINT', stop); process.on('SIGTERM', stop); kids.forEach(k => k.on('exit', stop));
