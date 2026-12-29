import { config } from './core/config';
import { Prisma, PrismaClient } from '@prisma/client';
import { hashPassword } from './core/crypto';
import { SYSTEM_ROLES } from './core/permissions';
import { defaultTenantSettings } from './modules/tenants';

const db = new PrismaClient();
const DEMO_PASSWORD = 'Demo-pass-2026'; // development only, see the check in demo()

async function platform() {
  // Starting prices are examples. Change them in Admin > Plans.
  const plans = [
    { key: 'starter', name: 'Starter', description: 'For small teams getting started', priceMonthly: 999, priceYearly: 9990, sortOrder: 1, features: ['campaigns'], limits: { users: 3, numbers: 1, contacts: 5000, messagesPerMonth: 10000, flows: 0, apiKeys: 0 } },
    { key: 'growth', name: 'Growth', description: 'Chatbots, API and store integrations', priceMonthly: 2499, priceYearly: 24990, sortOrder: 2, highlight: true, features: ['campaigns', 'flows', 'api', 'webhooks', 'integrations'], limits: { users: 10, numbers: 2, contacts: 50000, messagesPerMonth: 100000, flows: 10, apiKeys: 3 } },
    { key: 'pro', name: 'Pro', description: 'AI assistant, custom roles and higher limits', priceMonthly: 5999, priceYearly: 59990, sortOrder: 3, features: ['campaigns', 'flows', 'ai', 'api', 'webhooks', 'integrations', 'roles'], limits: { users: 30, numbers: 5, contacts: 250000, messagesPerMonth: 500000, flows: 50, apiKeys: 10 } },
    { key: 'enterprise', name: 'Enterprise', description: 'Custom limits and terms', priceMonthly: 0, priceYearly: 0, sortOrder: 4, isPublic: false, trialDays: 0, features: ['campaigns', 'flows', 'ai', 'api', 'webhooks', 'integrations', 'roles'], limits: { users: -1, numbers: -1, contacts: -1, messagesPerMonth: -1, flows: -1, apiKeys: -1 } },
  ];
  for (const p of plans) await db.plan.upsert({ where: { key: p.key }, create: p, update: {} });
  // India only, before GST. Taken from published summaries of Meta's INR card effective 1 Oct 2026.
  // Check against Meta's own rate card before billing customers; import other countries in Admin > Message prices.
  for (const [category, rate] of [['MARKETING', 0.8631], ['UTILITY', 0.115], ['AUTHENTICATION', 0.115], ['SERVICE', 0.115]] as const) {
    const k = { currency: 'INR', market: '91', category, effectiveFrom: new Date('2026-10-01T00:00:00Z') };
    await db.rateCard.upsert({ where: { currency_market_category_effectiveFrom: k }, create: { ...k, marketName: 'India', rate, source: 'Published summary, verify with Meta' }, update: {} });
  }
  const email = (process.env.SEED_ADMIN_EMAIL ?? 'admin@netvork.local').toLowerCase();
  if (!(await db.user.findFirst({ where: { platformRole: 'SUPER_ADMIN' } }))) {
    const pw = process.env.SEED_ADMIN_PASSWORD;
    if (!pw || pw.length < 10) throw new Error('Set SEED_ADMIN_PASSWORD (at least 10 characters) in .env first');
    await db.user.create({ data: { email, name: 'Platform Admin', platformRole: 'SUPER_ADMIN', emailVerifiedAt: new Date(), passwordHash: await hashPassword(pw) } });
    console.log(`Super admin: ${email} (password: SEED_ADMIN_PASSWORD in .env)`);
  }
}

async function demo() {
  if (config.isProd || (await db.tenant.findUnique({ where: { slug: 'demo-store' } }))) return;
  const passwordHash = await hashPassword(DEMO_PASSWORD), plan = await db.plan.findUniqueOrThrow({ where: { key: 'pro' } });
  const t = await db.tenant.create({ data: { name: 'Demo Store', slug: 'demo-store', messageBilling: 'WALLET', markupPercent: 10, billingState: 'Delhi', settings: { ...defaultTenantSettings, welcome: { enabled: true, text: 'Hi {{first_name}}, welcome to Demo Store. How can we help?' } } } });
  await db.role.createMany({ data: SYSTEM_ROLES.map((r) => ({ ...r, tenantId: t.id, isSystem: true })) });
  for (const [email, name, key] of [['owner@demo.local', 'Asha Mehta', 'OWNER'], ['manager@demo.local', 'Rahul Verma', 'MANAGER'], ['agent@demo.local', 'Neha Singh', 'AGENT']]) {
    const u = await db.user.upsert({ where: { email }, create: { email, name, passwordHash, emailVerifiedAt: new Date() }, update: {} });
    await db.membership.create({ data: { tenantId: t.id, userId: u.id, roleId: (await db.role.findFirstOrThrow({ where: { tenantId: t.id, key } })).id } });
  }
  const now = new Date();
  await db.subscription.create({ data: { tenantId: t.id, planId: plan.id, status: 'ACTIVE', currentPeriodStart: now, currentPeriodEnd: new Date(+now + 30 * 86_400_000) } });
  await db.wallet.create({ data: { tenantId: t.id, balance: 2000 } });
  await db.walletTransaction.create({ data: { tenantId: t.id, type: 'ADJUSTMENT', amount: 2000, balanceAfter: 2000, description: 'Demo credit', idemKey: `demo:${t.id}` } });
  const a = await db.waAccount.create({ data: { tenantId: t.id, wabaId: `9${Date.now()}`, name: 'Sandbox account', driver: 'sandbox', messagingLimit: 2000 } });
  await db.waNumber.create({ data: { tenantId: t.id, accountId: a.id, phoneNumberId: `8${Date.now()}`, displayPhone: '+1 555 010 2030', verifiedName: 'Demo Store (sandbox)', quality: 'GREEN', isDefault: true } });
  const tpl = (name: string, category: string, components: Prisma.InputJsonValue, parameterFormat = 'NAMED') => db.template.create({ data: { tenantId: t.id, accountId: a.id, name, language: 'en_US', category, status: 'APPROVED', metaId: String(1e14 + Math.floor(Math.random() * 1e14)), parameterFormat, components } });
  await tpl('festive_offer', 'MARKETING', [{ type: 'HEADER', format: 'TEXT', text: 'Festive sale is live' }, { type: 'BODY', text: 'Hi {{first_name}}, enjoy {{discount}} off everything this week. Tap below to shop.', example: { body_text_named_params: [{ param_name: 'first_name', example: 'Asha' }, { param_name: 'discount', example: '20%' }] } }, { type: 'FOOTER', text: 'Reply STOP to opt out' }, { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Shop now', url: 'https://example.com/sale' }, { type: 'QUICK_REPLY', text: 'Not interested' }] }]);
  await tpl('order_update', 'UTILITY', [{ type: 'BODY', text: 'Hi {{first_name}}, your order {{order_number}} is {{status}}. Thank you for shopping with us.', example: { body_text_named_params: [{ param_name: 'first_name', example: 'Asha' }, { param_name: 'order_number', example: '#1042' }, { param_name: 'status', example: 'on its way' }] } }]);
  await tpl('login_code', 'AUTHENTICATION', [{ type: 'BODY', add_security_recommendation: true }, { type: 'FOOTER', code_expiration_minutes: 10 }, { type: 'BUTTONS', buttons: [{ type: 'OTP', otp_type: 'COPY_CODE' }] }], 'POSITIONAL');
  const tags = await Promise.all([['VIP', '#b45309'], ['New lead', '#0b6e5f'], ['Repeat buyer', '#4338ca']].map(([name, color]) => db.tag.create({ data: { tenantId: t.id, name, color } })));
  await db.customField.create({ data: { tenantId: t.id, key: 'city', label: 'City' } });
  const names = ['Aarav Sharma', 'Diya Patel', 'Kabir Khan', 'Meera Iyer', 'Rohan Gupta', 'Sara Thomas', 'Vikram Rao', 'Zoya Ali', 'Ishaan Joshi', 'Tara Nair', 'Dev Malhotra', 'Anika Bose'], cities = ['Delhi', 'Mumbai', 'Bengaluru', 'Kochi'];
  for (const [i, name] of names.entries()) {
    // Placeholder numbers: the sandbox never contacts anyone.
    const c = await db.contact.create({ data: { tenantId: t.id, name, phone: `9199900${String(i + 1).padStart(5, '0')}`, attributes: { city: cities[i % 4] }, optIn: i === 10 ? 'OPTED_OUT' : i === 11 ? 'UNKNOWN' : 'OPTED_IN', optInAt: i < 10 ? now : null, optInSource: i < 10 ? 'WEBSITE' : null, source: 'IMPORT' } });
    await db.contactTag.create({ data: { contactId: c.id, tagId: tags[i % 3].id } });
  }
  await db.cannedReply.createMany({ data: [{ tenantId: t.id, shortcut: 'hours', text: 'We are open Monday to Friday, 9 am to 6 pm.' }, { tenantId: t.id, shortcut: 'returns', text: 'You can return any item within 7 days of delivery. Would you like me to start a return?' }] });
  const n = (id: string, type: string, x: number, y: number, data: object = {}) => ({ id, type, position: { x, y }, data }), e = (source: string, target: string, sourceHandle?: string) => ({ id: `${source}-${sourceHandle ?? ''}-${target}`, source, target, sourceHandle });
  await db.flow.create({ data: { tenantId: t.id, name: 'Main menu', isActive: true, triggerType: 'KEYWORD', trigger: { keywords: ['menu', 'help'], match: 'contains' }, graph: { nodes: [n('start', 'start', 0, 120), n('menu', 'buttons', 260, 80, { text: 'Hi {{first_name}}, what do you need?', buttons: [{ id: 'track', title: 'Track order' }, { id: 'human', title: 'Talk to us' }] }), n('ask', 'question', 600, 0, { text: 'Please send your order number.', saveTo: 'order_number', kind: 'text' }), n('ok', 'message', 940, 0, { text: 'Thanks. We are checking order {{order_number}} and will reply shortly.' }), n('agent', 'assign', 1280, 120, {})], edges: [e('start', 'menu'), e('menu', 'ask', 'track'), e('menu', 'agent', 'human'), e('ask', 'ok'), e('ok', 'agent')] } } });
  await db.flow.create({ data: { tenantId: t.id, name: 'Abandoned cart reminder', triggerType: 'EVENT', trigger: { event: 'checkout.started', cancelOn: ['order.created'] }, graph: { nodes: [n('start', 'start', 0, 0), n('wait', 'delay', 260, 0, { minutes: 60 }), n('say', 'message', 520, 0, { text: 'Hi {{first_name}}, you left something in your cart. Finish here: {{checkout_url}}' })], edges: [e('start', 'wait'), e('wait', 'say')] } } });
  await db.knowledgeDoc.create({ data: { tenantId: t.id, title: 'Returns and delivery', content: 'Returns are accepted within 7 days of delivery for unused items. Refunds reach the original payment method in 5 to 7 working days. Delivery takes 3 to 5 working days in India. Delivery is free above INR 999, otherwise INR 79.' } });
  console.log('Demo company: owner@demo.local, manager@demo.local, agent@demo.local (password: DEMO_PASSWORD in apps/api/src/seed.ts)');
}
platform().then(demo).then(() => db.$disconnect()).catch(async (e) => { console.error(e.message ?? e); await db.$disconnect(); process.exit(1); });
