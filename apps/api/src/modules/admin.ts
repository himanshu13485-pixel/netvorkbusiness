import { BadRequestException, Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, Patch, Post, Query, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Prisma } from '@prisma/client';
import { parse } from 'csv-parse/sync';
import * as jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from '../core/config';
import { hashPassword, sha256, token } from '../core/crypto';
import { Entitlements } from '../core/entitlements';
import { Ctx, GetCtx, pageQuery, Platform, skipTake, zod } from '../core/http';
import { ALL_PLATFORM, FEATURES, LIMITS, PlatformPermission } from '../core/permissions';
import { Db } from '../core/prisma';
import { Queues } from '../core/queue';
import { Realtime } from '../core/realtime';
import { Audit, Mailer, Settings } from '../core/services';
import { AuthService, email } from './auth';
import { Billing } from './billing';
import { DAY, Tenants } from './tenants';
import { Wallets } from './wallet';
import { CreditLine, creditReady } from './whatsapp/credit';

const page = pageQuery;
type Page = z.infer<typeof pageQuery>;
const limits = z.object(Object.fromEntries(Object.keys(LIMITS).map((k) => [k, z.number().int().min(-1)])));
const planDto = z.object({
  key: z.string().regex(/^[a-z0-9_-]{2,30}$/, 'Use lowercase letters, numbers and dashes'), name: z.string().trim().min(1).max(60), description: z.string().max(300).nullish(), currency: z.string().length(3).toUpperCase().default('INR'),
  priceMonthly: z.number().min(0), priceYearly: z.number().min(0), trialDays: z.number().int().min(0).max(90), limits, features: z.array(z.enum(Object.keys(FEATURES) as [string, ...string[]])),
  isPublic: z.boolean(), isActive: z.boolean(), highlight: z.boolean(), sortOrder: z.number().int(),
});
const couponDto = z.object({ code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{3,30}$/), percentOff: z.number().min(1).max(100).nullish(), amountOff: z.number().positive().nullish(), maxRedemptions: z.number().int().positive().nullish(), planKeys: z.array(z.string()).default([]), expiresAt: z.iso.datetime().nullish(), isActive: z.boolean().default(true) }).refine((c) => !!c.percentOff !== !!c.amountOff, 'Set either a percentage or an amount');
const category = z.enum(['MARKETING', 'UTILITY', 'AUTHENTICATION', 'SERVICE']);
const rateDto = z.object({ currency: z.string().length(3).toUpperCase(), market: z.string().regex(/^\d{1,6}$/, 'Use the calling code, e.g. 91'), marketName: z.string().trim().min(1).max(80), category, rate: z.number().min(0).max(1000), effectiveFrom: z.iso.datetime(), source: z.string().max(200).nullish() });
const settingsDto = z.object({
  companyName: z.string().trim().min(1).max(120), supportEmail: z.union([z.email(), z.literal('')]), sellerAddress: z.string().max(500), sellerState: z.string().max(60), sellerGstin: z.union([z.string().regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/, 'GSTIN format is not valid'), z.literal('')]), invoicePrefix: z.string().regex(/^[A-Z0-9-]{1,10}$/),
  gstPercent: z.number().min(0).max(50), signupsEnabled: z.boolean(), requireEmailVerification: z.boolean(), defaultPlanKey: z.string(), defaultMessageBilling: z.enum(['DIRECT', 'WALLET']), defaultMarkupPercent: z.number().min(0).max(500), graceDays: z.number().int().min(0).max(60), minTopup: z.number().min(1),
}).partial();
const perms = z.array(z.enum(ALL_PLATFORM as [PlatformPermission, ...PlatformPermission[]]));

@Controller('admin')
export class AdminController {
  constructor(private db: Db, private ent: Entitlements, private audit: Audit, private mailer: Mailer, private settings: Settings, private wallets: Wallets, private billing: Billing, private tenants: Tenants, private auth: AuthService, private queues: Queues, private rt: Realtime, private credit: CreditLine) {}

  @Platform('companies.view') @Get('overview')
  async overview() {
    const since = new Date(Date.now() - 30 * DAY);
    const [subs, companies, suspended, signups, messages, revenue, daily, tickets] = await Promise.all([
      this.db.subscription.findMany({ where: { status: { in: ['ACTIVE', 'PAST_DUE', 'TRIALING'] } }, include: { plan: true } }),
      this.db.tenant.count({ where: { status: { not: 'CLOSED' } } }), this.db.tenant.count({ where: { status: 'SUSPENDED' } }), this.db.tenant.count({ where: { createdAt: { gte: since } } }),
      this.db.message.count({ where: { direction: 'OUT', createdAt: { gte: since } } }),
      this.db.payment.groupBy({ by: ['currency', 'purpose'], where: { status: 'PAID', provider: { not: 'TEST' }, paidAt: { gte: since } }, _sum: { amount: true } }),
      this.db.$queryRaw<any[]>`SELECT to_char(d,'YYYY-MM-DD') AS day, (SELECT count(*)::int FROM "Tenant" WHERE "createdAt">=d AND "createdAt"<d+interval '1 day') AS signups, (SELECT count(*)::int FROM "Message" WHERE "direction"='OUT' AND "createdAt">=d AND "createdAt"<d+interval '1 day') AS messages FROM generate_series(date_trunc('day', now() AT TIME ZONE 'UTC')-interval '29 days', date_trunc('day', now() AT TIME ZONE 'UTC'), '1 day') d ORDER BY 1`,
      this.db.ticket.count({ where: { status: 'OPEN' } }),
    ]);
    const mrr: Record<string, number> = {};
    for (const s of subs.filter((x) => x.status !== 'TRIALING')) mrr[s.plan.currency] = (mrr[s.plan.currency] ?? 0) + (s.interval === 'YEARLY' ? Number(s.plan.priceYearly) / 12 : Number(s.plan.priceMonthly));
    const byPlan = Object.entries(subs.reduce<Record<string, number>>((o, s) => ({ ...o, [s.plan.name]: (o[s.plan.name] ?? 0) + 1 }), {})).map(([name, count]) => ({ name, count }));
    return { companies, suspended, signups, messages, tickets, mrr, paying: subs.filter((s) => s.status !== 'TRIALING').length, trialing: subs.filter((s) => s.status === 'TRIALING').length, revenue: revenue.map((r) => ({ currency: r.currency, purpose: r.purpose, amount: r._sum.amount })), daily, byPlan };
  }

  // ── companies ──
  @Platform('companies.view') @Get('companies')
  async companies(@Query(zod(page.extend({ status: z.enum(['ACTIVE', 'SUSPENDED', 'CLOSED']).optional(), subscription: z.string().optional() }))) q: any) {
    const where: Prisma.TenantWhereInput = { status: q.status, ...(q.subscription ? { subscription: { status: q.subscription } } : {}), ...(q.q ? { OR: [{ name: { contains: q.q, mode: 'insensitive' } }, { memberships: { some: { user: { email: { contains: q.q, mode: 'insensitive' } } } } }] } : {}) };
    const [rows, total] = await Promise.all([this.db.tenant.findMany({ where, orderBy: { createdAt: 'desc' }, ...skipTake(q), include: { subscription: { include: { plan: true } }, wallet: true, memberships: { where: { role: { key: 'OWNER' } }, take: 1, include: { user: { select: { name: true, email: true } } } }, _count: { select: { memberships: true } } } }), this.db.tenant.count({ where })]);
    return { total, rows: rows.map((t) => ({ id: t.id, name: t.name, status: t.status, messageBilling: t.messageBilling, createdAt: t.createdAt, owner: t.memberships[0]?.user, members: t._count.memberships, plan: t.subscription?.plan.name, subscription: t.subscription?.status, periodEnd: t.subscription?.currentPeriodEnd, balance: t.wallet?.balance, currency: t.currency })) };
  }
  @Platform('companies.manage') @Post('companies')
  async create(@GetCtx() c: Ctx, @Body(zod(z.object({ company: z.string().trim().min(2).max(120), ownerName: z.string().trim().min(1).max(100), ownerEmail: email, planKey: z.string() }))) b: any) {
    const existing = await this.db.user.findUnique({ where: { email: b.ownerEmail } });
    const passwordHash = existing ? '' : await hashPassword(token());
    const { t, u } = await this.db.$transaction(async (tx) => {
      const u = existing ?? (await tx.user.create({ data: { email: b.ownerEmail, name: b.ownerName, passwordHash } }));
      return { u, t: await this.tenants.provision({ name: b.company, ownerId: u.id, planKey: b.planKey }, tx) };
    });
    const link = existing ? `${config.WEB_URL}/login` : await this.auth.passwordLink(u.id, 72);
    const emailed = await this.mailer.send(u.email, `${b.company} is ready on Netvork Business`, [`Hi ${u.name},`, 'Your company account has been created.'], { text: existing ? 'Sign in' : 'Choose your password', url: link });
    await this.audit.log(c, 'admin.company_created', 'Tenant', t.id, { name: b.company }, t.id); return { id: t.id, link, emailed };
  }
  @Platform('companies.view') @Get('companies/:id')
  async company(@Param('id') id: string) {
    const t = await this.db.tenant.findUnique({ where: { id }, include: { subscription: { include: { plan: true } }, wallet: true, memberships: { include: { user: { select: { id: true, name: true, email: true, lastLoginAt: true, isActive: true } }, role: true }, orderBy: { createdAt: 'asc' } } } });
    if (!t) throw new NotFoundException('Company not found');
    const [e, usage, accounts, payments, logs] = await Promise.all([this.ent.get(id), this.ent.usage(id), this.db.waAccount.findMany({ where: { tenantId: id }, select: { id: true, name: true, wabaId: true, status: true, statusDetail: true, driver: true, creditStatus: true, creditDetail: true, messagingLimit: true, numbers: { select: { displayPhone: true, verifiedName: true, quality: true } } } }), this.db.payment.findMany({ where: { tenantId: id }, orderBy: { createdAt: 'desc' }, take: 10 }), this.db.auditLog.findMany({ where: { tenantId: id }, orderBy: { createdAt: 'desc' }, take: 15 })]);
    return { ...t, defaultMarkupPercent: (await this.settings.get()).defaultMarkupPercent, usage, limits: e.limits, features: [...e.features], accounts, payments, logs };
  }
  @Platform('companies.manage') @Patch('companies/:id')
  async update(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(z.object({ status: z.enum(['ACTIVE', 'SUSPENDED', 'CLOSED']).optional(), suspendReason: z.string().max(300).nullish(), messageBilling: z.enum(['DIRECT', 'WALLET']).optional(), markupPercent: z.number().min(0).max(500).nullish(), adminNotes: z.string().max(5000).nullish() }))) b: any) {
    await this.db.tenant.update({ where: { id }, data: b });
    if (b.status && b.status !== 'ACTIVE') await this.db.campaign.updateMany({ where: { tenantId: id, status: 'RUNNING' }, data: { status: 'PAUSED', pauseReason: 'Company account suspended' } });
    // Never leave our credit line on an account whose messages we no longer charge for.
    if (b.messageBilling === 'DIRECT' || b.status === 'CLOSED') await this.credit.release({ tenantId: id });
    await this.audit.log(c, 'admin.company_updated', 'Tenant', id, { ...b, adminNotes: b.adminNotes === undefined ? undefined : '(changed)' }, id); return { ok: true };
  }
  @Platform('companies.manage') @Patch('companies/:id/subscription')
  async subscription(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(z.object({ planId: z.string().optional(), status: z.enum(['TRIALING', 'ACTIVE', 'EXPIRED', 'CANCELED']).optional(), interval: z.enum(['MONTHLY', 'YEARLY']).optional(), currentPeriodEnd: z.iso.datetime().optional(), limitOverrides: limits.partial().optional(), extraFeatures: z.array(z.enum(Object.keys(FEATURES) as [string, ...string[]])).optional() }))) b: any) {
    if (b.planId && !(await this.db.plan.findUnique({ where: { id: b.planId } }))) throw new BadRequestException('Plan not found');
    await this.db.subscription.update({ where: { tenantId: id }, data: { ...b, remindersSent: b.currentPeriodEnd ? [] : undefined } });
    await this.audit.log(c, 'admin.subscription_updated', 'Tenant', id, b, id); return { ok: true };
  }
  @Platform('finance.manage') @HttpCode(200) @Post('companies/:id/wallet')
  async wallet(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(z.object({ amount: z.number().refine((n) => n !== 0 && Math.abs(n) <= 10_000_000, 'Enter an amount'), reason: z.string().trim().min(3).max(200), requestId: z.string().min(8).max(80) }))) b: any) {
    const w = await this.db.$transaction((tx) => this.wallets.credit(tx, id, new Prisma.Decimal(b.amount), 'ADJUSTMENT', b.reason, `adj:${b.requestId}`, c.userId));
    await this.audit.log(c, 'admin.wallet_adjusted', 'Wallet', id, { amount: b.amount, reason: b.reason }, id); return { balance: w.balance };
  }
  @Platform('finance.manage') @HttpCode(200) @Post('companies/:id/credit/:accountId')
  async creditLine(@GetCtx() c: Ctx, @Param('id') id: string, @Param('accountId') accountId: string, @Body(zod(z.object({ action: z.enum(['share', 'revoke']) }))) b: any) {
    const a = await this.db.waAccount.findFirst({ where: { id: accountId, tenantId: id, driver: 'live' } });
    const t = await this.db.tenant.findUnique({ where: { id } });
    if (!a || !t) throw new NotFoundException('WhatsApp account not found');
    if (b.action === 'share') {
      if (t.messageBilling !== 'WALLET' || t.status !== 'ACTIVE') throw new BadRequestException('Only an active company that pays from the wallet can use your credit line');
      const why = await this.credit.share(accountId);
      if (why) throw new BadRequestException(why);
    } else await this.credit.release({ id: accountId });
    await this.audit.log(c, `admin.credit_${b.action}`, 'WaAccount', accountId, { wabaId: a.wabaId }, id); return { ok: true };
  }
  /** Records a bank transfer or cash payment and issues the invoice. */
  @Platform('finance.manage') @HttpCode(200) @Post('companies/:id/payment')
  async manual(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(z.discriminatedUnion('purpose', [z.object({ purpose: z.literal('SUBSCRIPTION'), planId: z.string(), interval: z.enum(['MONTHLY', 'YEARLY']), reference: z.string().trim().min(3).max(100) }), z.object({ purpose: z.literal('WALLET_TOPUP'), amount: z.number().positive(), reference: z.string().trim().min(3).max(100) })]))) b: any) {
    const t = await this.db.tenant.findUnique({ where: { id } });
    if (!t) throw new NotFoundException('Company not found');
    const ref = `manual:${id}:${b.reference}`;
    if (await this.db.payment.findUnique({ where: { providerRef: ref } })) throw new BadRequestException('A payment with this reference is already recorded');
    const q = b.purpose === 'SUBSCRIPTION' ? await this.billing.quote(t, b.planId, b.interval) : null;
    const top = q ? null : await this.billing.priceTopup(t, b.amount);
    const p = await this.db.payment.create({ data: { tenantId: id, provider: 'MANUAL', purpose: b.purpose, providerRef: ref, currency: t.currency, subtotal: (q ?? top)!.subtotal, discount: q?.discount ?? 0, tax: (q ?? top)!.tax, amount: (q ?? top)!.amount, details: (q ? { planId: b.planId, interval: b.interval, taxLines: q.taxLines, line: `${q.plan.name} plan, ${b.interval.toLowerCase()}` } : { taxLines: top!.taxLines, line: 'WhatsApp message credits' }) as any } });
    await this.billing.fulfil(p.id, b.reference, c.userId); return { ok: true, amount: p.amount };
  }
  /** Short, audited access to a company account. It never replaces the staff member's own sign-in. */
  @Platform('companies.impersonate') @HttpCode(200) @Post('companies/:id/impersonate')
  async impersonate(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(z.object({ reason: z.string().trim().min(5, 'Give a short reason').max(300) }))) b: any) {
    const m = await this.db.membership.findFirst({ where: { tenantId: id, isActive: true, role: { key: 'OWNER' }, user: { platformRole: null, isActive: true } } });
    if (!m) throw new BadRequestException('This company has no owner account that can be opened');
    const s = await this.db.session.create({ data: { userId: m.userId, activeTenantId: id, impersonatorId: c.userId, tokenHash: sha256(token()), ip: c.ip, expiresAt: new Date(Date.now() + 3_600_000) } });
    await this.audit.log(c, 'admin.impersonation_started', 'Tenant', id, { reason: b.reason }, id);
    await this.db.auditLog.create({ data: { tenantId: id, actorId: m.userId, impersonatorId: c.userId, action: 'support.access', meta: { reason: b.reason } } });
    return { accessToken: jwt.sign({ sid: s.id }, config.JWT_SECRET, { subject: m.userId, audience: 'access', expiresIn: '60m' }) };
  }

  // ── plans, coupons, prices ──
  @Platform('companies.view') @Get('plans') plans() { return this.db.plan.findMany({ orderBy: { sortOrder: 'asc' }, include: { _count: { select: { subs: true } } } }); }
  @Platform('plans.manage') @Post('plans') async addPlan(@GetCtx() c: Ctx, @Body(zod(planDto)) b: any) { const p = await this.db.plan.create({ data: b }); await this.audit.log(c, 'admin.plan_created', 'Plan', p.id, { key: b.key }); return p; }
  @Platform('plans.manage') @Patch('plans/:id') async editPlan(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(planDto.partial())) b: any) { const p = await this.db.plan.update({ where: { id }, data: b }); await this.audit.log(c, 'admin.plan_updated', 'Plan', id, b); return p; }
  @Platform('plans.manage') @Delete('plans/:id') async delPlan(@GetCtx() c: Ctx, @Param('id') id: string) { await this.db.plan.delete({ where: { id } }); await this.audit.log(c, 'admin.plan_deleted', 'Plan', id); return { ok: true }; }
  @Platform('plans.manage') @Get('coupons') coupons() { return this.db.coupon.findMany({ orderBy: { createdAt: 'desc' } }); }
  @Platform('plans.manage') @Post('coupons') async addCoupon(@GetCtx() c: Ctx, @Body(zod(couponDto)) b: any) { const r = await this.db.coupon.create({ data: b }); await this.audit.log(c, 'admin.coupon_created', 'Coupon', r.id, { code: b.code }); return r; }
  @Platform('plans.manage') @Patch('coupons/:id') async editCoupon(@Param('id') id: string, @Body(zod(z.object({ isActive: z.boolean() }))) b: any) { return this.db.coupon.update({ where: { id }, data: b }); }

  @Platform('finance.view') @Get('rates') rates() { return this.db.rateCard.findMany({ orderBy: [{ currency: 'asc' }, { marketName: 'asc' }, { category: 'asc' }, { effectiveFrom: 'desc' }] }); }
  @Platform('finance.manage') @Post('rates') async addRate(@GetCtx() c: Ctx, @Body(zod(rateDto)) b: any) { const r = await this.db.rateCard.create({ data: b }); this.wallets.clearRates(); await this.audit.log(c, 'admin.rate_added', 'RateCard', r.id, b); return r; }
  @Platform('finance.manage') @Delete('rates/:id') async delRate(@GetCtx() c: Ctx, @Param('id') id: string) { await this.db.rateCard.delete({ where: { id } }); this.wallets.clearRates(); await this.audit.log(c, 'admin.rate_deleted', 'RateCard', id); return { ok: true }; }
  /** Columns: currency, market, market_name, category, rate, effective_from (YYYY-MM-DD) */
  @Platform('finance.manage') @HttpCode(200) @Post('rates/import') @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024 } }))
  async importRates(@GetCtx() c: Ctx, @UploadedFile() f: Express.Multer.File) {
    if (!f) throw new BadRequestException('Choose a CSV file');
    let rows: any[]; try { rows = parse(f.buffer, { bom: true, columns: true, trim: true, skip_empty_lines: true }); } catch (e: any) { throw new BadRequestException(`The CSV could not be read: ${e.message}`); }
    const data = rows.map((r, i) => { const p = rateDto.safeParse({ currency: r.currency, market: r.market, marketName: r.market_name, category: String(r.category ?? '').toUpperCase(), rate: Number(r.rate), effectiveFrom: `${r.effective_from}T00:00:00Z`, source: f.originalname }); if (!p.success) throw new BadRequestException(`Row ${i + 2}: ${p.error.issues[0].path.join('.')} ${p.error.issues[0].message}`); return p.data; });
    await this.db.$transaction(data.map((d) => { const { currency, market, category: cat, effectiveFrom } = d, at = new Date(effectiveFrom); return this.db.rateCard.upsert({ where: { currency_market_category_effectiveFrom: { currency, market, category: cat, effectiveFrom: at } }, create: d, update: { rate: d.rate, marketName: d.marketName, source: d.source } }); }));
    this.wallets.clearRates(); await this.audit.log(c, 'admin.rates_imported', undefined, undefined, { rows: data.length }); return { imported: data.length };
  }
  private async names(ids: string[]) { return new Map((await this.db.tenant.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, name: true } })).map((t) => [t.id, t.name])); }
  @Platform('finance.view') @Get('payments')
  async payments(@Query(zod(page.extend({ status: z.enum(['CREATED', 'PAID', 'FAILED', 'REFUNDED']).optional() }))) q: any) {
    const where = { status: q.status }, [rows, total] = await Promise.all([this.db.payment.findMany({ where, orderBy: { createdAt: 'desc' }, ...skipTake(q) }), this.db.payment.count({ where })]), n = await this.names(rows.map((r) => r.tenantId));
    return { total, rows: rows.map((r) => ({ ...r, company: n.get(r.tenantId) })) };
  }
  @Platform('finance.view') @Get('invoices')
  async invoices(@Query(zod(page)) q: Page) {
    const where: Prisma.InvoiceWhereInput = q.q ? { number: { contains: q.q, mode: 'insensitive' } } : {}, [rows, total] = await Promise.all([this.db.invoice.findMany({ where, orderBy: { issuedAt: 'desc' }, ...skipTake(q) }), this.db.invoice.count({ where })]), n = await this.names(rows.map((r) => r.tenantId));
    return { total, rows: rows.map((r) => ({ ...r, company: n.get(r.tenantId) })) };
  }
  @Platform('finance.view') @Get('invoices/:id') async invoice(@Param('id') id: string) { const i = await this.db.invoice.findUnique({ where: { id } }); if (!i) throw new NotFoundException('Invoice not found'); return i; }

  // ── staff (super admin only) ──
  @Platform('SUPER') @Get('staff') staff() { return this.db.user.findMany({ where: { platformRole: { not: null } }, orderBy: { createdAt: 'asc' }, select: { id: true, name: true, email: true, platformRole: true, platformPermissions: true, isActive: true, lastLoginAt: true, totpEnabled: true } }); }
  @Platform('SUPER') @Post('staff')
  async addStaff(@GetCtx() c: Ctx, @Body(zod(z.object({ name: z.string().trim().min(1).max(100), email, permissions: perms }))) b: any) {
    if (await this.db.user.findUnique({ where: { email: b.email } })) throw new BadRequestException('This email already has an account. Use a separate staff email.');
    const u = await this.db.user.create({ data: { email: b.email, name: b.name, platformRole: 'SUB_ADMIN', platformPermissions: b.permissions, passwordHash: await hashPassword(token()) } });
    const link = await this.auth.passwordLink(u.id, 72), emailed = await this.mailer.send(u.email, 'Your Netvork Business admin account', [`Hi ${u.name},`, 'You have been given access to the admin panel.'], { text: 'Choose your password', url: link });
    await this.audit.log(c, 'admin.staff_created', 'User', u.id, { email: b.email, permissions: b.permissions }); return { id: u.id, link, emailed };
  }
  @Platform('SUPER') @Patch('staff/:id')
  async editStaff(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(z.object({ permissions: perms.optional(), isActive: z.boolean().optional(), platformRole: z.enum(['SUPER_ADMIN', 'SUB_ADMIN']).optional() }))) b: any) {
    if (id === c.userId) throw new BadRequestException('Ask another super admin to change your own access');
    const n = await this.db.user.updateMany({ where: { id, platformRole: { not: null } }, data: { platformPermissions: b.permissions, isActive: b.isActive, platformRole: b.platformRole } });
    if (!n.count) throw new NotFoundException('Staff member not found');
    if (b.isActive === false) await this.db.session.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    await this.audit.log(c, 'admin.staff_updated', 'User', id, b); return { ok: true };
  }

  // ── support, announcements, audit, system ──
  @Platform('support.manage') @Get('tickets')
  async tickets(@Query(zod(page.extend({ status: z.enum(['OPEN', 'WAITING', 'CLOSED']).optional() }))) q: any) {
    const where = { status: q.status }, [rows, total] = await Promise.all([this.db.ticket.findMany({ where, orderBy: { updatedAt: 'desc' }, ...skipTake(q) }), this.db.ticket.count({ where })]), n = await this.names(rows.map((r) => r.tenantId));
    return { total, rows: rows.map((r) => ({ ...r, company: n.get(r.tenantId) })) };
  }
  @Platform('support.manage') @Get('tickets/:id')
  async ticket(@Param('id') id: string) {
    const t = await this.db.ticket.findUnique({ where: { id }, include: { messages: { orderBy: { createdAt: 'asc' } } } });
    if (!t) throw new NotFoundException('Ticket not found');
    const users = await this.db.user.findMany({ where: { id: { in: t.messages.map((m) => m.authorId) } }, select: { id: true, name: true } });
    return { ...t, company: (await this.names([t.tenantId])).get(t.tenantId), messages: t.messages.map((m) => ({ ...m, author: users.find((u) => u.id === m.authorId)?.name })) };
  }
  @Platform('support.manage') @Post('tickets/:id/messages')
  async replyTicket(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(z.object({ body: z.string().trim().min(1).max(5000) }))) b: any) {
    const t = await this.db.ticket.update({ where: { id }, data: { status: 'WAITING' } });
    const m = await this.db.ticketMessage.create({ data: { ticketId: id, authorId: c.userId, isStaff: true, body: b.body } });
    await this.rt.notify(t.tenantId, { userId: t.createdBy, type: 'SUPPORT', title: 'Support replied', body: t.subject, link: `/app/support/${id}` }); return m;
  }
  @Platform('support.manage') @Patch('tickets/:id') async setTicket(@Param('id') id: string, @Body(zod(z.object({ status: z.enum(['OPEN', 'WAITING', 'CLOSED']) }))) b: any) { await this.db.ticket.update({ where: { id }, data: b }); return { ok: true }; }

  @Platform('announcements.manage') @Get('announcements') announcements() { return this.db.announcement.findMany({ orderBy: { createdAt: 'desc' }, take: 50 }); }
  @Platform('announcements.manage') @Post('announcements') async announce(@GetCtx() c: Ctx, @Body(zod(z.object({ title: z.string().trim().min(1).max(120), body: z.string().trim().min(1).max(2000), level: z.enum(['INFO', 'WARNING']).default('INFO'), endsAt: z.iso.datetime().nullish() }))) b: any) { const a = await this.db.announcement.create({ data: b }); await this.audit.log(c, 'admin.announced', 'Announcement', a.id, { title: b.title }); return a; }
  @Platform('announcements.manage') @Delete('announcements/:id') async unannounce(@Param('id') id: string) { await this.db.announcement.delete({ where: { id } }); return { ok: true }; }

  @Platform('audit.view') @Get('audit')
  async auditLog(@Query(zod(page)) q: Page) {
    const where: Prisma.AuditLogWhereInput = q.q ? { action: { contains: q.q, mode: 'insensitive' } } : {}, [rows, total] = await Promise.all([this.db.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, ...skipTake(q) }), this.db.auditLog.count({ where })]);
    const [n, users] = await Promise.all([this.names(rows.map((r) => r.tenantId).filter(Boolean) as string[]), this.db.user.findMany({ where: { id: { in: rows.flatMap((r) => [r.actorId, r.impersonatorId]).filter(Boolean) as string[] } }, select: { id: true, name: true } })]);
    const who = (id: string | null) => users.find((u) => u.id === id)?.name;
    return { total, rows: rows.map((r) => ({ ...r, company: r.tenantId && n.get(r.tenantId), actor: who(r.actorId) ?? 'System', impersonator: who(r.impersonatorId) })) };
  }
  @Platform('system.manage') @Get('settings') getSettings() { return this.settings.get(); }
  @Platform('system.manage') @Patch('settings')
  async setSettings(@GetCtx() c: Ctx, @Body(zod(settingsDto)) b: any) {
    if (b.defaultPlanKey && !(await this.db.plan.findUnique({ where: { key: b.defaultPlanKey } }))) throw new BadRequestException('Default plan not found');
    const s = await this.settings.set(b); await this.audit.log(c, 'admin.settings_updated', undefined, undefined, b); return s;
  }
  @Platform('system.manage') @Get('system')
  async system() {
    const hour = new Date(Date.now() - 3_600_000);
    const [creditPending, creditFailed, queues, failedWebhooks, pendingWebhooks, stuck, failedMessages, failures] = await Promise.all([this.db.waAccount.count({ where: { creditStatus: 'REVOKE_PENDING' } }), this.db.waAccount.count({ where: { creditStatus: 'FAILED' } }), this.queues.stats(), this.db.webhookEvent.count({ where: { status: 'FAILED' } }), this.db.webhookEvent.count({ where: { status: 'PENDING', createdAt: { lt: new Date(Date.now() - 60_000) } } }), this.db.message.count({ where: { status: 'QUEUED', createdAt: { lt: new Date(Date.now() - 300_000) } } }), this.db.message.count({ where: { status: 'FAILED', failedAt: { gte: hour } } }), this.db.webhookEvent.findMany({ where: { status: 'FAILED' }, orderBy: { createdAt: 'desc' }, take: 10, select: { id: true, error: true, createdAt: true, attempts: true, source: true } })]);
    return { creditPending, creditFailed, queues, failedWebhooks, pendingWebhooks, stuck, failedMessages, failures, config: { creditLine: creditReady(), meta: !!(config.META_APP_ID && config.META_APP_SECRET), embeddedSignup: !!config.META_CONFIG_ID, webhook: !!config.META_VERIFY_TOKEN, webhookUrl: `${config.API_URL}/api/webhooks/whatsapp`, graphVersion: config.META_GRAPH_VERSION, email: !!config.SMTP_HOST, razorpay: !!config.RAZORPAY_KEY_ID, stripe: !!config.STRIPE_SECRET_KEY, ai: !!config.ANTHROPIC_API_KEY, aiModel: config.AI_MODEL, sandbox: config.ALLOW_SANDBOX } };
  }
  @Platform('system.manage') @HttpCode(200) @Post('system/retry-webhooks')
  async retry() {
    const rows = await this.db.webhookEvent.findMany({ where: { status: 'FAILED' }, select: { id: true }, take: 1000 });
    await this.queues.addBulk('webhook', rows.map((r) => ({ data: { eventId: r.id } }))); return { queued: rows.length };
  }
}
