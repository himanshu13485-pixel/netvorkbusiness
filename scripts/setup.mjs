// First-time setup: secrets, database, schema, build, demo data. Safe to re-run.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { root, envFile, node, bin, readEnv } from './lib.mjs';

if (!existsSync(envFile)) {
  const b = (n) => randomBytes(n).toString('base64url');
  const env = readFileSync(join(root, '.env.example'), 'utf8')
    .replace('netvork:change-me@', `netvork:${b(18)}@`)
    .replace(/^JWT_SECRET=$/m, `JWT_SECRET=${b(48)}`)
    .replace(/^ENCRYPTION_KEY=$/m, `ENCRYPTION_KEY=${randomBytes(32).toString('base64')}`)
    .replace(/^SEED_ADMIN_PASSWORD=$/m, `SEED_ADMIN_PASSWORD=${b(12)}`)
    .replace(/^META_VERIFY_TOKEN=$/m, `META_VERIFY_TOKEN=${b(24)}`);
  writeFileSync(envFile, env);
  console.log('Created .env with new secrets');
}
const env = { ...process.env, ...readEnv() };
const api = join(root, 'apps/api');
node(join(root, 'scripts/db.mjs'), ['start']);
if (process.argv.includes('--db-only')) process.exit(0);
node(bin.prisma, ['migrate', 'deploy'], { cwd: api, env });
node(bin.prisma, ['generate'], { cwd: api, env });
node(bin.nest, ['build'], { cwd: api, env });
node(join(api, 'dist/seed.js'), [], { cwd: api, env });
console.log('\nSetup complete. Start everything with start-dev.bat');
