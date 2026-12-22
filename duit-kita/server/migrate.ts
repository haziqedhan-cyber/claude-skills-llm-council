import { config } from './config.ts';
import { migrate, openDb } from './db.ts';
const db = await openDb({ url: config.databaseUrl, dir: config.dataDir });
const done = await migrate(db); console.log(done.length ? `Applied: ${done.join(', ')}` : 'Database is up to date.'); await db.close();
