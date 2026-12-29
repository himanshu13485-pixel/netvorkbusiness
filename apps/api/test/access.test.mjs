import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { admin, base, call, client, company, member, mobile, uid, until } from './helper.mjs';
const { totpAt } = createRequire(import.meta.url)('../dist/core/crypto.js');

test('a company cannot see or change another company', async () => {
  const [a, b] = await Promise.all([company(), company()]);
  const contact = await a.post('contacts', { phone: mobile(), name: 'Private' });
  const flow = await a.post('flows', { name: 'F', triggerType: 'MANUAL', graph: { nodes: [], edges: [] } });
  const seg = await a.post('contacts/segments', { name: 'S', filters: { rules: [] } });
  const tag = await a.post('contacts/tags', { name: 'T' });
  const conv = await a.post('inbox/open', { contactId: contact.id });
  for (const [m, p, body] of [['GET', `contacts/${contact.id}`], ['PATCH', `contacts/${contact.id}`, { name: 'x' }], ['DELETE', `contacts/${contact.id}`], ['GET', `flows/${flow.id}`], ['DELETE', `flows/${flow.id}`], ['GET', `inbox/${conv.id}`], ['GET', `inbox/${conv.id}/messages`], ['POST', `inbox/${conv.id}/notes`, { text: 'x' }], ['POST', 'inbox/open', { contactId: contact.id }], ['GET', `contacts?segmentId=${seg.id}`], ['POST', `channels/numbers/${a.number.id}/default`]])
    assert.equal((await b.raw(m, p, body)).status, 404, `${m} ${p}`);
  await b.post('contacts/bulk', { ids: [contact.id], action: 'delete' }); await b.del(`contacts/tags/${tag.id}`);
  assert.equal((await a.get(`contacts/${contact.id}`)).name, 'Private'); assert.equal((await a.get('contacts/tags')).length, 1);
  assert.equal((await b.get('contacts')).total, 0);
  assert.equal((await b.raw('POST', 'campaigns/estimate', { audience: { type: 'ALL' }, templateId: 'x', numberId: a.number.id })).status, 400);
});
test('roles limit what people can do', async () => {
  const c = await company(), agent = await member(c, 'Agent'), manager = await member(c, 'Manager');
  for (const [m, p, b] of [['POST', 'contacts', { phone: mobile() }], ['GET', 'contacts/export'], ['GET', 'campaigns'], ['GET', 'analytics'], ['GET', 'billing'], ['GET', 'developer/keys'], ['POST', 'company/invitations', { email: 'a@b.co', roleId: 'x' }], ['PATCH', 'company', { name: 'Hack' }], ['GET', 'admin/overview'], ['GET', 'admin/companies']])
    assert.equal((await agent.raw(m, p, b)).status, 403, `${m} ${p}`);
  assert.equal((await manager.raw('GET', 'billing')).status, 403); assert.equal((await c.raw('GET', 'admin/companies')).status, 403);
  // an agent only sees their own and unassigned conversations
  const contact = await c.post('contacts', { phone: mobile() }), { id } = await c.post('inbox/open', { contactId: contact.id });
  assert.equal((await agent.raw('GET', `inbox/${id}`)).status, 200);
  await c.patch(`inbox/${id}`, { assigneeId: manager.userId });
  assert.equal((await agent.raw('GET', `inbox/${id}`)).status, 404); assert.equal((await agent.get('inbox')).rows.length, 0);
  assert.equal((await agent.raw('PATCH', `inbox/${id}`, { assigneeId: agent.userId })).status, 404);
  // the only owner cannot be removed, and a removed member loses access at once
  const members = await c.get('company/members'), own = members.find((m) => m.role.key === 'OWNER');
  assert.equal((await c.raw('PATCH', `company/members/${own.id}`, { isActive: false })).status, 400);
  await c.patch(`company/members/${members.find((m) => m.userId === agent.userId).id}`, { isActive: false });
  assert.equal((await agent.raw('GET', 'inbox')).status, 403);
});
test('nobody can grant more access than they have', async () => {
  const c = await company();
  const role = await c.post('company/roles', { name: 'HR', permissions: ['team.manage', 'contacts.view'] }), hr = await member(c, 'HR');
  const roles = await c.get('company/roles');
  assert.equal((await hr.raw('POST', 'company/invitations', { email: `x${uid()}@t.co`, roleId: roles.find((r) => r.key === 'ADMIN').id })).status, 403);
  assert.equal((await hr.raw('POST', 'company/roles', { name: 'Big', permissions: ['billing.manage'] })).status, 403);
  assert.equal((await hr.raw('PATCH', `company/roles/${role.id}`, { name: 'HR', permissions: ['team.manage', 'billing.manage'] })).status, 403);
});
test('sessions: rotation, reuse detection, logout', async () => {
  const c = await company({ sandbox: false });
  const r = await call(null, 'POST', 'auth/login', { email: c.email, password: c.password }), jar = (x) => x.headers.get('set-cookie')?.split(';')[0];
  assert.match(r.headers.get('set-cookie'), /HttpOnly/i); const c1 = jar(r);
  const r2 = await call(null, 'POST', 'auth/refresh', undefined, { cookie: c1 }); assert.equal(r2.status, 200); const c2 = jar(r2); assert.notEqual(c1, c2);
  assert.equal((await call(null, 'POST', 'auth/refresh', undefined, { cookie: c1 })).status, 200, 'two tabs refreshing together');
  const t = client(r2.data.accessToken); await t.get('auth/me');
  await call(null, 'POST', 'auth/logout', undefined, { cookie: c2 });
  assert.equal((await t.raw('GET', 'auth/me')).status, 401, 'access token dies with the session');
  assert.equal((await call(null, 'POST', 'auth/refresh', undefined, { cookie: c2 })).status, 401);
  assert.equal((await call(null, 'POST', 'auth/login', { email: c.email, password: 'wrong-password' })).status, 401);
  assert.equal((await call('garbage', 'GET', 'auth/me')).status, 401); assert.equal((await call(null, 'GET', 'contacts')).status, 401);
});
test('only wrong passwords count towards the sign-in limit', async () => {
  const c = await company({ sandbox: false }), go = (password) => call(null, 'POST', 'auth/login', { email: c.email, password });
  for (let i = 0; i < 12; i++) assert.equal((await go(c.password)).status, 200, `sign-in ${i + 1}`);
  for (let i = 0; i < 10; i++) assert.equal((await go('wrong-password')).status, 401);
  const r = await go(c.password); assert.equal(r.status, 400); assert.match(r.data.message, /Too many attempts/);
});
test('two-factor sign-in', async () => {
  const c = await company({ sandbox: false }), { secret } = await c.post('auth/2fa/setup'), step = () => Math.floor(Date.now() / 30000);
  const { recoveryCodes } = await c.post('auth/2fa/enable', { code: totpAt(secret, step()) }); assert.equal(recoveryCodes.length, 8);
  const l = await call(null, 'POST', 'auth/login', { email: c.email, password: c.password }); assert.equal(l.data.twoFactor, true); assert.equal(l.data.accessToken, undefined);
  assert.equal((await call(l.data.ticket, 'GET', 'auth/me')).status, 401, 'the ticket is not a login');
  const code = totpAt(secret, step());
  assert.equal((await call(null, 'POST', 'auth/2fa', { ticket: l.data.ticket, code })).status, 200); assert.equal((await call(null, 'POST', 'auth/2fa', { ticket: l.data.ticket, code })).status, 401, 'codes work once');
  assert.equal((await call(null, 'POST', 'auth/2fa', { ticket: l.data.ticket, code: recoveryCodes[0] })).status, 200); assert.equal((await call(null, 'POST', 'auth/2fa', { ticket: l.data.ticket, code: recoveryCodes[0] })).status, 401);
});
test('platform staff: sub admins, suspension and impersonation', async () => {
  const root = await admin(), c = await company();
  const s = await root.post('admin/staff', { name: 'Support', email: `s${uid()}@test.local`, permissions: ['companies.view', 'companies.impersonate'] });
  await call(null, 'POST', 'auth/reset', { token: new URL(s.link).searchParams.get('token'), password: 'staff-long-password' });
  const email = (await root.get('admin/staff')).find((x) => x.id === s.id).email, sub = client((await call(null, 'POST', 'auth/login', { email, password: 'staff-long-password' })).data.accessToken);
  assert.equal((await sub.raw('GET', `admin/companies/${c.id}`)).status, 200);
  for (const [m, p, b] of [['GET', 'admin/staff'], ['PATCH', `admin/companies/${c.id}`, { status: 'SUSPENDED' }], ['POST', `admin/companies/${c.id}/wallet`, { amount: 1, reason: 'abc', requestId: 'aaaaaaaa' }], ['GET', 'admin/settings'], ['GET', 'admin/payments']]) assert.equal((await sub.raw(m, p, b)).status, 403, p);
  const as = client((await sub.post(`admin/companies/${c.id}/impersonate`, { reason: 'Customer asked for help' })).accessToken), me = await as.get('auth/me');
  assert.equal(me.impersonating, true); assert.equal(me.platform, null); assert.equal((await as.raw('GET', 'admin/companies')).status, 403);
  assert.equal((await as.raw('POST', 'auth/2fa/setup')).status, 403); assert.equal((await as.raw('POST', 'auth/change-password', { current: 'x', password: 'yyyyyyyyyyyy' })).status, 403);
  assert.ok((await c.get('company/audit')).rows.some((r) => r.actor === 'Netvork support'), 'the company can see staff access');
  await root.patch(`admin/companies/${c.id}`, { status: 'SUSPENDED' });
  assert.equal((await c.raw('GET', 'contacts')).data.code, 'SUSPENDED'); assert.equal((await c.raw('GET', 'billing')).status, 200);
});
test('only a super admin can promote staff, and it takes effect at once', async () => {
  const root = await admin(), email = `p${uid()}@test.local`, s = await root.post('admin/staff', { name: 'Promo', email, permissions: ['companies.view'] }), P = `admin/staff/${s.id}`;
  await call(null, 'POST', 'auth/reset', { token: new URL(s.link).searchParams.get('token'), password: 'staff-long-password' }); const sub = client((await call(null, 'POST', 'auth/login', { email, password: 'staff-long-password' })).data.accessToken), owner = await company({ sandbox: false });
  assert.equal((await sub.raw('PATCH', P, { platformRole: 'SUPER_ADMIN' })).status, 403, 'nobody promotes themselves'); assert.equal((await owner.raw('PATCH', P, { platformRole: 'SUPER_ADMIN' })).status, 403);
  await root.patch(P, { platformRole: 'SUPER_ADMIN' }); assert.equal((await sub.raw('GET', 'admin/staff')).status, 200); assert.equal((await sub.raw('PATCH', P, { platformRole: 'SUB_ADMIN' })).status, 400, 'own access needs someone else');
  await root.patch(P, { platformRole: 'SUB_ADMIN' }); assert.equal((await sub.raw('GET', 'admin/staff')).status, 403); assert.equal((await sub.raw('GET', 'admin/companies')).status, 200, 'earlier permissions are back');
  const ownerId = (await owner.get('auth/me')).user.id; assert.equal((await root.raw('PATCH', `admin/staff/${ownerId}`, { platformRole: 'SUPER_ADMIN' })).status, 404, 'customers cannot be made staff');
});
test('plan limits and expiry are enforced', async () => {
  const root = await admin(), c = await company({ planKey: 'starter' });
  assert.equal((await c.raw('POST', 'flows', { name: 'F', triggerType: 'MANUAL', graph: { nodes: [], edges: [] } })).data.code, 'UPGRADE_REQUIRED'); assert.equal((await c.raw('POST', 'channels/sandbox')).data.code, 'UPGRADE_REQUIRED');
  await root.patch(`admin/companies/${c.id}/subscription`, { limitOverrides: { contacts: 1 } }); await c.post('contacts', { phone: mobile() });
  assert.equal((await c.raw('POST', 'contacts', { phone: mobile() })).data.code, 'UPGRADE_REQUIRED');
  await root.patch(`admin/companies/${c.id}/subscription`, { status: 'EXPIRED' });
  assert.equal((await c.raw('POST', 'contacts', { phone: mobile() })).status, 402); assert.equal((await c.raw('GET', 'contacts')).status, 200); assert.equal((await c.raw('POST', 'tickets', { subject: 'Help me', body: 'Please' })).status, 201);
});
test('live updates reach only people who may see the conversation', async () => {
  const { io } = createRequire(import.meta.url)('socket.io-client'), c = await company(), role = await c.post('company/roles', { name: 'Marketer', permissions: ['campaigns.view'] }), [agent, marketer, other] = [await member(c, 'Agent'), await member(c, 'Marketer'), await company()], got = { owner: 0, agent: 0, marketer: 0, other: 0 };
  const open = (k, x) => new Promise((ok, no) => { const s = io(base, { path: '/ws', auth: { token: x.token }, transports: ['websocket'], reconnection: false }); s.on('message', () => { got[k]++; }); s.on('connect', () => ok(s)); s.on('connect_error', no); });
  const sockets = await Promise.all([open('owner', c), open('agent', agent), open('marketer', marketer), open('other', other)]);
  await c.post(`channels/numbers/${c.number.id}/simulate`, { from: mobile(), text: 'private words' }); await until(() => got.owner && got.agent, 'live message'); await new Promise((r) => setTimeout(r, 400)); assert.deepEqual([got.marketer, got.other], [0, 0]);
  const m = (await c.get('company/members')).find((x) => x.userId === agent.userId); await c.patch(`company/members/${m.id}`, { isActive: false }); await until(() => sockets[1].disconnected, 'removed member is disconnected'); assert.ok(role.id); sockets.forEach((s) => s.close());
  await assert.rejects(open('x', { token: 'bad' }));
});
test('media links are signed', async () => {
  const c = await company({ sandbox: false }), f = new FormData(); f.set('file', new Blob(['%PDF-1.4 test'], { type: 'application/pdf' }), 'a.pdf');
  const m = await c.post('media', f); assert.equal((await fetch(m.url)).status, 200);
  assert.equal((await fetch(m.url.replace(/sig=.{5}/, 'sig=AAAAA'))).status, 403); assert.equal((await fetch(`${base}/api/media/${m.id}`)).status, 403);
  const x = new FormData(); x.set('file', new Blob(['<script>'], { type: 'text/html' }), 'a.html'); assert.equal((await c.raw('POST', 'media', x)).status, 400);
});
