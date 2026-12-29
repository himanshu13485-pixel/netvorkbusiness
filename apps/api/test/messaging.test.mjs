import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { admin, company, conversation, digits, mobile, say, template, thread, uid, until, webhook } from './helper.mjs';

// Mock of Meta's Graph API for the live driver.
const sent = []; let behave = () => null, server; const wabas = {}; const credit = { calls: [], shared: {}, mismatch: new Set(), failRevoke: 0 };
before(() => new Promise((ok) => { server = http.createServer((q, s) => { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => {
  const path = q.url.replace(/^\/v[\d.]+\//, ''), json = (o, code = 200) => { s.writeHead(code, { 'content-type': 'application/json' }); s.end(JSON.stringify(o)); };
  if (q.method === 'POST' && /\/messages$/.test(path.split('?')[0])) { const body = JSON.parse(b), r = behave(body); if (r === 'hang') return s.socket.destroy(); if (r) return json(r, r.error?.http ?? 400); if (body.status === 'read') return json({ success: true }); const id = `wamid.M${uid()}${uid()}`; sent.push({ path, body, id, auth: q.headers.authorization }); return json({ messages: [{ id }] }); }
  const waba = path.split(/[/?]/)[0], auth = q.headers.authorization, query = new URL(q.url, 'http://x').searchParams, sys = auth === 'Bearer system-token';
  if (path.startsWith('oauth/access_token')) return json({ access_token: `biz-${query.get('code')}-token-xxxxxxxx` });
  if (path.includes('/assigned_users')) { credit.calls.push(['assign', waba, query.get('user'), query.get('tasks'), sys]); return json({ success: true }); }
  if (path.includes('/whatsapp_credit_sharing_and_attach')) { const w = query.get('waba_id'); credit.calls.push(['share', w, waba, query.get('waba_currency'), sys]); credit.shared[`c${w}`] = `f${w}`; return json({ allocation_config_id: `c${w}`, waba_id: w }); }
  if (path.includes('receiving_credential')) return sys ? json({ receiving_credential: { id: credit.shared[waba] } }) : json({ error: { code: 200, message: 'no permission' } }, 403);
  if (path.includes('request_status')) return json({ request_status: credit.shared[waba] ? 'ACTIVE' : 'DELETED' });
  if (path.includes('primary_funding_id')) return json({ primary_funding_id: credit.mismatch.has(waba) ? 'own-card' : credit.shared[`c${waba}`] });
  if (q.method === 'DELETE' && waba.startsWith('c')) { if (credit.failRevoke-- > 0) return json({ error: { code: 2, message: 'temporary' } }, 500); credit.calls.push(['revoke', waba, sys]); delete credit.shared[waba]; return json({ success: true }); }
  if (path.endsWith('/register')) return json({ success: true });
  if (path.includes('/phone_numbers')) return json({ data: [{ id: wabas[waba], display_phone_number: '+91 90000 00000', verified_name: 'Live', quality_rating: 'GREEN', status: 'CONNECTED', throughput: { level: 'STANDARD' } }] });
  if (path.includes('/message_templates')) return json({ data: [{ id: `7${waba}`, name: 'hello', language: 'en_US', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Hello {{1}}, thanks.', example: { body_text: [['A']] } }] }] });
  if (path.includes('/subscribed_apps')) return json({ success: true });
  json({ id: waba, name: 'Live account', whatsapp_business_manager_messaging_limit: 'TIER_2K' });
}); }).listen(Number(process.env.MOCK_PORT), '127.0.0.1', ok); }));
after(() => new Promise((ok) => { server.closeAllConnections(); server.close(ok); }));

/** Connects through Embedded Signup, as a company that pays from the wallet. */
async function walletLive({ mismatch } = {}) {
  const c = await company({ sandbox: false, billing: 'DEFAULT' }), waba = `1${digits(12)}`; wabas[waba] = `2${digits(12)}`; if (mismatch) credit.mismatch.add(waba);
  c.connected = await c.post('channels/embedded-signup', { code: `code${uid()}`, wabaId: waba, phoneNumberId: wabas[waba] }); [c.account] = await c.get('channels'); c.number = c.account.numbers[0]; c.waba = waba; c.phoneId = wabas[waba];
  c.hook = (value, field = 'messages') => webhook({ object: 'whatsapp_business_account', entry: [{ id: waba, changes: [{ field, value: { metadata: { phone_number_id: c.phoneId }, ...value } }] }] });
  c.inbound = (contact, id = {}) => c.hook({ contacts: [contact], messages: [{ ...id, id: `wamid.I${uid()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'hi' } }] });
  return c;
}
async function live() {
  const c = await company({ sandbox: false }), waba = `1${digits(12)}`; wabas[waba] = `2${digits(12)}`;
  await c.post('channels/manual', { wabaId: waba, accessToken: `token-${waba}-xxxxxxxxxxxx` });
  [c.account] = await c.get('channels'); c.number = c.account.numbers[0]; c.waba = waba; c.phoneId = wabas[waba];
  c.hook = (value, field = 'messages') => webhook({ object: 'whatsapp_business_account', entry: [{ id: waba, changes: [{ field, value: { metadata: { phone_number_id: c.phoneId }, ...value } }] }] });
  c.inbound = (from, text, extra = {}) => c.hook({ contacts: [{ wa_id: from, profile: { name: 'Cust' } }], messages: [{ from, id: `wamid.I${uid()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text }, ...extra }] });
  return c;
}
const wallet = (root, c, amount) => root.patch(`admin/companies/${c.id}`, { messageBilling: 'WALLET' }).then(() => amount && root.post(`admin/companies/${c.id}/wallet`, { amount, reason: 'test credit', requestId: uid() + uid() }));

test('webhook verification and signatures', async () => {
  const b = process.env.API_URL + '/api/webhooks/whatsapp?hub.mode=subscribe&hub.challenge=42&hub.verify_token=';
  assert.equal(await (await fetch(b + 'test-verify')).text(), '42'); assert.equal((await fetch(b + 'no')).status, 403); assert.equal((await webhook({ entry: [] }, 'sha256=00')).status, 403);
});
test('live number: receive, reply, statuses, duplicates', async () => {
  const c = await live(), from = mobile();
  const msg = { contacts: [{ wa_id: from, profile: { name: 'Cust' } }], messages: [{ from, id: `wamid.D${uid()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'Hello?' } }] };
  await c.hook(msg); await c.hook({ ...msg, again: 1 });
  const conv = await conversation(c, from); await new Promise((r) => setTimeout(r, 500));
  assert.equal((await thread(c, conv.id)).length, 1, 'a repeated webhook is stored once'); assert.equal((await c.get(`inbox/${conv.id}`)).unread, 1);
  const m = await c.post(`inbox/${conv.id}/messages`, { type: 'text', text: 'Hi there' });
  const s = await until(() => sent.find((x) => x.body.biz_opaque_callback_data === m.id), 'send');
  assert.equal(s.path, `${c.phoneId}/messages`); assert.equal(s.body.to, from); assert.match(s.auth, new RegExp(c.waba)); assert.deepEqual(s.body.text, { body: 'Hi there', preview_url: true });
  const status = (status, extra = {}) => c.hook({ statuses: [{ id: s.id, status, timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: from, ...extra }] }), now = async () => (await thread(c, conv.id)).find((x) => x.id === m.id).status;
  await status('read'); await until(async () => (await now()) === 'READ', 'read'); await status('delivered'); await new Promise((r) => setTimeout(r, 400)); assert.equal(await now(), 'READ', 'late statuses never move backwards');
});
test('users without a phone number are identified by BSUID', async () => {
  const c = await live(), bsuid = `IN.${digits(16)}`;
  await c.hook({ contacts: [{ user_id: bsuid, profile: { name: 'Hidden', username: 'hid' } }], messages: [{ from_user_id: bsuid, id: `wamid.B${uid()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'hey' } }] });
  const conv = await until(async () => (await c.get('inbox?q=Hidden')).rows[0], 'conversation'); assert.equal(conv.contact.phone, null);
  const m = await c.post(`inbox/${conv.id}/messages`, { type: 'text', text: 'Hello' }), s = await until(() => sent.find((x) => x.body.biz_opaque_callback_data === m.id));
  assert.equal(s.body.recipient, bsuid); assert.equal(s.body.to, undefined);
  await c.hook({ contacts: [{ user_id: bsuid, wa_id: '919812312312', profile: {} }], messages: [{ from: '919812312312', from_user_id: bsuid, id: `wamid.B${uid()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'now with phone' } }] });
  await until(async () => (await c.get(`inbox/${conv.id}`)).contact.phone === '919812312312', 'phone learned'); assert.equal((await c.get('contacts')).total, 1);
});
test('failures: retry temporary, stop on permanent, never resend when unsure', async () => {
  const c = await live(), from = mobile(); await c.inbound(from, 'x'); const conv = await conversation(c, from), tries = {};
  behave = (b) => { const t = b.text?.body; if (!t?.startsWith('case-')) return null; tries[t] = (tries[t] ?? 0) + 1; if (t === 'case-retry') return tries[t] < 2 ? { error: { code: 131056, message: 'pair rate limit' } } : null; if (t === 'case-bad') return { error: { code: 131026, message: 'Undeliverable' } }; if (t === 'case-hang') return 'hang'; if (t === 'case-token') return { error: { code: 190, message: 'expired', http: 401 } }; };
  const send = (text) => c.post(`inbox/${conv.id}/messages`, { type: 'text', text }), get = async (id) => (await thread(c, conv.id)).find((x) => x.id === id);
  const [r, b, h] = [await send('case-retry'), await send('case-bad'), await send('case-hang')];
  await until(async () => (await get(r.id)).status === 'SENT', 'retry works'); await until(async () => (await get(b.id)).status === 'FAILED', 'permanent failure'); assert.equal((await get(b.id)).errorCode, 131026);
  await until(async () => /Waiting/.test((await get(h.id)).errorMessage ?? ''), 'uncertain'); await new Promise((x) => setTimeout(x, 2500)); assert.equal(tries['case-hang'], 1, 'an uncertain send is not repeated'); assert.equal(tries['case-bad'], 1);
  await c.hook({ statuses: [{ id: 'wamid.LATE' + uid(), status: 'delivered', timestamp: '1', biz_opaque_callback_data: h.id }] }); await until(async () => (await get(h.id)).status === 'DELIVERED', 'webhook settles the uncertain send');
  await send('case-token'); await until(async () => (await c.get('channels'))[0].status === 'TOKEN_INVALID', 'account flagged'); behave = () => null;
});
test('reply window and opt-out rules', async () => {
  const c = await company(), phone = mobile(), contact = await c.post('contacts', { phone, name: 'Asha Rao', optIn: 'OPTED_IN' }), { id } = await c.post('inbox/open', { contactId: contact.id });
  assert.equal((await c.raw('POST', `inbox/${id}/messages`, { type: 'text', text: 'hi' })).data.code, 'WINDOW_CLOSED');
  const t = await template(c); await c.post(`inbox/${id}/messages`, { type: 'template', templateId: t.id, values: { 'body.first_name': 'Asha' } });
  assert.equal((await c.raw('POST', `inbox/${id}/messages`, { type: 'template', templateId: t.id, values: {} })).data.code, 'MISSING_VALUE');
  await say(c, phone, 'stop'); await until(async () => (await c.get(`contacts/${contact.id}`)).optIn === 'OPTED_OUT', 'opt out');
  assert.equal((await c.raw('POST', `inbox/${id}/messages`, { type: 'template', templateId: t.id, values: { 'body.first_name': 'A' } })).data.code, 'OPTED_OUT');
  await until(async () => (await thread(c, id)).some((m) => /unsubscribed/.test(m.text ?? '')), 'confirmation');
  const f = new FormData(); f.set('file', new Blob([`phone,name\n${phone},Asha`]), 'c.csv'); f.set('consent', 'true'); await c.post('contacts/import', f); assert.equal((await c.get(`contacts/${contact.id}`)).optIn, 'OPTED_OUT', 'an import cannot re-subscribe');
  await say(c, phone, 'START'); await until(async () => (await c.get(`contacts/${contact.id}`)).optIn === 'OPTED_IN', 'opt in');
});
test('campaign: only consenting contacts, exact wallet charges, failures refunded', async () => {
  const root = await admin(), c = await company(); await wallet(root, c, 100); await c.get('billing');
  const f = new FormData(), good = Array.from({ length: 12 }, mobile), bad = [`9198${digits(4)}0000`, `9197${digits(4)}0000`];
  f.set('file', new Blob([['phone,name,city', ...[...good, ...bad].map((p, i) => `${p},Person ${i},Delhi`), 'notaphone,X,Y'].join('\n')]), 'c.csv'); f.set('consent', 'true'); f.set('tag', 'Launch');
  const imp = await c.post('contacts/import', f); assert.equal(imp.created, 14); assert.equal(imp.skipped, 1);
  await c.post('contacts', { phone: mobile(), name: 'No consent', tags: ['Launch'] });
  const t = await template(c, { body: 'Hi {{first_name}}, news for {{city}} today.', examples: { 'body.first_name': 'A', 'body.city': 'B' } }), tag = (await c.get('contacts/tags')).find((x) => x.name === 'Launch'), audience = { type: 'TAGS', tagIds: [tag.id] };
  const est = await c.post('campaigns/estimate', { audience, templateId: t.id, numberId: c.number.id }); assert.deepEqual([est.matched, est.eligible, est.cost], [15, 14, (14 * 0.8631).toFixed(2)]);
  assert.equal((await c.raw('POST', 'campaigns', { name: 'X', numberId: c.number.id, templateId: t.id, audience })).status, 400, 'variables are required');
  const cam = await c.post('campaigns', { name: 'Launch', numberId: c.number.id, templateId: t.id, audience, variables: { 'body.first_name': { source: 'field', value: 'first_name' }, 'body.city': { source: 'attribute', value: 'city', fallback: 'you' } } });
  await Promise.all([c.raw('POST', `campaigns/${cam.id}/launch`), c.raw('POST', `campaigns/${cam.id}/launch`)]);
  const done = await until(async () => { const x = await c.get(`campaigns/${cam.id}`); return x.status === 'COMPLETED' && x.stats.delivered === 12 && x.stats.failed === 2 && x; }, 'campaign completion', 30000);
  assert.equal(done.total, 14); assert.equal(done.stats.queued, 14, 'double launch sends once'); assert.equal(done.errors[0].code, 131026);
  const w = await until(async () => { const { wallet } = await c.get('billing'); return Number(wallet.held) === 0 && wallet; }, 'holds released');
  assert.equal(Number(w.balance).toFixed(4), (100 - 12 * 0.8631).toFixed(4)); const tx = await c.get('billing/transactions?size=100'); assert.equal(tx.rows.filter((r) => r.type === 'CHARGE').length, 12); assert.equal(Number(tx.rows.reduce((s, r) => s + Number(r.amount), 0)).toFixed(4), Number(w.balance).toFixed(4), 'ledger equals balance');
  const conv = await conversation(c, good[0]); assert.match((await thread(c, conv.id))[0].text, /^Hi Person, news for Delhi/);
});
test('campaign pauses when the wallet runs out and resumes after a top-up', async () => {
  const root = await admin(), c = await company(); await wallet(root, c, 2);
  for (let i = 0; i < 5; i++) await c.post('contacts', { phone: mobile(), name: `P ${i}`, optIn: 'OPTED_IN' });
  const t = await template(c), cam = await c.post('campaigns', { name: 'Low', numberId: c.number.id, templateId: t.id, variables: { 'body.first_name': { source: 'field', value: 'first_name' } } }); await c.post(`campaigns/${cam.id}/launch`);
  const p = await until(async () => { const x = await c.get(`campaigns/${cam.id}`); return x.status === 'PAUSED' && x; }, 'pause'); assert.match(p.pauseReason, /balance/); assert.equal(p.pending, 3); assert.equal(p.skipped, 0);
  await wallet(root, c, 50); await c.post(`campaigns/${cam.id}/resume`); await until(async () => (await c.get(`campaigns/${cam.id}`)).stats.delivered === 5, 'all delivered');
});
test('campaign respects the daily WhatsApp limit', async () => {
  const c = await live(); // mock account: 2,000 people per day
  await c.hook({ max_daily_conversations_per_business: 3 }, 'business_capability_update'); await until(async () => (await c.get('channels'))[0].messagingLimit === 3, 'limit');
  for (let i = 0; i < 5; i++) await c.post('contacts', { phone: mobile(), name: `P ${i}` });
  const t = (await c.get('templates')).rows[0], cam = await c.post('campaigns', { name: 'Lim', numberId: c.number.id, templateId: t.id, variables: { 'body.1': { source: 'static', value: 'friend' } } }); await c.post(`campaigns/${cam.id}/launch`);
  const x = await until(async () => { const y = await c.get(`campaigns/${cam.id}`); return y.pauseReason && y; }, 'limit reached'); assert.equal(x.stats.queued, 3); assert.equal(x.pending, 2); assert.equal(x.status, 'RUNNING');
});
test('scheduled campaigns wait and can be cancelled', async () => {
  const c = await company(), t = await template(c, { category: 'UTILITY' }), v = { 'body.first_name': { source: 'static', value: 'A' } }; await c.post('contacts', { phone: mobile() });
  const cam = await c.post('campaigns', { name: 'Later', numberId: c.number.id, templateId: t.id, variables: v, scheduledAt: new Date(Date.now() + 3600e3).toISOString() }); assert.equal(cam.status, 'SCHEDULED');
  assert.equal((await c.raw('POST', 'campaigns', { name: 'Past', numberId: c.number.id, templateId: t.id, variables: v, scheduledAt: '2020-01-01T00:00:00Z' })).status, 400); await c.post(`campaigns/${cam.id}/cancel`); assert.equal((await c.raw('POST', `campaigns/${cam.id}/launch`)).status, 400);
});

const status = (c, m, s, pricing) => c.hook({ statuses: [{ id: sent.find((x) => x.body.biz_opaque_callback_data === m.id)?.id ?? 'wamid.X' + uid(), status: s, timestamp: String(Math.floor(Date.now() / 1000)), biz_opaque_callback_data: m.id, ...(pricing ? { pricing: { pricing_model: 'PMP', ...pricing } } : {}) }] });
test('credit line: attached and confirmed on connect, then revoked on disconnect', async () => {
  const c = await walletLive(); assert.deepEqual(c.connected.warnings, []); assert.equal(c.account.creditStatus, 'SHARED'); assert.equal(c.account.needsBilling, false); assert.equal(c.account.creditConfigId, undefined);
  const mine = () => credit.calls.filter((x) => x[1].endsWith(c.waba)); assert.deepEqual(mine(), [['assign', c.waba, '555', "['MANAGE']", true], ['share', c.waba, '777', 'INR', true]], 'made with the platform token');
  credit.failRevoke = 0; await c.del(`channels/accounts/${c.account.id}`); assert.deepEqual(mine().at(-1), ['revoke', `c${c.waba}`, true]); assert.equal((await c.get('channels'))[0].creditStatus, 'REVOKED');
});
test('credit line: nothing is sent until Meta confirms that we pay', async () => {
  const root = await admin(), c = await walletLive({ mismatch: true }), from = mobile(); assert.match(c.connected.warnings[0], /another payment method/); assert.equal(c.account.needsBilling, true);
  await root.post(`admin/companies/${c.id}/wallet`, { amount: 50, reason: 'credit', requestId: uid() + uid() }); await c.inbound({ wa_id: from, profile: { name: 'Q' } }, { from }); const conv = await conversation(c, from);
  const r = await c.raw('POST', `inbox/${conv.id}/messages`, { type: 'text', text: 'hello' }); assert.equal(r.data.code, 'BILLING_INACTIVE'); const t = (await c.get('templates')).rows[0]; assert.equal((await c.raw('POST', 'campaigns', { name: 'N', numberId: c.number.id, templateId: t.id, variables: { 'body.1': { source: 'static', value: 'x' } } })).status, 400);
  assert.equal((await c.raw('POST', `channels/accounts/${c.account.id}/activate-billing`)).status, 400); credit.mismatch.delete(c.waba); await c.post(`channels/accounts/${c.account.id}/activate-billing`); await c.post(`inbox/${conv.id}/messages`, { type: 'text', text: 'hello' });
});
test('credit line: switching a company to pay Meta itself removes our line first', async () => {
  const root = await admin(), c = await walletLive(), from = mobile(); await c.inbound({ wa_id: from, profile: { name: 'Q' } }, { from }); const conv = await conversation(c, from), P = `admin/companies/${c.id}`;
  credit.failRevoke = 1; await root.patch(P, { messageBilling: 'DIRECT' }); let a = (await root.get(P)).accounts[0];
  if (a.creditStatus === 'REVOKE_PENDING') { assert.equal((await c.raw('POST', `inbox/${conv.id}/messages`, { type: 'text', text: 'free ride' })).data.code, 'BILLING_INACTIVE', 'no sending at our cost meanwhile'); await root.patch(P, { messageBilling: 'DIRECT' }); }
  a = (await root.get(P)).accounts[0]; assert.equal(a.creditStatus, 'REVOKED'); await c.post(`inbox/${conv.id}/messages`, { type: 'text', text: 'ok now' });
  await root.patch(P, { messageBilling: 'WALLET' }); assert.equal((await c.raw('POST', `inbox/${conv.id}/messages`, { type: 'text', text: 'x' })).data.code, 'BILLING_INACTIVE'); await root.post(`${P}/credit/${a.id}`, { action: 'share' }); assert.equal((await root.get(P)).accounts[0].creditStatus, 'SHARED');
});
test('credit line: revoked when the customer removes us at Meta', async () => { const c = await walletLive(); await c.hook({ event: 'PARTNER_REMOVED' }, 'account_update'); await until(async () => (await c.get('channels'))[0].creditStatus === 'REVOKED', 'revocation'); });
test('replies: free ones cost nothing, charged ones are charged, also for hidden numbers', async () => {
  const root = await admin(), c = await walletLive(), bsuid = `IN.${digits(16)}`; await root.post(`admin/companies/${c.id}/wallet`, { amount: 10, reason: 'credit', requestId: uid() + uid() });
  await c.inbound({ user_id: bsuid, profile: { name: 'Hidden', username: 'h' } }, { from_user_id: bsuid }); const conv = await until(async () => (await c.get('inbox?q=Hidden')).rows[0], 'conversation'), send = (text) => c.post(`inbox/${conv.id}/messages`, { type: 'text', text }), bal = async () => Number((await c.get('billing')).wallet.balance);
  const a = await send('one'); await until(() => sent.find((x) => x.body.biz_opaque_callback_data === a.id)); await status(c, a, 'delivered', { type: 'free_customer_service', category: 'service', subtype: 'free_tier' });
  const b = await send('two'); await until(() => sent.find((x) => x.body.biz_opaque_callback_data === b.id)); await status(c, b, 'delivered', { type: 'regular', category: 'service' }); await status(c, b, 'read'); await until(async () => (await bal()) !== 10, 'charge'); await new Promise((r) => setTimeout(r, 500)); assert.equal((await bal()).toFixed(4), (10 - 0.115).toFixed(4));
  // no price for the country: Meta would bill us, so it is refused
  const us = `US.${digits(16)}`; await c.inbound({ user_id: us, profile: { name: 'Abroad' } }, { from_user_id: us }); const v = await until(async () => (await c.get('inbox?q=Abroad')).rows[0], 'conversation'); assert.equal((await c.raw('POST', `inbox/${v.id}/messages`, { type: 'text', text: 'x' })).data.code, 'NO_RATE');
});
test('a message given up on but delivered later is still charged, once', async () => {
  const root = await admin(), c = await walletLive(), phone = mobile(); await root.post(`admin/companies/${c.id}/wallet`, { amount: 10, reason: 'credit', requestId: uid() + uid() }); const contact = await c.post('contacts', { phone }), { id } = await c.post('inbox/open', { contactId: contact.id }), t = (await c.get('templates')).rows[0];
  const m = await c.post(`inbox/${id}/messages`, { type: 'template', templateId: t.id, values: { 'body.1': 'A' } }); await until(() => sent.find((x) => x.body.biz_opaque_callback_data === m.id)); await status(c, m, 'failed'); const w = async () => (await c.get('billing')).wallet; await until(async () => Number((await w()).held) === 0, 'release'); assert.equal(Number((await w()).balance), 10);
  await status(c, m, 'delivered', { type: 'regular', category: 'utility' }); await status(c, m, 'read', { type: 'regular', category: 'utility' }); await until(async () => Number((await w()).balance) < 10, 'late charge'); await new Promise((r) => setTimeout(r, 400)); const x = await w(); assert.equal(Number(x.balance).toFixed(4), '9.8850'); assert.equal(Number(x.held), 0);
});
