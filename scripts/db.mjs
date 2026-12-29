// Project-private PostgreSQL cluster in .data/pg. Never touches the system service.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { root, readEnv, run, pgBin } from './lib.mjs';

const url = new URL(readEnv().DATABASE_URL ?? 'postgresql://x:x@127.0.0.1:5544/x');
const dir = pgBin();
if (!dir) throw new Error('PostgreSQL binaries not found. Set PG_BIN or point DATABASE_URL at your own server.');
const exe = (n) => join(dir, process.platform === 'win32' ? `${n}.exe` : n);
const data = join(root, '.data', 'pg');
const env = { ...process.env, PGPASSWORD: decodeURIComponent(url.password) };
const conn = ['-h', '127.0.0.1', '-p', url.port, '-U', url.username];

export function start() {
  if (!existsSync(join(data, 'PG_VERSION'))) {
    mkdirSync(data, { recursive: true });
    const pw = join(root, '.data', 'pw.tmp');
    writeFileSync(pw, env.PGPASSWORD);
    try {
      run(exe('initdb'), ['-D', data, '-U', url.username, '-A', 'scram-sha-256', `--pwfile=${pw}`, '-E', 'UTF8', '--locale=C'], { stdio: 'ignore' });
    } finally { rmSync(pw); }
  }
  const up = spawnSync(exe('pg_ctl'), ['status', '-D', data], { stdio: 'ignore' }).status === 0;
  if (!up) run(exe('pg_ctl'), ['start', '-w', '-D', data, '-l', join(root, '.data', 'pg.log'), '-o', `-p ${url.port} -c listen_addresses=127.0.0.1`], { stdio: 'ignore' });
  createDb(url.pathname.slice(1));
  console.log(`PostgreSQL ready on 127.0.0.1:${url.port}`);
}
export function createDb(name) {
  const has = spawnSync(exe('psql'), [...conn, '-d', 'postgres', '-Atc', `select 1 from pg_database where datname='${name}'`], { env, encoding: 'utf8' });
  if (has.stdout.trim() !== '1') run(exe('createdb'), [...conn, name], { env });
}
export function dropDb(name) { if (!/^nvb_test_/.test(name)) throw new Error('Refusing to drop'); run(exe('dropdb'), [...conn, '--force', name], { env, allowFail: true }); }
export function stop() { run(exe('pg_ctl'), ['stop', '-m', 'fast', '-D', data], { allowFail: true }); }

const cmd = process.argv[2];
if (process.argv[1]?.endsWith('db.mjs')) { if (cmd === 'start') start(); else if (cmd === 'stop') stop(); else console.log('Usage: db.mjs start|stop'); }
