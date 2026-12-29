import { BadRequestException, Body, Controller, Get, HttpCode, Injectable, Logger, NotFoundException, Param, Post, Query, Req } from '@nestjs/common';
import { BillingInterval, Payment, Plan, Prisma, Subscription, Tenant } from '@prisma/client';
import type { Request } from 'express';
import { z } from 'zod';
import { config } from '../core/config';
import { hmac, safeEqual, token } from '../core/crypto';
import { AllowExpired, Can, Ctx, GetCtx, pageQuery, Public, skipTake, zod } from '../core/http';
import { Db } from '../core/prisma';
import { Realtime } from '../core/realtime';
import { Audit, Mailer, Settings } from '../core/services';
import { DAY } from './tenants';
import { Wallets } from './wallet';

const D = Prisma.Decimal;
type Dec = Prisma.Decimal;
const money = (v: Dec) => v.toDecimalPlaces(2, D.ROUND_HALF_UP);
export function addPeriod(from: Date, interval: BillingInterval) {
  const d = new Date(from), day = d.getUTCDate();
  if (interval === 'YEARLY') d.setUTCFullYear(d.getUTCFullYear() + 1); else d.setUTCMonth(d.getUTCMonth() + 1);
  if (d.getUTCDate() !== day) d.setUTCDate(0); // 31 Jan + 1 month = end of Feb
  return d;
}
/** Indian financial year, used in invoice numbers: "2026-27". */
export function financialYear(d = new Date()) {
  const ist = new Date(+d + 5.5 * 3_600_000);
  const y = ist.getUTCMonth() >= 3 ? ist.getUTCFullYear() : ist.getUTCFullYear() - 1;
  return `${y}-${String((y + 1) % 100).padStart(2, '0')}`;
}

@Injectable()
export class Billing {
  private log = new Logger('Billing');
  constructor(private db: Db, private settings: Settings, private wallets: Wallets, private audit: Audit, private rt: Realtime, private mailer: Mailer) {}

  providers() {
    return [
      ...(config.RAZORPAY_KEY_ID && config.RAZORPAY_KEY_SECRET ? ['RAZORPAY'] : []),
      ...(config.STRIPE_SECRET_KEY ? ['STRIPE'] : []),
      ...(!config.isProd ? ['TEST'] : []),
    ];
  }

  private async tax(tenant: Tenant, taxable: Dec) {
    const s = await this.settings.get();
    // Only a GST-registered seller may charge GST, and exports are zero-rated.
    if (!s.sellerGstin || tenant.country !== 'IN') return { tax: new D(0), lines: [] as { name: string; percent: number; amount: string }[] };
    const tax = money(taxable.mul(s.gstPercent).div(100));
    const same = !!tenant.billingState && tenant.billingState.trim().toLowerCase() === s.sellerState.trim().toLowerCase();
    if (!same) return { tax, lines: [{ name: 'IGST', percent: s.gstPercent, amount: tax.toFixed(2) }] };
    const half = money(tax.div(2));
    return { tax, lines: [{ name: 'CGST', percent: s.gstPercent / 2, amount: half.toFixed(2) }, { name: 'SGST', percent: s.gstPercent / 2, amount: tax.sub(half).toFixed(2) }] };
  }

  /** Works out what a plan purchase costs right now, including unused credit from the current plan. */
  async quote(tenant: Tenant, planId: string, interval: BillingInterval, code?: string) {
    const plan = await this.db.plan.findFirst({ where: { id: planId, isActive: true } });
    if (!plan) throw new NotFoundException('Plan not found');
    if (plan.currency !== tenant.currency) throw new BadRequestException(`This plan is priced in ${plan.currency}`);
    const sub = await this.db.subscription.findUnique({ where: { tenantId: tenant.id }, include: { plan: true } });
    const priceOf = (p: Plan, i: BillingInterval) => (i === 'YEARLY' ? p.priceYearly : p.priceMonthly);
    const price = priceOf(plan, interval);
    if (price.lte(0)) throw new BadRequestException('Contact us to activate this plan');
    const now = Date.now();
    const paid = sub?.status === 'ACTIVE' && +sub.currentPeriodEnd > now;
    const renewal = !!paid && sub!.planId === plan.id && sub!.interval === interval;
    let credit = new D(0);
    if (paid && !renewal) {
      const span = +sub!.currentPeriodEnd - +sub!.currentPeriodStart;
      credit = money(priceOf(sub!.plan, sub!.interval).mul(Math.min(1, (+sub!.currentPeriodEnd - now) / span)));
      if (credit.gte(price)) throw new BadRequestException(`Your current plan is already paid until ${sub!.currentPeriodEnd.toISOString().slice(0, 10)}. Switch to this plan when it ends.`);
    }
    let couponOff = new D(0);
    if (code) {
      const cp = await this.db.coupon.findUnique({ where: { code: code.toUpperCase() } });
      if (!cp || !cp.isActive || (cp.expiresAt && cp.expiresAt < new Date()) || (cp.maxRedemptions !== null && cp.redemptions >= cp.maxRedemptions) || (cp.planKeys.length && !cp.planKeys.includes(plan.key)))
        throw new BadRequestException('This coupon is not valid for this plan');
      const base = price.sub(credit);
      couponOff = money(D.min(base, cp.percentOff ? base.mul(cp.percentOff).div(100) : cp.amountOff ?? new D(0)));
    }
    const discount = credit.add(couponOff);
    const { tax, lines } = await this.tax(tenant, price.sub(discount));
    return { plan, interval, renewal, subtotal: price, credit, couponOff, coupon: code?.toUpperCase(), discount, tax, taxLines: lines, amount: price.sub(discount).add(tax), currency: plan.currency };
  }

  async createSubscriptionPayment(tenant: Tenant, provider: string, planId: string, interval: BillingInterval, code?: string) {
    const q = await this.quote(tenant, planId, interval, code);
    return this.createPayment(tenant, provider, 'SUBSCRIPTION', q, { planId, interval, coupon: q.coupon, taxLines: q.taxLines, line: `${q.plan.name} plan, ${interval.toLowerCase()}` });
  }
  async createTopup(tenant: Tenant, provider: string, amount: number) {
    const min = (await this.settings.get()).minTopup;
    if (amount < min) throw new BadRequestException(`The minimum top-up is ${tenant.currency} ${min}`);
    const q = await this.priceTopup(tenant, amount);
    return this.createPayment(tenant, provider, 'WALLET_TOPUP', { ...q, discount: new D(0), currency: tenant.currency }, { taxLines: q.taxLines, line: 'WhatsApp message credits' });
  }
  async priceTopup(tenant: Tenant, amount: number) {
    const subtotal = money(new D(amount)), { tax, lines } = await this.tax(tenant, subtotal);
    return { subtotal, tax, taxLines: lines, amount: subtotal.add(tax) };
  }

  private async createPayment(tenant: Tenant, provider: string, purpose: string, a: { subtotal: Dec; discount: Dec; tax: Dec; amount: Dec; currency: string }, details: object) {
    if (!this.providers().includes(provider)) throw new BadRequestException('This payment method is not available');
    const p = await this.db.payment.create({ data: { tenantId: tenant.id, provider, purpose, currency: a.currency, subtotal: a.subtotal, discount: a.discount, tax: a.tax, amount: a.amount, details: details as object } });
    if (a.amount.lte(0)) { await this.fulfil(p.id, 'FREE'); return { paymentId: p.id, provider, paid: true }; }
    const minor = a.amount.mul(100).toFixed(0);
    if (provider === 'RAZORPAY') {
      const o = await this.call('https://api.razorpay.com/v1/orders', { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(`${config.RAZORPAY_KEY_ID}:${config.RAZORPAY_KEY_SECRET}`).toString('base64')}` },
        JSON.stringify({ amount: Number(minor), currency: a.currency, receipt: p.id, notes: { paymentId: p.id } }));
      await this.db.payment.update({ where: { id: p.id }, data: { providerRef: o.id } });
      return { paymentId: p.id, provider, keyId: config.RAZORPAY_KEY_ID, orderId: o.id, amount: minor, currency: a.currency };
    }
    if (provider === 'STRIPE') {
      const form = new URLSearchParams({
        mode: 'payment', client_reference_id: p.id, 'metadata[paymentId]': p.id, 'line_items[0][quantity]': '1',
        'line_items[0][price_data][currency]': a.currency.toLowerCase(), 'line_items[0][price_data][unit_amount]': minor,
        'line_items[0][price_data][product_data][name]': (details as any).line,
        success_url: `${config.WEB_URL}/app/billing?payment=done`, cancel_url: `${config.WEB_URL}/app/billing?payment=canceled`,
      });
      const o = await this.call('https://api.stripe.com/v1/checkout/sessions', { 'content-type': 'application/x-www-form-urlencoded', authorization: `Bearer ${config.STRIPE_SECRET_KEY}`, 'idempotency-key': p.id }, form.toString());
      await this.db.payment.update({ where: { id: p.id }, data: { providerRef: o.id } });
      return { paymentId: p.id, provider, url: o.url };
    }
    await this.db.payment.update({ where: { id: p.id }, data: { providerRef: `test_${token(9)}` } });
    return { paymentId: p.id, provider, test: true, amount: a.amount.toFixed(2), currency: a.currency };
  }
  private async call(url: string, headers: Record<string, string>, body: string) {
    const r = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(20_000) });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) { this.log.error(`Payment provider ${r.status}: ${JSON.stringify(j).slice(0, 500)}`); throw new BadRequestException('The payment provider rejected the request. Please try again.'); }
    return j;
  }

  /** The only place that turns a payment into value. The status change guarantees it runs once. */
  async fulfil(paymentId: string, paymentRef: string, actorId?: string) {
    const result = await this.db.$transaction(async (tx) => {
      const won = await tx.payment.updateMany({ where: { id: paymentId, status: { in: ['CREATED', 'FAILED'] } }, data: { status: 'PAID', paidAt: new Date(), paymentRef } });
      if (!won.count) return null;
      const p = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
      const d = p.details as any;
      if (p.purpose === 'WALLET_TOPUP') await this.wallets.credit(tx, p.tenantId, p.subtotal, 'TOPUP', `Top-up (${p.provider.toLowerCase()})`, `pay:${p.id}`, actorId);
      else {
        const sub = await tx.subscription.findUniqueOrThrow({ where: { tenantId: p.tenantId } });
        const now = new Date();
        const renew = sub.planId === d.planId && sub.interval === d.interval && ['ACTIVE', 'PAST_DUE'].includes(sub.status) && sub.currentPeriodEnd > now;
        const start = renew ? sub.currentPeriodStart : now;
        await tx.subscription.update({
          where: { id: sub.id },
          data: { planId: d.planId, interval: d.interval, status: 'ACTIVE', currentPeriodStart: start, currentPeriodEnd: addPeriod(renew ? sub.currentPeriodEnd : now, d.interval), cancelAtPeriodEnd: false, remindersSent: [] },
        });
        if (d.coupon) await tx.coupon.updateMany({ where: { code: d.coupon }, data: { redemptions: { increment: 1 } } });
      }
      await this.invoice(tx, p);
      return p;
    });
    if (result) {
      await this.audit.log({ userId: actorId }, 'payment.received', 'Payment', result.id, { amount: result.amount, currency: result.currency, purpose: result.purpose, provider: result.provider }, result.tenantId);
      await this.rt.notify(result.tenantId, { type: 'PAYMENT', title: 'Payment received', body: `${result.currency} ${result.amount.toFixed(2)}`, link: '/app/billing' });
    }
    return result;
  }
  private async invoice(tx: Prisma.TransactionClient, p: Payment) {
    const [s, t] = [await this.settings.get(), await tx.tenant.findUniqueOrThrow({ where: { id: p.tenantId } })];
    const fy = financialYear();
    // The row lock on this counter keeps numbers sequential without gaps.
    const n = await tx.usageCounter.upsert({ where: { tenantId_period_metric: { tenantId: 'platform', period: fy, metric: 'invoice' } }, create: { tenantId: 'platform', period: fy, metric: 'invoice', value: 1 }, update: { value: { increment: 1 } } });
    const d = p.details as any;
    await tx.invoice.create({
      data: {
        tenantId: p.tenantId, paymentId: p.id, number: `${s.invoicePrefix}/${fy}/${String(n.value).padStart(5, '0')}`, currency: p.currency, subtotal: p.subtotal, discount: p.discount, tax: p.tax, total: p.amount,
        lines: [{ description: d.line ?? p.purpose, amount: p.subtotal.toFixed(2) }], taxLines: d.taxLines ?? [],
        seller: { name: s.companyName, address: s.sellerAddress, state: s.sellerState, gstin: s.sellerGstin, email: s.supportEmail },
        buyer: { name: t.billingName || t.name, address: t.billingAddress, state: t.billingState, gstin: t.gstin, email: t.billingEmail },
      },
    });
  }

  /** Runs hourly: trial end, renewal reminders, grace period, expiry. */
  async lifecycle(now = new Date()) {
    const grace = (await this.settings.get()).graceDays;
    const subs = await this.db.subscription.findMany({ where: { status: { in: ['TRIALING', 'ACTIVE', 'PAST_DUE'] }, currentPeriodEnd: { lt: new Date(+now + 7 * DAY) } }, include: { tenant: true, plan: true } });
    for (const s of subs) {
      const left = +s.currentPeriodEnd - +now;
      let status: Subscription['status'] | null = null;
      if (left <= 0) {
        if (s.cancelAtPeriodEnd) status = 'CANCELED';
        else if (s.status === 'TRIALING' || left < -grace * DAY) status = 'EXPIRED';
        else if (s.status === 'ACTIVE') status = 'PAST_DUE';
      }
      if (status && status !== s.status) {
        const won = await this.db.subscription.updateMany({ where: { id: s.id, status: s.status, currentPeriodEnd: s.currentPeriodEnd }, data: { status } });
        if (won.count) await this.tell(s.tenant, status === 'PAST_DUE' ? `Your ${s.plan.name} plan is due. Renew within ${grace} days to avoid interruption.` : `Your ${s.plan.name} ${s.status === 'TRIALING' ? 'trial' : 'plan'} has ended. Renew to keep sending messages.`);
        continue;
      }
      const mark = left > 0 && !s.cancelAtPeriodEnd ? ['1', '3', '7'].find((d) => left <= Number(d) * DAY) : undefined;
      if (mark && !s.remindersSent.includes(mark)) {
        await this.db.subscription.update({ where: { id: s.id }, data: { remindersSent: { push: mark } } });
        await this.tell(s.tenant, `Your ${s.plan.name} ${s.status === 'TRIALING' ? 'trial' : 'plan'} ends on ${s.currentPeriodEnd.toISOString().slice(0, 10)}.`);
      }
    }
  }
  private async tell(t: Tenant, text: string) {
    await this.rt.notify(t.id, { type: 'SUBSCRIPTION', title: 'Subscription', body: text, link: '/app/billing' });
    const owners = await this.db.membership.findMany({ where: { tenantId: t.id, isActive: true, role: { key: 'OWNER' } }, include: { user: true } });
    for (const o of owners) await this.mailer.send(o.user.email, 'About your Netvork Business subscription', [text], { text: 'Open billing', url: `${config.WEB_URL}/app/billing` });
  }

  verifyRazorpay(orderId: string, paymentId: string, sig: string) { return safeEqual(hmac(config.RAZORPAY_KEY_SECRET, `${orderId}|${paymentId}`), sig); }
}

const provider = z.enum(['RAZORPAY', 'STRIPE', 'TEST']);
const planChoice = z.object({ planId: z.string(), interval: z.enum(['MONTHLY', 'YEARLY']), coupon: z.string().trim().max(40).optional() });

@AllowExpired()
@Can('billing.manage')
@Controller('billing')
export class BillingController {
  constructor(private db: Db, private billing: Billing, private settings: Settings, private audit: Audit) {}

  @Get()
  async overview(@GetCtx() c: Ctx) {
    const [subscription, wallet, s] = await Promise.all([this.db.subscription.findUnique({ where: { tenantId: c.tenantId }, include: { plan: true } }), this.db.wallet.findUnique({ where: { tenantId: c.tenantId } }), this.settings.get()]);
    return { subscription, wallet, messageBilling: c.messageBilling, providers: this.billing.providers(), minTopup: s.minTopup };
  }
  @Post('quote') @HttpCode(200)
  async quote(@GetCtx() c: Ctx, @Body(zod(planChoice)) b: any) { const { plan, ...q } = await this.billing.quote(c.tenant, b.planId, b.interval, b.coupon || undefined); return { ...q, plan: { id: plan.id, name: plan.name } }; }
  @Post('subscribe')
  subscribe(@GetCtx() c: Ctx, @Body(zod(planChoice.extend({ provider }))) b: any) { return this.billing.createSubscriptionPayment(c.tenant, b.provider, b.planId, b.interval, b.coupon || undefined); }
  @Post('topup')
  topup(@GetCtx() c: Ctx, @Body(zod(z.object({ amount: z.number().positive().max(10_000_000), provider }))) b: any) {
    if (c.messageBilling !== 'WALLET') throw new BadRequestException('Your message charges are billed by Meta directly, so no wallet is needed');
    return this.billing.createTopup(c.tenant, b.provider, b.amount);
  }
  @Post('confirm/razorpay') @HttpCode(200)
  async confirm(@GetCtx() c: Ctx, @Body(zod(z.object({ orderId: z.string(), paymentId: z.string(), signature: z.string() }))) b: any) {
    const p = await c.db.payment.findFirst({ where: { provider: 'RAZORPAY', providerRef: b.orderId } });
    if (!p || !this.billing.verifyRazorpay(b.orderId, b.paymentId, b.signature)) throw new BadRequestException('Payment could not be verified');
    await this.billing.fulfil(p.id, b.paymentId, c.userId); return { ok: true };
  }
  /** Development only: completes a simulated payment. */
  @Post('confirm/test/:id') @HttpCode(200)
  async test(@GetCtx() c: Ctx, @Param('id') id: string) {
    const p = await c.db.payment.findFirst({ where: { id, provider: 'TEST' } });
    if (config.isProd || !p) throw new NotFoundException('Payment not found');
    await this.billing.fulfil(p.id, p.providerRef!, c.userId); return { ok: true };
  }
  @Post('cancel') async cancel(@GetCtx() c: Ctx, @Body(zod(z.object({ cancel: z.boolean() }))) b: any) {
    await this.db.subscription.update({ where: { tenantId: c.tenantId }, data: { cancelAtPeriodEnd: b.cancel } });
    await this.audit.log(c, b.cancel ? 'subscription.cancel_requested' : 'subscription.resumed'); return { ok: true };
  }
  @Get('transactions')
  async transactions(@GetCtx() c: Ctx, @Query(zod(pageQuery)) p: z.infer<typeof pageQuery>) {
    const [rows, total] = await Promise.all([c.db.walletTransaction.findMany({ orderBy: { createdAt: 'desc' }, ...skipTake(p) }), c.db.walletTransaction.count()]); return { rows, total };
  }
  @Get('invoices')
  async invoices(@GetCtx() c: Ctx, @Query(zod(pageQuery)) p: z.infer<typeof pageQuery>) {
    const [rows, total] = await Promise.all([c.db.invoice.findMany({ orderBy: { issuedAt: 'desc' }, ...skipTake(p) }), c.db.invoice.count()]); return { rows, total };
  }
  @Get('invoices/:id')
  async one(@GetCtx() c: Ctx, @Param('id') id: string) { const i = await c.db.invoice.findUnique({ where: { id } }); if (!i) throw new NotFoundException('Invoice not found'); return i; }
}

@Controller('webhooks')
export class PaymentWebhooks {
  private log = new Logger('PaymentWebhook');
  constructor(private db: Db, private billing: Billing) {}
  private async complete(provider: string, ref: string, paymentRef: string, minor: number, currency: string) {
    const p = await this.db.payment.findFirst({ where: { provider, providerRef: ref } });
    if (!p) return;
    if (p.amount.mul(100).toFixed(0) !== String(minor) || p.currency !== currency.toUpperCase()) return void this.log.error(`Amount mismatch on ${p.id}: got ${minor} ${currency}`);
    await this.billing.fulfil(p.id, paymentRef);
  }
  @Public() @Post('razorpay') @HttpCode(200)
  async razorpay(@Req() req: Request & { rawBody?: Buffer }) {
    if (!config.RAZORPAY_WEBHOOK_SECRET || !safeEqual(hmac(config.RAZORPAY_WEBHOOK_SECRET, req.rawBody ?? Buffer.alloc(0)), String(req.headers['x-razorpay-signature'] ?? ''))) throw new BadRequestException('Invalid signature');
    const pay = req.body?.payload?.payment?.entity;
    if (req.body?.event === 'payment.captured' && pay?.order_id) await this.complete('RAZORPAY', pay.order_id, pay.id, pay.amount, pay.currency);
    return { ok: true };
  }
  @Public() @Post('stripe') @HttpCode(200)
  async stripe(@Req() req: Request & { rawBody?: Buffer }) {
    const parts = String(req.headers['stripe-signature'] ?? '').split(',').map((x) => x.split('='));
    const t = parts.find(([k]) => k === 't')?.[1] ?? '0';
    const expected = hmac(config.STRIPE_WEBHOOK_SECRET || token(), `${t}.${(req.rawBody ?? '').toString()}`);
    if (!config.STRIPE_WEBHOOK_SECRET || Math.abs(Date.now() / 1000 - Number(t)) > 300 || !parts.some(([k, v]) => k === 'v1' && safeEqual(v ?? '', expected))) throw new BadRequestException('Invalid signature');
    const o = req.body?.data?.object;
    if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(req.body?.type) && o?.payment_status === 'paid') await this.complete('STRIPE', o.id, o.payment_intent ?? o.id, o.amount_total, o.currency);
    return { ok: true };
  }
}
