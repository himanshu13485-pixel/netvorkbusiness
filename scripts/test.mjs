// Builds the API, starts it against a throwaway database with a mock of Meta, and runs every test file in parallel.
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { root, readEnv, node, bin } from './lib.mjs';
import { createDb, dropDb, start } from './db.mjs';

start();
const id = randomBytes(4).toString('hex'), name = `nvb_test_${id}`;
const url = new URL(readEnv().DATABASE_URL); url.pathname = `/${name}`;
const freePort = () => new Promise((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });
const port = await freePort(), mock = await freePort();
const env = {
  ...process.env, ENV_FILE: 'none', NODE_ENV: 'test', PORT: String(port), API_URL: `http://127.0.0.1:${port}`, WEB_URL: 'http://localhost:5200', DATABASE_URL: `${url}?connection_limit=15`, REDIS_URL: readEnv().REDIS_URL, QUEUE_PREFIX: name,
  STORAGE_DIR: join(root, '.data', name), JWT_SECRET: randomBytes(48).toString('hex'), ENCRYPTION_KEY: randomBytes(32).toString('base64'), META_APP_ID: '1', META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_CONFIG_ID: '2', META_SYSTEM_TOKEN: 'system-token', META_SYSTEM_USER_ID: '555', META_CREDIT_LINE_ID: '777',
  META_GRAPH_URL: `http://127.0.0.1:${mock}`, MOCK_PORT: String(mock), ALLOW_SANDBOX: 'true', ALLOW_PRIVATE_URLS: 'true', SEED_ADMIN_EMAIL: 'admin@test.local', SEED_ADMIN_PASSWORD: 'admin-test-password', RAZORPAY_WEBHOOK_SECRET: 'rzp-test', APP_ROLE: 'all',
};
const api = join(root, 'apps/api');
let server, preview, code = 1;
try {
  createDb(name);
  await Promise.all([
    new Promise((ok, no) => spawn(process.execPath, [bin.prisma, 'migrate', 'deploy'], { cwd: api, env, stdio: 'ignore' }).on('exit', (c) => (c ? no(new Error('migration failed')) : ok()))),
    process.argv.includes('--no-build') ? null : new Promise((ok, no) => spawn(process.execPath, [bin.nest, 'build'], { cwd: api, env, stdio: 'inherit' }).on('exit', (c) => (c ? no(new Error('build failed')) : ok()))),
    process.argv.includes('--ui') && !process.argv.includes('--no-build') ? new Promise((ok, no) => spawn(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build', '--logLevel', 'error'], { cwd: join(root, 'apps/web'), env: process.env, stdio: 'inherit' }).on('exit', (c) => (c ? no(new Error('web build failed')) : ok()))) : null,
  ]);
  node(join(api, 'dist/seed.js'), [], { cwd: api, env, stdio: 'ignore' });
  server = spawn(process.execPath, [join(api, 'dist/main.js')], { cwd: api, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; for (const s of [server.stdout, server.stderr]) s.on('data', (d) => { log += d; });
  for (let i = 0; ; i++) { if (await fetch(`${env.API_URL}/api/health`).then((r) => r.ok, () => false)) break; if (i > 100 || server.exitCode !== null) throw new Error(`API did not start\n${log.slice(-3000)}`); await new Promise((r) => setTimeout(r, 150)); }
  if (process.argv.includes('--ui')) {
    const ui = await freePort(), web = join(root, 'apps/web');
    preview = spawn(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'preview', '--port', String(ui), '--host', '127.0.0.1'], { cwd: web, env: { ...process.env, API_TARGET: env.API_URL }, stdio: 'ignore' });
    for (let i = 0; i < 60 && !(await fetch(`http://127.0.0.1:${ui}/`).then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 200));
    code = await new Promise((ok) => spawn(process.execPath, [join(web, 'test/ui.mjs')], { cwd: web, env: { ...env, UI_URL: `http://127.0.0.1:${ui}`, SHOTS: process.env.SHOTS ?? '', UI_ONLY: process.env.UI_ONLY || undefined }, stdio: 'inherit' }).on('exit', ok));
  } else {
  const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const files = readdirSync(join(api, 'test')).filter((f) => f.endsWith('.test.mjs') && (!only.length || only.some((o) => f.includes(o)))).map((f) => join(api, 'test', f));
  code = await new Promise((ok) => spawn(process.execPath, ['--test', '--test-reporter=spec', '--test-timeout=60000', ...files], { cwd: api, env, stdio: 'inherit' }).on('exit', ok));
  }
  const errors = log.split('\n').filter((l) => /ERROR/.test(l));
  if (code || process.argv.includes('--log')) console.log('--- API errors\n' + log.split('\n').filter((l) => /ERROR|WARN|^\s+at |Error/.test(l)).slice(-40).join('\n'));
  else if (errors.length) console.log(`Note: ${errors.length} error lines in the API log\n${errors.slice(0, 5).join('\n')}`);
} catch (e) { console.error(e.message); } finally {
  preview?.kill();
  if (server && server.exitCode === null) { server.kill(); await new Promise((r) => server.on('exit', r)); }
  const { default: Redis } = await import('ioredis'), r = new Redis(env.REDIS_URL);
  for await (const keys of r.scanStream({ match: `${name}:*`, count: 1000 })) if (keys.length) await r.unlink(keys);
  r.disconnect(); dropDb(name);
  (await import('node:fs')).rmSync(env.STORAGE_DIR, { recursive: true, force: true });
}
process.exit(code);
