import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const r = createRequire(import.meta.url);
const { isPrivateIp } = r('../dist/core/net.js'), cr = r('../dist/core/crypto.js'), tu = r('../dist/modules/whatsapp/template-util.js');
const { addPeriod, financialYear } = r('../dist/modules/billing.js'), { isOpen, fill, validateFlow, test: rules } = r('../dist/modules/flows.js');
const { normalizePhone } = r('../dist/modules/contacts.js'), { parseInbound } = r('../dist/modules/whatsapp/inbound.js'), { parseLimit } = r('../dist/modules/whatsapp/graph.js'), { mapStoreEvent } = r('../dist/modules/developer.js');

test('private addresses are blocked', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '169.254.169.254', '172.20.0.1', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1', '64:ff9b::a00:1', '2002:7f00:1::']) assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '2606:4700::1111']) assert.equal(isPrivateIp(ip), false, ip);
});
test('encryption round-trips and detects tampering', () => {
  const e = cr.encrypt('secret'); assert.equal(cr.decrypt(e), 'secret'); assert.notEqual(e, cr.encrypt('secret'));
  const b = Buffer.from(e.slice(3), 'base64url'); b[b.length - 1] ^= 1; assert.throws(() => cr.decrypt(`v1.${b.toString('base64url')}`));
});
test('TOTP matches the RFC 6238 vectors', () => {
  const s = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; assert.equal(cr.totpAt(s, Math.floor(59 / 30)), '287082'); assert.equal(cr.totpAt(s, Math.floor(1111111109 / 30)), '081804');
});
test('billing dates and financial year', () => {
  assert.equal(addPeriod(new Date('2027-01-31T00:00:00Z'), 'MONTHLY').toISOString().slice(0, 10), '2027-02-28');
  assert.equal(addPeriod(new Date('2028-02-29T00:00:00Z'), 'YEARLY').toISOString().slice(0, 10), '2029-02-28');
  assert.equal(financialYear(new Date('2027-03-31T18:29:00Z')), '2026-27'); assert.equal(financialYear(new Date('2027-03-31T18:31:00Z')), '2027-28');
});
test('phone numbers are normalised', () => {
  assert.equal(normalizePhone('98765 43210'), '919876543210'); assert.equal(normalizePhone('+91-98765-43210'), '919876543210'); assert.equal(normalizePhone('919876543210'), '919876543210'); assert.equal(normalizePhone('+1 415 555 2671'), '14155552671'); assert.equal(normalizePhone('12345'), null);
});
test('template payloads', () => {
  const input = { accountId: 'a', name: 'x', language: 'en', category: 'MARKETING', header: { format: 'TEXT', text: 'Sale {{day}}' }, body: 'Hi {{name}}, code {{code}} is ready.', footer: 'Bye', buttons: [{ type: 'URL', text: 'Go', url: 'https://x.com/{{1}}', example: ['a'] }], examples: { 'body.name': 'A', 'body.code': 'B', 'header.day': 'Mon' } };
  assert.equal(tu.templateDto.safeParse(input).success, true);
  const { components, parameterFormat } = tu.toComponents(input); assert.equal(parameterFormat, 'NAMED');
  const t = { components, category: 'MARKETING', parameterFormat };
  assert.deepEqual(tu.templateParams(t).map((p) => p.key), ['header.day', 'body.name', 'body.code', 'button.0']);
  const s = tu.buildSend(t, { 'header.day': 'Tue', 'body.name': 'Asha\nR', 'body.code': 'Z', 'button.0': 'p q' });
  assert.deepEqual(s[1].parameters[0], { type: 'text', parameter_name: 'name', text: 'Asha R' }); assert.equal(s[2].parameters[0].text, 'p%20q');
  assert.throws(() => tu.buildSend(t, { 'body.name': 'x' }));
  for (const [body, why] of [['{{1}} hello', 'starts with variable'], ['Hi {{1}} and {{3}} ok', 'gap'], ['Hi {{1}} and {{b}} ok', 'mixed']]) assert.equal(tu.templateDto.safeParse({ ...input, header: null, buttons: [], body, examples: { 'body.1': 'a', 'body.3': 'b', 'body.b': 'c' } }).success, false, why);
  const pos = tu.toComponents({ ...input, header: null, buttons: [], body: 'A {{2}} B {{1}} C', examples: { 'body.1': 'one', 'body.2': 'two' } });
  assert.deepEqual(pos.components[0].example.body_text, [['one', 'two']]);
});
test('business hours, including overnight', () => {
  const s = { hours: { mon: ['09:00', '18:00'], tue: ['22:00', '06:00'], wed: null } };
  assert.equal(isOpen(s, 'Asia/Kolkata', new Date('2026-12-28T04:00:00Z')), true); assert.equal(isOpen(s, 'Asia/Kolkata', new Date('2026-12-28T13:00:00Z')), false);
  assert.equal(isOpen(s, 'UTC', new Date('2026-12-29T23:00:00Z')), true); assert.equal(isOpen(s, 'UTC', new Date('2026-12-30T10:00:00Z')), false);
});
test('flow text, rules and validation', () => {
  const c = { name: 'Asha Rao', phone: '91', email: null, attributes: { city: 'Delhi' } };
  assert.equal(fill('{{first_name}} {{city}} {{order.id}} {{nope|friend}}', c, { order: { id: 7 } }), 'Asha Delhi 7 friend');
  assert.equal(rules([{ field: 'city', op: 'is', value: 'delhi' }, { field: 'tag', op: 'is', value: 'vip' }], 'ALL', c, ['VIP'], {}), true); assert.equal(rules([{ field: 'total', op: 'gt', value: '9' }], 'ALL', c, [], { total: '10' }), true);
  assert.ok(validateFlow({ triggerType: 'KEYWORD', trigger: {}, graph: { nodes: [], edges: [] } }).length >= 2);
});
test('inbound parsing, limits, store events', () => {
  assert.deepEqual(parseInbound({ type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'a', title: 'Yes' } } }), { type: 'interactive', text: 'Yes', content: { replyId: 'a' } });
  assert.equal(parseInbound({ type: 'weird' }).type, 'unsupported');
  assert.equal(parseLimit('TIER_250'), 250); assert.equal(parseLimit('TIER_10K'), 10000); assert.equal(parseLimit('TIER_UNLIMITED'), null); assert.equal(parseLimit(undefined), undefined);
  assert.equal(mapStoreEvent('SHOPIFY', 'orders/create', { name: '#1', customer: { first_name: 'A', phone: '+919876543210' } }).event, 'order.created'); assert.equal(mapStoreEvent('SHOPIFY', 'products/create', {}), null);
});
