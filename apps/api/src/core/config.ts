import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';

// dist/core -> repo root
const root = resolve(__dirname, '../../../..');
const file = process.env.ENV_FILE ?? join(root, '.env');
if (existsSync(file)) process.loadEnvFile(file); // real environment variables win

const bool = z.enum(['true', 'false']).default('false').transform((v) => v === 'true');
const text = z.string().default('');
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_ROLE: z.enum(['api', 'worker', 'all']).default('all'),
  PORT: z.coerce.number().default(4100),
  WEB_URL: z.url().transform((u) => u.replace(/\/$/, '')),
  API_URL: z.url().transform((u) => u.replace(/\/$/, '')),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  QUEUE_PREFIX: z.string().default('nvb'),
  STORAGE_DIR: z.string().default('.data/uploads'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters. Run: npm run setup'),
  ENCRYPTION_KEY: z.string().refine((k) => Buffer.from(k, 'base64').length === 32, 'ENCRYPTION_KEY must be 32 bytes in base64'),
  META_APP_ID: text, META_APP_SECRET: text, META_CONFIG_ID: text, META_VERIFY_TOKEN: text,
  META_SYSTEM_TOKEN: text, META_SYSTEM_USER_ID: text, META_CREDIT_LINE_ID: text,
  META_GRAPH_VERSION: z.string().default('v27.0'),
  META_GRAPH_URL: z.string().default('https://graph.facebook.com'),
  ALLOW_SANDBOX: bool,
  ALLOW_PRIVATE_URLS: bool,
  RAZORPAY_KEY_ID: text, RAZORPAY_KEY_SECRET: text, RAZORPAY_WEBHOOK_SECRET: text,
  STRIPE_SECRET_KEY: text, STRIPE_WEBHOOK_SECRET: text,
  SMTP_HOST: text, SMTP_PORT: z.coerce.number().default(587), SMTP_USER: text, SMTP_PASS: text,
  MAIL_FROM: z.string().default('Netvork Business <no-reply@example.com>'),
  ANTHROPIC_API_KEY: text, AI_MODEL: z.string().default('claude-opus-5-6'),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid configuration:\n' + z.prettifyError(parsed.error));
  process.exit(1);
}
const env = parsed.data;
if (env.NODE_ENV === 'production') {
  const bad = [
    env.ALLOW_SANDBOX && 'ALLOW_SANDBOX must be false',
    env.ALLOW_PRIVATE_URLS && 'ALLOW_PRIVATE_URLS must be false',
    !env.API_URL.startsWith('https://') && 'API_URL must be https',
    !env.META_APP_SECRET && 'META_APP_SECRET is required to verify webhooks',
    !env.META_VERIFY_TOKEN && 'META_VERIFY_TOKEN is required',
    !env.SMTP_HOST && 'SMTP_HOST is required (verification and reset emails)',
  ].filter(Boolean);
  if (bad.length) { console.error('Unsafe production configuration:\n- ' + bad.join('\n- ')); process.exit(1); }
}

export const config = {
  ...env,
  isProd: env.NODE_ENV === 'production',
  storageDir: isAbsolute(env.STORAGE_DIR) ? env.STORAGE_DIR : join(root, env.STORAGE_DIR),
  runsWorkers: env.APP_ROLE !== 'api',
  runsHttp: env.APP_ROLE !== 'worker',
};
