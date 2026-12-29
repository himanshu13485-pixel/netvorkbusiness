import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { admin, base, company, mobile, template, uid } from './helper.mjs';
test('subscriptions, GST, coupons, upgrades and renewals', async () => {
  const root = await admin(), c = await company({ planKey: 'starter', sandbox: false }), plans = await root.get('admin/plans'), P = (k) => plans.find((p) => p.key === k).id;
  assert.equal(Number((await c.post('billing/quote', { planId: P('starter'), interval: 'MONTHLY' })).tax), 0, 'no GSTIN, no GST');
  await root.patch('admin/settings', { sellerGstin: '07ABCDE1234F1Z5', sellerState: 'Delhi' });
  await c.patch('company', { billingState: 'delhi', gstin: '' }); let q = await c.post('billing/quote', { planId: P('starter'), interval: 'MONTHLY' }); assert.deepEqual(q.taxLines.map((l) => l.name), ['CGST', 'SGST']); assert.equal(Number(q.amount), 1178.82);
  await c.patch('company', { billingState: 'Kerala' }); const code = `C${uid()}`.toUpperCase(); await root.post('admin/coupons', { code, percentOff: 50, maxRedemptions: 1 }); q = await c.post('billing/quote', { planId: P('starter'), interval: 'MONTHLY', coupon: code }); assert.equal(q.taxLines[0].name, 'IGST'); assert.equal(Number(q.amount), 589.41);
  const p = await c.post('billing/subscribe', { planId: P('starter'), interval: 'MONTHLY', coupon: code, provider: 'TEST' }); await Promise.all([c.raw('POST', `billing/confirm/test/${p.paymentId}`), c.raw('POST', `billing/confirm/test/${p.paymentId}`)]);
  let s = (await c.get('billing')).subscription; assert.equal(s.status, 'ACTIVE'); const inv = await c.get('billing/invoices'); assert.equal(inv.total, 1, 'confirming twice bills once'); assert.match(inv.rows[0].number, /^NVB\/20\d\d-\d\d\/\d{5}$/);
  assert.equal((await c.raw('POST', 'billing/quote', { planId: P('starter'), interval: 'MONTHLY', coupon: code })).status, 400, 'coupon used up');
  const end = s.currentPeriodEnd, r = await c.post('billing/subscribe', { planId: P('starter'), interval: 'MONTHLY', provider: 'TEST' }); await c.post(`billing/confirm/test/${r.paymentId}`); s = (await c.get('billing')).subscription; assert.ok(new Date(s.currentPeriodEnd) - new Date(end) > 27 * 864e5, 'renewal adds to the paid time');
  q = await c.post('billing/quote', { planId: P('growth'), interval: 'MONTHLY' }); assert.ok(Number(q.credit) > 0 && Number(q.credit) <= 999);
});
test('new companies pay from the wallet by default', async () => {
  const c = await company({ billing: 'DEFAULT', sandbox: false }); assert.equal((await c.get('auth/me')).company.messageBilling, 'WALLET'); assert.equal((await c.get('analytics/home')).setup.wallet, false);
  const o = await c.get('channels/connect-options'); assert.equal(o.manual, false); assert.ok(o.embeddedSignup); const r = await c.raw('POST', 'channels/manual', { wabaId: '123', accessToken: 'x'.repeat(30) }); assert.equal(r.status, 400); assert.match(r.data.message, /Connect with Facebook/);
});
test('wallet top-ups and manual adjustments are idempotent', async () => {
  const root = await admin(), c = await company({ sandbox: false }); assert.equal((await c.raw('POST', 'billing/topup', { amount: 1000, provider: 'TEST' })).status, 400, 'companies billed by Meta have no wallet'); await root.patch(`admin/companies/${c.id}`, { messageBilling: 'WALLET' });
  const p = await c.post('billing/topup', { amount: 1000, provider: 'TEST' }); assert.equal(Number((await c.get('billing')).wallet.balance), 0); await c.post(`billing/confirm/test/${p.paymentId}`); await c.post(`billing/confirm/test/${p.paymentId}`); assert.equal(Number((await c.get('billing')).wallet.balance), 1000, 'credited before tax, once');
  const adj = { amount: -200, reason: 'correction', requestId: uid() + uid() }; await root.post(`admin/companies/${c.id}/wallet`, adj); assert.equal((await root.raw('POST', `admin/companies/${c.id}/wallet`, adj)).status, 409); assert.equal(Number((await c.get('billing')).wallet.balance), 800);
  const plan = (await root.get('admin/plans')).find((x) => x.key === 'pro'), man = { purpose: 'SUBSCRIPTION', planId: plan.id, interval: 'YEARLY', reference: `UTR${uid()}` }; await root.post(`admin/companies/${c.id}/payment`, man); assert.equal((await root.raw('POST', `admin/companies/${c.id}/payment`, man)).status, 400); assert.equal((await c.get('billing')).subscription.interval, 'YEARLY');
});
test('markup: platform default, own value per company, and custom decimals', async () => {
  const root = await admin(), c = await company({ billing: 'DEFAULT' }), P = `admin/companies/${c.id}`, was = (await root.get('admin/settings')).defaultMarkupPercent; await c.post('contacts', { phone: mobile(), optIn: 'OPTED_IN' }); const t = await template(c), cost = async () => (await c.post('campaigns/estimate', { audience: { type: 'ALL' }, templateId: t.id, numberId: c.number.id })).cost;
  try {
    await root.patch('admin/settings', { defaultMarkupPercent: 20 }); assert.equal((await root.get(P)).defaultMarkupPercent, 20); assert.equal(await cost(), '1.04');
    await root.patch(P, { markupPercent: 12.5 }); assert.equal(await cost(), '0.97'); await root.patch(P, { markupPercent: 0 }); assert.equal(await cost(), '0.86', 'zero is a real choice, not "use the default"'); await root.patch(P, { markupPercent: null }); assert.equal(await cost(), '1.04');
    assert.equal((await root.raw('PATCH', P, { markupPercent: -5 })).status, 400);
  } finally { await root.patch('admin/settings', { defaultMarkupPercent: was }); }
});
test('payment webhooks need a valid signature; payments are private', async () => {
  const [a, b] = [await company({ sandbox: false }), await company({ sandbox: false })], root = await admin(), plan = (await root.get('admin/plans')).find((x) => x.key === 'pro'), p = await a.post('billing/subscribe', { planId: plan.id, interval: 'MONTHLY', provider: 'TEST' });
  assert.equal((await b.raw('POST', `billing/confirm/test/${p.paymentId}`)).status, 404); const raw = JSON.stringify({ event: 'payment.captured', payload: {} }), hit = (s) => fetch(`${base}/api/webhooks/razorpay`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-signature': s }, body: raw });
  assert.equal((await hit('bad')).status, 400); assert.equal((await hit(createHmac('sha256', 'rzp-test').update(raw).digest('hex'))).status, 200); assert.equal((await fetch(`${base}/api/webhooks/stripe`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 400);
});
test('every admin and company page endpoint answers', async () => {
  const root = await admin(), c = await company();
  await Promise.all(['overview', 'companies', `companies/${c.id}`, 'plans', 'coupons', 'rates', 'payments', 'invoices', 'staff', 'tickets', 'announcements', 'audit', 'settings', 'system'].map((p) => root.get(`admin/${p}`)));
  const a = await c.get('analytics?days=7'); assert.equal(a.daily.length, 8);
  await Promise.all(['analytics/home', 'company', 'company/usage', 'company/members', 'company/roles', 'company/audit', 'company/announcements', 'notifications', 'tickets', 'ai', 'flows', 'links', 'inbox/canned', 'contacts/fields', 'contacts/segments', 'developer/webhooks', 'developer/integrations', 'channels/connect-options', 'auth/sessions', 'auth/catalog'].map((p) => c.get(p)));
});
