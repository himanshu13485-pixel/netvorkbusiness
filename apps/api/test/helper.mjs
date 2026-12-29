import { createHmac, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
export const base = process.env.API_URL;
export const uid = () => randomBytes(4).toString('hex');
export const digits = (n) => Array.from(randomBytes(n), (b) => b % 10).join('');
export const mobile = () => `9198${digits(8)}`;
export async function call(token, method, path, body, headers = {}) {
  const form = body instanceof FormData;
  const r = await fetch(`${base}/api/${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body && !form ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? (form ? body : JSON.stringify(body)) : undefined, redirect: 'manual' });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, headers: r.headers };
}
export function client(token) {
  const f = (m) => async (path, body, headers) => { const r = await call(token, m, path, body, headers); assert.ok(r.status < 300, `${m} ${path} -> ${r.status} ${JSON.stringify(r.data)}`); return r.data; };
  return { token, get: f('GET'), post: f('POST'), patch: f('PATCH'), del: f('DELETE'), raw: (m, p, b, h) => call(token, m, p, b, h) };
}
export const login = async (email, password) => client((await call(null, 'POST', 'auth/login', { email, password })).data.accessToken);
export const admin = () => login('admin@test.local', 'admin-test-password');
let root; // shared per test file
/** Most tests are not about money, so companies pay Meta directly unless a test asks for the platform default (wallet). */
export async function company({ planKey = 'pro', sandbox = true, billing = 'DIRECT' } = {}) {
  const email = `o${uid()}@test.local`, password = 'long-test-password';
  const r = await call(null, 'POST', 'auth/signup', { name: 'Owner One', company: `Co ${uid()}`, email, password, planKey });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const c = client(r.data.accessToken), me = await c.get('auth/me');
  Object.assign(c, { email, password, id: me.company.id });
  if (billing !== 'DEFAULT') await (await (root ??= admin())).patch(`admin/companies/${c.id}`, { messageBilling: billing });
  if (sandbox) { await c.post('channels/sandbox'); const [a] = await c.get('channels'); c.account = a; c.number = a.numbers[0]; }
  return c;
}
export async function member(c, roleName) {
  const role = (await c.get('company/roles')).find((r) => r.name === roleName), email = `m${uid()}@test.local`;
  const { url } = await c.post('company/invitations', { email, roleId: role.id });
  const r = await call(null, 'POST', 'auth/accept-invitation', { token: new URL(url).searchParams.get('token'), name: `${roleName} user`, password: 'long-test-password' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const m = client(r.data.accessToken); m.userId = (await m.get('auth/me')).user.id; return m;
}
export async function until(fn, what = 'condition', ms = 20000) {
  const end = Date.now() + ms; let last;
  while (Date.now() < end) { last = await fn(); if (last) return last; await new Promise((r) => setTimeout(r, 120)); }
  throw new Error(`Timed out waiting for ${what}`);
}
export async function template(c, over = {}) {
  const t = await c.post('templates', { accountId: c.account.id, name: `t_${uid()}`, language: 'en_US', category: 'MARKETING', body: 'Hi {{first_name}}, a sale just for you today.', examples: { 'body.first_name': 'Asha' }, ...over });
  return until(async () => { const x = await c.get(`templates/${t.id}`); return x.status === 'APPROVED' && x; }, 'template approval');
}
export const sign = (body, secret = 'test-app-secret') => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
export async function webhook(payload, signature) {
  const body = JSON.stringify(payload);
  return fetch(`${base}/api/webhooks/whatsapp`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature ?? sign(body) }, body });
}
export const say = (c, from, text, extra = {}) => c.post(`channels/numbers/${c.number.id}/simulate`, { from, text, ...extra });
export const conversation = (c, phone) => until(async () => (await c.get(`inbox?q=${phone}`)).rows[0], `conversation with ${phone}`);
export const thread = async (c, id) => (await c.get(`inbox/${id}/messages`)).rows;
