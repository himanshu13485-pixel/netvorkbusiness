import { BadRequestException, Body, CanActivate, Controller, createParamDecorator, Delete, ExecutionContext, ForbiddenException, Get, Headers, HttpCode, HttpException, Injectable, Logger, NotFoundException, Param, Patch, Post, Query, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { Tenant } from '@prisma/client';
import type { Request, Response } from 'express';
import * as QRCode from 'qrcode';
import { z } from 'zod';
import { config } from '../core/config';
import { encrypt, decrypt, hmac, safeEqual, sha256, token } from '../core/crypto';
import { Entitlements } from '../core/entitlements';
import { Can, Ctx, GetCtx, Needs, Public, zod } from '../core/http';
import { assertPublicUrl } from '../core/net';
import { Db } from '../core/prisma';
import { Queues } from '../core/queue';
import { Audit } from '../core/services';
import { Contacts, normalizePhone } from './contacts';
import { EVENT_TYPES } from './events';
import { Flows } from './flows';
import { Messaging, Outgoing } from './whatsapp/messaging';
import { templateParams } from './whatsapp/template-util';

const hookUrl = (t: string) => `${config.API_URL}/api/hooks/${t}`;

@Controller('developer')
@Can('developer.manage')
export class DeveloperController {
  constructor(private db: Db, private ent: Entitlements, private audit: Audit, private queues: Queues) {}
  @Get('keys') keys(@GetCtx() c: Ctx) { return c.db.apiKey.findMany({ where: { revokedAt: null }, orderBy: { createdAt: 'desc' }, select: { id: true, name: true, prefix: true, lastUsedAt: true, createdAt: true } }); }
  @Needs('api') @Post('keys')
  async addKey(@GetCtx() c: Ctx, @Body(zod(z.object({ name: z.string().trim().min(1).max(60) }))) b: any) {
    await this.ent.assertRoom(c.tenantId, 'apiKeys');
    const raw = `nvb_${token(32)}`;
    const k = await this.db.apiKey.create({ data: { tenantId: c.tenantId, name: b.name, prefix: raw.slice(0, 12), keyHash: sha256(raw) } });
    await this.audit.log(c, 'apikey.created', 'ApiKey', k.id, { name: b.name }); return { id: k.id, key: raw };
  }
  @Delete('keys/:id') async delKey(@GetCtx() c: Ctx, @Param('id') id: string) { await c.db.apiKey.updateMany({ where: { id }, data: { revokedAt: new Date() } }); await this.audit.log(c, 'apikey.revoked', 'ApiKey', id); return { ok: true }; }

  @Get('webhooks') async hooks(@GetCtx() c: Ctx) { return { events: EVENT_TYPES, rows: (await c.db.webhookEndpoint.findMany({ orderBy: { createdAt: 'desc' } })).map(({ secretEnc, ...r }) => r) }; }
  @Needs('webhooks') @Post('webhooks')
  async addHook(@GetCtx() c: Ctx, @Body(zod(z.object({ url: z.string().max(500), events: z.array(z.enum(EVENT_TYPES)).min(1) }))) b: any) {
    assertPublicUrl(b.url);
    if ((await c.db.webhookEndpoint.count()) >= 10) throw new BadRequestException('You can add up to 10 webhooks');
    const secret = `whsec_${token(24)}`;
    const e = await this.db.webhookEndpoint.create({ data: { tenantId: c.tenantId, url: b.url, events: b.events, secretEnc: encrypt(secret) } });
    await this.audit.log(c, 'webhook.created', 'WebhookEndpoint', e.id, { url: b.url }); return { id: e.id, secret };
  }
  @Patch('webhooks/:id') async editHook(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(z.object({ isActive: z.boolean().optional(), events: z.array(z.enum(EVENT_TYPES)).min(1).optional() }))) b: any) { await c.db.webhookEndpoint.update({ where: { id }, data: { ...b, ...(b.isActive ? { failures: 0 } : {}) } }); return { ok: true }; }
  @Delete('webhooks/:id') async delHook(@GetCtx() c: Ctx, @Param('id') id: string) { await c.db.webhookEndpoint.delete({ where: { id } }); return { ok: true }; }
  @Get('webhooks/:id/deliveries') deliveries(@GetCtx() c: Ctx, @Param('id') id: string) { return c.db.webhookDelivery.findMany({ where: { endpointId: id }, orderBy: { createdAt: 'desc' }, take: 50 }); }
  @HttpCode(200) @Post('deliveries/:id/retry') async retry(@GetCtx() c: Ctx, @Param('id') id: string) {
    if (!(await c.db.webhookDelivery.findUnique({ where: { id } }))) throw new NotFoundException('Delivery not found');
    await c.db.webhookDelivery.update({ where: { id }, data: { status: 'PENDING' } }); await this.queues.add('delivery', { id }, { attempts: 1 }); return { ok: true };
  }

  @Get('integrations') async integrations(@GetCtx() c: Ctx) { return (await c.db.integration.findMany({ orderBy: { createdAt: 'desc' } })).map(({ secretEnc, token: t, ...r }) => ({ ...r, url: hookUrl(t), hasSecret: !!secretEnc })); }
  @Needs('integrations') @Post('integrations')
  async addIntegration(@GetCtx() c: Ctx, @Body(zod(z.object({ type: z.enum(['SHOPIFY', 'WOOCOMMERCE', 'CUSTOM']), name: z.string().trim().min(1).max(60), secret: z.string().trim().max(200).optional() }))) b: any) {
    if (b.type !== 'CUSTOM' && !b.secret) throw new BadRequestException('Paste the webhook signing secret from your store');
    const t = token(24), i = await this.db.integration.create({ data: { tenantId: c.tenantId, type: b.type, name: b.name, token: t, secretEnc: b.secret ? encrypt(b.secret) : null } });
    await this.audit.log(c, 'integration.created', 'Integration', i.id, { type: b.type }); return { id: i.id, url: hookUrl(t) };
  }
  @Delete('integrations/:id') async delIntegration(@GetCtx() c: Ctx, @Param('id') id: string) { await c.db.integration.delete({ where: { id } }); return { ok: true }; }
}

// ───────────── Store events in ─────────────
interface StoreEvent { event: string; phone?: string; name?: string; email?: string; optIn?: boolean; vars: Record<string, any> }
export function mapStoreEvent(type: string, topic: string, b: any): StoreEvent | null {
  if (type === 'SHOPIFY') {
    const event = ({ 'orders/create': 'order.created', 'orders/paid': 'order.paid', 'orders/fulfilled': 'order.shipped', 'orders/cancelled': 'order.canceled', 'checkouts/create': 'checkout.started', 'checkouts/update': 'checkout.started' } as any)[topic];
    if (!event) return null;
    const a = b.shipping_address ?? b.billing_address ?? {}, u = b.customer ?? {}, f = b.fulfillments?.[0];
    return { event, phone: b.phone ?? a.phone ?? u.phone, name: [u.first_name ?? a.first_name, u.last_name ?? a.last_name].filter(Boolean).join(' ') || undefined, email: b.email || u.email || undefined, optIn: (b.sms_marketing_consent ?? u.sms_marketing_consent)?.state === 'subscribed' || undefined,
      vars: { order_number: b.name ?? b.order_number, total: b.total_price, currency: b.currency, items: (b.line_items ?? []).map((i: any) => i.title).join(', ').slice(0, 300), checkout_url: b.abandoned_checkout_url, order_url: b.order_status_url, tracking_number: f?.tracking_number, tracking_url: f?.tracking_url } };
  }
  if (type === 'WOOCOMMERCE') {
    if (!['order.created', 'order.updated'].includes(topic)) return null;
    const event = topic === 'order.created' ? 'order.created' : ({ processing: 'order.paid', completed: 'order.shipped', cancelled: 'order.canceled' } as any)[b.status];
    if (!event) return null;
    const a = b.billing ?? {};
    return { event, phone: a.phone, name: [a.first_name, a.last_name].filter(Boolean).join(' ') || undefined, email: a.email || undefined, vars: { order_number: b.number, total: b.total, currency: b.currency, items: (b.line_items ?? []).map((i: any) => i.name).join(', ').slice(0, 300), order_url: b.payment_url } };
  }
  const p = z.object({ event: z.string().regex(/^[a-z0-9_.-]{1,60}$/i), phone: z.coerce.string(), name: z.string().max(120).optional(), email: z.email().optional(), optIn: z.boolean().optional(), data: z.record(z.string(), z.any()).default({}) }).safeParse(b);
  return p.success ? { event: p.data.event, phone: p.data.phone, name: p.data.name, email: p.data.email, optIn: p.data.optIn, vars: p.data.data } : null;
}

@Injectable()
export class StoreEvents {
  constructor(private contacts: Contacts, private flows: Flows) {}
  async handle(tenant: Tenant, e: StoreEvent, source: string) {
    const contact = await this.contacts.upsert(tenant.id, tenant.country, { phone: e.phone, name: e.name, email: e.email, optIn: e.optIn ? 'OPTED_IN' : undefined }, source);
    return { contactId: contact.id, flowsStarted: await this.flows.event(tenant.id, e.event, contact, e.vars) };
  }
}

@Controller('hooks')
export class StoreHooks {
  private log = new Logger('StoreHooks');
  constructor(private db: Db, private store: StoreEvents, private queues: Queues) {}
  @Public() @HttpCode(200) @Post(':token')
  async receive(@Param('token') t: string, @Req() req: Request & { rawBody?: Buffer }) {
    const i = await this.db.integration.findUnique({ where: { token: t } });
    if (!i?.isActive) throw new NotFoundException('Unknown webhook');
    if (!(await this.queues.allow(`hook:${i.id}`, 600, 60))) throw new HttpException('Too many requests', 429);
    const h = (k: string) => String(req.headers[k] ?? ''), raw = req.rawBody ?? Buffer.alloc(0);
    if (i.secretEnc) {
      const secret = decrypt(i.secretEnc), sig = i.type === 'SHOPIFY' ? h('x-shopify-hmac-sha256') : i.type === 'WOOCOMMERCE' ? h('x-wc-webhook-signature') : h('x-signature');
      const expected = hmac(secret, raw, i.type === 'CUSTOM' ? 'hex' : 'base64');
      if (!safeEqual(sig, expected)) {
        if (i.type === 'WOOCOMMERCE' && req.body?.webhook_id && !sig) return { ok: true }; // WooCommerce's unsigned ping when saving
        throw new ForbiddenException('Invalid signature');
      }
    }
    const id = h('x-shopify-webhook-id') || h('x-wc-webhook-delivery-id');
    if (id && !(await this.queues.lock(`hookid:${i.id}:${id}`, 2 * 86_400_000))) return { ok: true, duplicate: true };
    const e = mapStoreEvent(i.type, h('x-shopify-topic') || h('x-wc-webhook-topic'), req.body);
    if (!e) { if (i.type === 'CUSTOM') throw new BadRequestException('Send "event" and "phone"'); return { ok: true, ignored: true }; }
    const tenant = await this.db.tenant.findUniqueOrThrow({ where: { id: i.tenantId } });
    if (tenant.status !== 'ACTIVE') return { ok: true, ignored: true };
    if (!e.phone || !normalizePhone(e.phone, tenant.country)) { if (i.type === 'CUSTOM') throw new BadRequestException('The phone number is not valid'); return { ok: true, ignored: 'no phone number' }; }
    const r = await this.store.handle(tenant, e, i.type);
    await this.db.integration.update({ where: { id: i.id }, data: { events: { increment: 1 }, lastEventAt: new Date() } });
    return { ok: true, ...r };
  }
}

// ───────────── Public REST API ─────────────
@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(private db: Db, private queues: Queues, private ent: Entitlements) {}
  async canActivate(ec: ExecutionContext) {
    const req = ec.switchToHttp().getRequest();
    const raw = String(req.headers['x-api-key'] ?? req.headers.authorization ?? '').replace(/^Bearer /, '');
    const k = raw.startsWith('nvb_') ? await this.db.apiKey.findUnique({ where: { keyHash: sha256(raw) } }) : null;
    if (!k || k.revokedAt) throw new UnauthorizedException('Invalid API key');
    if (!(await this.queues.allow(`key:${k.id}`, 1200, 60))) throw new HttpException('Rate limit: 1200 requests per minute', 429);
    const tenant = await this.db.tenant.findUniqueOrThrow({ where: { id: k.tenantId } });
    if (tenant.status !== 'ACTIVE') throw new ForbiddenException('This company account is suspended');
    await this.ent.assertFeature(k.tenantId, 'api');
    if (!k.lastUsedAt || Date.now() - +k.lastUsedAt > 60_000) await this.db.apiKey.update({ where: { id: k.id }, data: { lastUsedAt: new Date() } });
    req.api = { tenant, keyId: k.id };
    return true;
  }
}
interface ApiCaller { tenant: Tenant; keyId: string }
const Api = createParamDecorator((_: unknown, c: ExecutionContext): ApiCaller => c.switchToHttp().getRequest().api);
const recipient = { to: z.coerce.string(), name: z.string().max(120).optional(), optIn: z.boolean().optional() };
const messageDto = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), ...recipient, from: z.string().optional(), text: z.string().min(1).max(4096) }),
  z.object({ type: z.literal('template'), ...recipient, from: z.string().optional(), template: z.object({ name: z.string(), language: z.string().default('en_US'), values: z.record(z.string(), z.coerce.string()).default({}), mediaId: z.string().optional() }) }),
]);

@Public() @UseGuards(ApiKeyGuard)
@Controller('v1')
export class PublicApi {
  constructor(private db: Db, private messaging: Messaging, private contacts: Contacts, private store: StoreEvents, private queues: Queues) {}

  /** Repeating a request with the same Idempotency-Key returns the first result instead of sending again. */
  private async once<T>(a: ApiCaller, key: string | undefined, fn: () => Promise<T>): Promise<T> {
    if (!key) return fn();
    const k = `${config.QUEUE_PREFIX}:idem:${a.tenant.id}:${sha256(key)}`;
    if ((await this.queues.redis.set(k, 'pending', 'EX', 86400, 'NX')) !== 'OK') {
      const v = await this.queues.redis.get(k);
      if (!v || v === 'pending') throw new HttpException('A request with this Idempotency-Key is still running', 409);
      return JSON.parse(v);
    }
    try { const r = await fn(); await this.queues.redis.set(k, JSON.stringify(r), 'EX', 86400); return r; } catch (e) { await this.queues.redis.del(k); throw e; }
  }
  private async number(a: ApiCaller, from?: string) {
    const d = from?.replace(/\D/g, '');
    const rows = await this.db.waNumber.findMany({ where: { tenantId: a.tenant.id, account: { status: { not: 'DISCONNECTED' } } }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] });
    const n = d ? rows.find((r) => r.displayPhone.replace(/\D/g, '') === d || r.phoneNumberId === d) : rows[0];
    if (!n) throw new BadRequestException(from ? `Number ${from} is not connected` : 'No WhatsApp number is connected');
    return n;
  }
  @Post('messages')
  send(@Api() a: ApiCaller, @Body(zod(messageDto)) b: z.infer<typeof messageDto>, @Headers('idempotency-key') key?: string) {
    return this.once(a, key, async () => {
      const number = await this.number(a, b.from);
      const contact = await this.contacts.upsert(a.tenant.id, a.tenant.country, { phone: b.to, name: b.name, optIn: b.optIn ? 'OPTED_IN' : undefined }, 'API');
      let out: Outgoing;
      if (b.type === 'template') {
        const t = await this.db.template.findFirst({ where: { tenantId: a.tenant.id, accountId: number.accountId, name: b.template.name, language: b.template.language, status: { not: 'DELETED' } } });
        if (!t) throw new BadRequestException(`Template "${b.template.name}" (${b.template.language}) was not found`);
        out = { type: 'template', templateId: t.id, values: b.template.values, mediaId: b.template.mediaId };
      } else out = { type: 'text', text: b.text };
      const m = await this.messaging.queue(a.tenant, contact, number, out, { type: 'API', id: a.keyId });
      return { id: m.id, status: 'queued', contactId: contact.id };
    });
  }
  @Get('messages/:id')
  async message(@Api() a: ApiCaller, @Param('id') id: string) {
    const m = await this.db.message.findFirst({ where: { id, tenantId: a.tenant.id } });
    if (!m) throw new NotFoundException('Message not found');
    return { id: m.id, wamid: m.wamid, status: m.status.toLowerCase(), error: m.errorMessage && { code: m.errorCode, message: m.errorMessage }, sentAt: m.sentAt, deliveredAt: m.deliveredAt, readAt: m.readAt };
  }
  /** Sends an API campaign's template to one person, so results are grouped in the dashboard. */
  @Post('campaigns/:id/send')
  campaign(@Api() a: ApiCaller, @Param('id') id: string, @Body(zod(z.object({ ...recipient, values: z.record(z.string(), z.coerce.string()).default({}), mediaId: z.string().optional() }))) b: any, @Headers('idempotency-key') key?: string) {
    return this.once(a, key, async () => {
      const c = await this.db.campaign.findFirst({ where: { id, tenantId: a.tenant.id, kind: 'API' } });
      if (!c) throw new NotFoundException('API campaign not found');
      if (c.status !== 'RUNNING') throw new BadRequestException(`This campaign is ${c.status.toLowerCase()}`);
      const number = await this.db.waNumber.findUniqueOrThrow({ where: { id: c.numberId } });
      const contact = await this.contacts.upsert(a.tenant.id, a.tenant.country, { phone: b.to, name: b.name, optIn: b.optIn ? 'OPTED_IN' : undefined }, 'API');
      const m = await this.messaging.queue(a.tenant, contact, number, { type: 'template', templateId: c.templateId, values: b.values, mediaId: b.mediaId }, { type: 'CAMPAIGN', campaignId: c.id });
      await this.db.campaign.update({ where: { id }, data: { total: { increment: 1 } } });
      return { id: m.id, status: 'queued', contactId: contact.id };
    });
  }
  @Get('templates')
  async templates(@Api() a: ApiCaller) { return (await this.db.template.findMany({ where: { tenantId: a.tenant.id, status: 'APPROVED' }, orderBy: { name: 'asc' } })).map((t) => ({ name: t.name, language: t.language, category: t.category, values: templateParams(t).map((p) => p.key) })); }
  @HttpCode(200) @Post('contacts')
  async contact(@Api() a: ApiCaller, @Body(zod(z.object({ phone: z.coerce.string(), name: z.string().max(120).optional(), email: z.email().optional(), tags: z.array(z.string().max(40)).max(20).optional(), attributes: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/), z.coerce.string()).optional(), optIn: z.boolean().optional() }))) b: any) {
    const c = await this.contacts.upsert(a.tenant.id, a.tenant.country, { ...b, optIn: b.optIn === undefined ? undefined : b.optIn ? 'OPTED_IN' : 'OPTED_OUT' }, 'API');
    return { id: c.id, phone: c.phone, name: c.name, email: c.email, optIn: c.optIn, attributes: c.attributes };
  }
  @Get('contacts/:phone')
  async getContact(@Api() a: ApiCaller, @Param('phone') p: string) {
    const c = await this.db.contact.findFirst({ where: { tenantId: a.tenant.id, phone: normalizePhone(p, a.tenant.country) ?? '-' }, include: { tags: { include: { tag: true } } } });
    if (!c) throw new NotFoundException('Contact not found');
    return { id: c.id, phone: c.phone, name: c.name, email: c.email, optIn: c.optIn, attributes: c.attributes, tags: c.tags.map((t) => t.tag.name) };
  }
  @HttpCode(200) @Post('events')
  event(@Api() a: ApiCaller, @Body() b: any) {
    const e = mapStoreEvent('CUSTOM', '', b);
    if (!e?.phone) throw new BadRequestException('Send "event" and "phone"');
    return this.store.handle(a.tenant, e, 'API');
  }
}

// ───────────── Click-to-chat links and website widget ─────────────
const linkDto = z.object({ name: z.string().trim().min(1).max(80), phone: z.string().transform((s) => s.replace(/\D/g, '')).refine((s) => s.length >= 8 && s.length <= 15, 'Enter a number with country code'), message: z.string().max(500).default('') });
@Controller('links')
export class LinksController {
  constructor(private db: Db) {}
  @Can('contacts.view') @Get()
  async list(@GetCtx() c: Ctx) {
    const rows = await c.db.chatLink.findMany({ orderBy: { createdAt: 'desc' } });
    return Promise.all(rows.map(async (l) => ({ ...l, url: `${config.API_URL}/api/l/${l.code}`, qr: await QRCode.toDataURL(`${config.API_URL}/api/l/${l.code}`, { margin: 1, width: 480 }), widget: `<script async src="${config.API_URL}/api/widget/${l.code}.js"></script>` })));
  }
  @Can('contacts.manage') @Post() add(@GetCtx() c: Ctx, @Body(zod(linkDto)) b: any) { return this.db.chatLink.create({ data: { ...b, tenantId: c.tenantId, code: token(6).replace(/[-_]/g, 'x') } }); }
  @Can('contacts.manage') @Delete(':id') async remove(@GetCtx() c: Ctx, @Param('id') id: string) { await c.db.chatLink.deleteMany({ where: { id } }); return { ok: true }; }
}
@Public() @Controller()
export class LinkRedirect {
  constructor(private db: Db) {}
  @Get('l/:code')
  async go(@Param('code') code: string, @Res() res: Response) {
    const l = await this.db.chatLink.findUnique({ where: { code } });
    if (!l) return res.status(404).send('This link no longer exists');
    await this.db.chatLink.update({ where: { id: l.id }, data: { clicks: { increment: 1 } } });
    res.setHeader('cache-control', 'no-store');
    res.redirect(302, `https://wa.me/${l.phone}${l.message ? `?text=${encodeURIComponent(l.message)}` : ''}`);
  }
  @Get('widget/:file')
  async widget(@Param('file') file: string, @Res() res: Response) {
    const code = file.replace(/\.js$/, ''), l = /^[\w-]{4,20}$/.test(code) ? await this.db.chatLink.findUnique({ where: { code } }) : null;
    res.set({ 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=300', 'cross-origin-resource-policy': 'cross-origin' });
    if (!l) return res.send('/* unknown widget */');
    res.send(`(function(){var a=document.createElement('a');a.href=${JSON.stringify(`${config.API_URL}/api/l/${l.code}`)};a.target='_blank';a.rel='noopener';a.setAttribute('aria-label','Chat on WhatsApp');a.style.cssText='position:fixed;right:20px;bottom:20px;width:56px;height:56px;border-radius:50%;background:#25d366;display:grid;place-items:center;box-shadow:0 4px 14px rgba(0,0,0,.25);z-index:2147483000';a.innerHTML='<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linejoin="round"><path d="M21 11.5a8.4 8.4 0 0 1-12.3 7.4L3 21l2.1-5.7A8.4 8.4 0 1 1 21 11.5z"/></svg>';(document.body||document.documentElement).appendChild(a)})();`);
  }
}
