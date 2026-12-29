import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { call, client, company, conversation, mobile, say, template, thread, uid, until } from './helper.mjs';
const n = (id, type, data = {}) => ({ id, type, position: { x: 0, y: 0 }, data }), e = (source, target, sourceHandle) => ({ id: `${source}${sourceHandle ?? ''}${target}`, source, target, sourceHandle });
const has = (c, id, re) => until(async () => (await thread(c, id)).find((m) => m.direction === 'OUT' && re.test(m.text ?? '')), String(re));

test('chatbot flow: buttons, question, condition, tag, handover', async () => {
  const c = await company(), phone = mobile();
  const f = await c.post('flows', { name: 'Bot', triggerType: 'KEYWORD', trigger: { keywords: ['menu'], match: 'contains' }, graph: { nodes: [n('s', 'start'), n('b', 'buttons', { text: 'Pick {{first_name}}', buttons: [{ id: 'yes', title: 'Yes' }, { id: 'no', title: 'No' }] }), n('q', 'question', { text: 'Your email?', kind: 'email', saveTo: 'email', retryText: 'Not an email' }), n('t', 'tag', { tag: 'Bot lead' }), n('k', 'condition', { rules: [{ field: 'tag', op: 'is', value: 'Bot lead' }] }), n('ok', 'message', { text: 'Tagged {{email}}' }), n('bad', 'message', { text: 'Wrong branch' }), n('a', 'assign')], edges: [e('s', 'b'), e('b', 'q', 'yes'), e('q', 't'), e('t', 'k'), e('k', 'ok', 'yes'), e('k', 'bad', 'no'), e('ok', 'a')] } });
  await c.post(`flows/${f.id}/active`, { active: true });
  await say(c, phone, 'show me the MENU please', { name: 'Asha Rao' }); const { id } = await conversation(c, phone);
  assert.equal((await has(c, id, /Pick Asha/)).type, 'interactive'); await say(c, phone, 'Yes', { replyId: 'yes' }); await has(c, id, /Your email/); await say(c, phone, 'nope'); await has(c, id, /Not an email/); await say(c, phone, 'asha@x.co'); await has(c, id, /Tagged asha@x.co/);
  const v = await until(async () => { const x = await c.get(`inbox/${id}`); return x.botPaused && x; }, 'handover'); assert.equal(v.contact.email, 'asha@x.co'); assert.deepEqual(v.contact.tags.map((t) => t.name), ['Bot lead']);
  const count = (await thread(c, id)).length; await say(c, phone, 'menu'); await until(async () => (await thread(c, id)).length > count); await new Promise((r) => setTimeout(r, 700)); assert.equal((await thread(c, id)).filter((m) => /Pick/.test(m.text ?? '')).length, 1, 'the bot stays quiet after handover');
  assert.ok(!(await thread(c, id)).some((m) => /Wrong/.test(m.text ?? '')));
});
test('a broken flow cannot go live and a loop stops itself', async () => {
  const c = await company(), bad = await c.post('flows', { name: 'Bad', triggerType: 'KEYWORD', graph: { nodes: [n('s', 'start')], edges: [] } }); assert.equal((await c.raw('POST', `flows/${bad.id}/active`, { active: true })).status, 400);
  const loop = await c.post('flows', { name: 'Loop', triggerType: 'KEYWORD', trigger: { keywords: ['loop'] }, graph: { nodes: [n('s', 'start'), n('a', 'attribute', { key: 'x', value: '1' })], edges: [e('s', 'a'), e('a', 'a')] } }); await c.post(`flows/${loop.id}/active`, { active: true });
  await say(c, mobile(), 'loop'); await until(async () => (await c.get(`flows/${loop.id}`)).stats.FAILED === 1, 'loop stopped');
});
test('an agent reply takes over from the bot; welcome and round-robin work', async () => {
  const c = await company(), phone = mobile(); await c.patch('company/settings', { welcome: { enabled: true, text: 'Welcome {{first_name}}!' }, autoAssign: 'ROUND_ROBIN' });
  await say(c, phone, 'hello', { name: 'Ravi K' }); const { id } = await conversation(c, phone); await has(c, id, /Welcome Ravi!/); assert.ok((await c.get(`inbox/${id}`)).assigneeId);
  await c.post(`inbox/${id}/messages`, { type: 'text', text: 'Agent here' }); assert.equal((await c.get(`inbox/${id}`)).botPaused, true); await c.patch(`inbox/${id}`, { status: 'RESOLVED' }); await say(c, phone, 'again'); await until(async () => (await c.get(`inbox/${id}`)).status === 'OPEN', 'reopened'); assert.equal((await c.get(`inbox/${id}`)).botPaused, false);
});
test('store events: signed Shopify webhook starts a wait, an order cancels it', async () => {
  const c = await company(), phone = mobile(), secret = 'shop-secret', i = await c.post('developer/integrations', { type: 'SHOPIFY', name: 'Shop', secret });
  const mk = async (name, trigger, nodes) => { const f = await c.post('flows', { name, triggerType: 'EVENT', trigger, graph: { nodes: [n('s', 'start'), ...nodes], edges: [e('s', nodes[0].id), ...nodes.slice(1).map((x, k) => e(nodes[k].id, x.id))] } }); await c.post(`flows/${f.id}/active`, { active: true }); return f; };
  const cart = await mk('Cart', { event: 'checkout.started', cancelOn: ['order.created'] }, [n('w', 'delay', { minutes: 60 }), n('m', 'message', { text: 'left' })]);
  const hook = (topic, body, sig) => { const raw = JSON.stringify(body); return fetch(i.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-shopify-topic': topic, 'x-shopify-webhook-id': uid(), 'x-shopify-hmac-sha256': sig ?? createHmac('sha256', secret).update(raw).digest('base64') }, body: raw }); };
  assert.equal((await hook('checkouts/create', {}, 'AAAA')).status, 403); const cust = { phone: `+${phone}`, customer: { first_name: 'Zed' } };
  assert.equal((await (await hook('checkouts/create', cust)).json()).flowsStarted, 1); assert.equal((await c.get(`flows/${cart.id}`)).stats.WAITING_TIME, 1);
  await hook('orders/create', { ...cust, name: '#9' }); assert.equal((await c.get(`flows/${cart.id}`)).stats.CANCELED, 1);
});
test('public API: keys, idempotency, campaigns, outgoing webhooks', async () => {
  const c = await company(), hits = [], srv = http.createServer((q, s) => { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => { hits.push({ h: q.headers, b }); s.end('ok'); }); }); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const wh = await c.post('developer/webhooks', { url: `http://127.0.0.1:${srv.address().port}/x`, events: ['message.status'] }), { key, id: keyId } = await c.post('developer/keys', { name: 'k' }), k = client(key), t = await template(c, { category: 'UTILITY' }), to = mobile();
    const body = { type: 'template', to, name: 'Api User', template: { name: t.name, values: { 'body.first_name': 'Api' } } }, h = { 'idempotency-key': uid() }, [a, b] = [await k.post('v1/messages', body, h), await k.post('v1/messages', body, h)]; assert.equal(a.id, b.id);
    const m = await until(async () => { const x = await k.get(`v1/messages/${a.id}`); return ['delivered', 'read'].includes(x.status) && x; }, 'delivery'); assert.ok(m.wamid);
    const hit = await until(() => hits.find((x) => JSON.parse(x.b).data.messageId === a.id), 'webhook'), [ts, v1] = hit.h['x-netvork-signature'].split(',').map((x) => x.split('=')[1]); assert.equal(v1, createHmac('sha256', wh.secret).update(`${ts}.${hit.b}`).digest('hex'));
    const cam = await c.post('campaigns', { name: 'OTP', kind: 'API', numberId: c.number.id, templateId: t.id }); await k.post(`v1/campaigns/${cam.id}/send`, { to, values: { 'body.first_name': 'Z' } }); await until(async () => (await c.get(`campaigns/${cam.id}`)).stats.delivered === 1, 'api campaign');
    assert.equal((await call(null, 'POST', 'v1/messages', body)).status, 401); assert.equal((await call(key, 'GET', 'contacts')).status, 401, 'API keys do not open the dashboard'); const other = client((await (await company()).post('developer/keys', { name: 'o' })).key); assert.equal((await other.raw('GET', `v1/messages/${a.id}`)).status, 404);
    await c.del(`developer/keys/${keyId}`); assert.equal((await k.raw('GET', 'v1/templates')).status, 401);
  } finally { srv.close(); srv.closeAllConnections(); }
});
test('chat links redirect and count', async () => { const c = await company({ sandbox: false }), l = await c.post('links', { name: 'Web', phone: '+91 98765 43210', message: 'Hi there' }), [row] = await c.get('links'), r = await fetch(row.url, { redirect: 'manual' }); assert.equal(r.headers.get('location'), 'https://wa.me/919876543210?text=Hi%20there'); assert.equal((await c.get('links'))[0].clicks, 1); assert.ok(l.code); });
