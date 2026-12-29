import { BadRequestException, Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, Patch, Post } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { config } from '../../core/config';
import { decrypt, encrypt } from '../../core/crypto';
import { Entitlements } from '../../core/entitlements';
import { Can, Ctx, GetCtx, zod } from '../../core/http';
import { Db } from '../../core/prisma';
import { Audit } from '../../core/services';
import { CreditLine, creditReady } from './credit';
import { Driver, Graph, GraphError } from './graph';
import { TemplateSync } from './templates';

const asUser = (e: any): never => { if (e instanceof GraphError) throw new BadRequestException(`WhatsApp: ${e.details ?? e.message}`); throw e; };

@Controller('channels')
export class ChannelsController {
  constructor(private db: Db, private graph: Graph, private ent: Entitlements, private audit: Audit, private sync: TemplateSync, private credit: CreditLine) {}

  @Get()
  async list(@GetCtx() c: Ctx) {
    const rows = await c.db.waAccount.findMany({ include: { numbers: { orderBy: { createdAt: 'asc' } } }, orderBy: { createdAt: 'asc' } });
    return rows.map(({ tokenEnc, creditConfigId, ...a }) => ({ ...a, needsBilling: c.messageBilling === 'WALLET' && a.driver === 'live' && a.status !== 'DISCONNECTED' && a.creditStatus !== 'SHARED', numbers: a.numbers.map(({ pinEnc, ...n }) => n) }));
  }
  @Can('channels.manage') @Get('connect-options')
  options(@GetCtx() c: Ctx) {
    const wallet = c.messageBilling === 'WALLET';
    const ready = !!(config.META_APP_ID && config.META_APP_SECRET && config.META_CONFIG_ID) && (!wallet || creditReady());
    return { embeddedSignup: ready ? { appId: config.META_APP_ID, configId: config.META_CONFIG_ID, version: config.META_GRAPH_VERSION } : null, manual: !wallet, sandbox: config.ALLOW_SANDBOX, webhookUrl: `${config.API_URL}/api/webhooks/whatsapp` };
  }

  /** Saves the account and all its numbers. Refuses anything already owned by another company. */
  private async attach(c: Ctx, wabaId: string, token: string, only?: string) {
    const d = this.graph.live(token);
    const existing = await this.db.waAccount.findUnique({ where: { wabaId } });
    if (existing && existing.tenantId !== c.tenantId) throw new BadRequestException('This WhatsApp account is already connected to another company');
    const [acc, all] = await Promise.all([d.account(wabaId), d.numbers(wabaId)]).catch(asUser) as [Awaited<ReturnType<Driver['account']>>, Awaited<ReturnType<Driver['numbers']>>];
    const numbers = only ? all.filter((n) => n.id === only) : all;
    if (!numbers.length) throw new BadRequestException('No phone number was found on this WhatsApp account');
    const known = await this.db.waNumber.findMany({ where: { phoneNumberId: { in: numbers.map((n) => n.id) } } });
    if (known.some((k) => k.tenantId !== c.tenantId)) throw new BadRequestException('This number is already connected to another company');
    await this.ent.assertRoom(c.tenantId, 'numbers', numbers.length - known.length);
    await d.subscribe(wabaId).catch(asUser);
    const a = await this.db.waAccount.upsert({
      where: { wabaId }, create: { tenantId: c.tenantId, wabaId, name: acc.name, businessId: acc.businessId, tokenEnc: encrypt(token), messagingLimit: acc.limit === undefined ? 250 : acc.limit },
      update: { name: acc.name, tokenEnc: encrypt(token), status: 'CONNECTED', statusDetail: null, ...(acc.limit !== undefined ? { messagingLimit: acc.limit } : {}) },
    });
    let hasDefault = !!(await c.db.waNumber.findFirst({ where: { isDefault: true } }));
    for (const n of numbers) {
      await this.db.waNumber.upsert({
        where: { phoneNumberId: n.id }, create: { tenantId: c.tenantId, accountId: a.id, phoneNumberId: n.id, displayPhone: n.display, verifiedName: n.name, quality: n.quality, throughput: n.throughput, status: n.status ?? 'PENDING', isDefault: !hasDefault },
        update: { accountId: a.id, displayPhone: n.display, verifiedName: n.name, quality: n.quality, throughput: n.throughput, status: n.status },
      });
      hasDefault = true;
    }
    await this.sync.run(a.id).catch(() => undefined);
    await this.audit.log(c, 'channel.connected', 'WaAccount', a.id, { wabaId, numbers: numbers.map((n) => n.display) });
    return a;
  }

  @Can('channels.manage') @Post('embedded-signup')
  async embedded(@GetCtx() c: Ctx, @Body(zod(z.object({ code: z.string().min(5), wabaId: z.string().regex(/^\d+$/), phoneNumberId: z.string().regex(/^\d+$/).optional() }))) b: any) {
    const wallet = c.messageBilling === 'WALLET';
    if (wallet && !creditReady()) throw new BadRequestException('The platform credit line is not set up yet. Contact support.');
    const token = await this.graph.exchangeCode(b.code).catch(asUser);
    const a = await this.attach(c, b.wabaId, token as string, b.phoneNumberId);
    const warnings: string[] = [];
    if (wallet) { const why = await this.credit.share(a.id); if (why) warnings.push(`Billing is not active yet: ${why}`); }
    for (const n of await c.db.waNumber.findMany({ where: { accountId: a.id, status: { not: 'CONNECTED' } } }))
      await this.registerNumber(n.id, token as string).catch((e) => warnings.push(`${n.displayPhone}: ${e.message}`));
    return { id: a.id, warnings };
  }
  @Can('channels.manage') @Post('manual')
  async manual(@GetCtx() c: Ctx, @Body(zod(z.object({ wabaId: z.string().trim().regex(/^\d+$/, 'Enter the numeric account ID'), accessToken: z.string().trim().min(20) }))) b: any) {
    // An account connected this way has its own payment method, so the company would pay Meta and us.
    if (c.messageBilling === 'WALLET') throw new BadRequestException('Connect with Facebook instead. Accounts added with a token pay Meta directly and cannot use the wallet.');
    const a = await this.attach(c, b.wabaId, b.accessToken); return { id: a.id, warnings: [] };
  }
  @Can('channels.manage') @Post('sandbox')
  async sandbox(@GetCtx() c: Ctx) {
    if (!config.ALLOW_SANDBOX) throw new NotFoundException('Not available');
    await this.ent.assertRoom(c.tenantId, 'numbers');
    const id = String(Date.now()) + randomInt(100, 999), first = !(await c.db.waNumber.count());
    const a = await this.db.waAccount.create({ data: { tenantId: c.tenantId, wabaId: `9${id}`, name: 'Sandbox account', driver: 'sandbox', messagingLimit: 2000 } });
    await this.db.waNumber.create({ data: { tenantId: c.tenantId, accountId: a.id, phoneNumberId: `8${id}`, displayPhone: `+1 555 ${randomInt(100, 999)} ${randomInt(1000, 9999)}`, verifiedName: `${c.tenant.name} (sandbox)`, quality: 'GREEN', isDefault: first } });
    await this.audit.log(c, 'channel.sandbox_created', 'WaAccount', a.id); return { id: a.id };
  }
  /** Pretends a customer wrote in, through the same path as a real webhook. */
  @Can('channels.manage') @HttpCode(200) @Post('numbers/:id/simulate')
  async simulate(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(z.object({ from: z.string().regex(/^\d{8,15}$/, 'Digits only, with country code'), name: z.string().max(80).default('Test customer'), text: z.string().min(1).max(2000), replyId: z.string().max(200).optional() }))) b: any) {
    const n = await c.db.waNumber.findFirst({ where: { id, account: { driver: 'sandbox' } }, include: { account: true } });
    if (!n) throw new NotFoundException('Only sandbox numbers can simulate messages');
    const msg = { from: b.from, from_user_id: `SBX.${b.from}`, id: `wamid.SBXIN${Date.now()}${randomInt(1e6)}`, timestamp: String(Math.floor(Date.now() / 1000)), ...(b.replyId ? { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: b.replyId, title: b.text } } } : { type: 'text', text: { body: b.text } }) };
    const ev = await this.db.webhookEvent.create({ data: { source: 'SANDBOX', payload: { entry: [{ id: n.account.wabaId, changes: [{ field: 'messages', value: { metadata: { phone_number_id: n.phoneNumberId }, contacts: [{ wa_id: b.from, user_id: `SBX.${b.from}`, profile: { name: b.name } }], messages: [msg] } }] }] } } });
    await this.sync.queues.add('webhook', { eventId: ev.id }, { jobId: ev.id }); return { ok: true };
  }

  private async registerNumber(id: string, token?: string, pin = String(randomInt(100000, 999999))) {
    const n = await this.db.waNumber.findUniqueOrThrow({ where: { id }, include: { account: true } });
    const use = n.pinEnc ? decrypt(n.pinEnc) : pin;
    await (token ? this.graph.live(token) : this.graph.for(n.account)).register(n.phoneNumberId, use);
    await this.db.waNumber.update({ where: { id }, data: { status: 'CONNECTED', pinEnc: encrypt(use) } });
  }
  private async number(c: Ctx, id: string) {
    const n = await c.db.waNumber.findUnique({ where: { id }, include: { account: true } });
    if (!n) throw new NotFoundException('Number not found'); return n;
  }
  @Can('channels.manage') @HttpCode(200) @Post('numbers/:id/register')
  async register(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(z.object({ pin: z.string().regex(/^\d{6}$/, 'The PIN has 6 digits').optional() }))) b: any) {
    await this.number(c, id);
    if (b.pin) await c.db.waNumber.update({ where: { id }, data: { pinEnc: encrypt(b.pin) } });
    await this.registerNumber(id).catch(asUser); return { ok: true };
  }
  @Can('channels.manage') @HttpCode(200) @Post('numbers/:id/default')
  async setDefault(@GetCtx() c: Ctx, @Param('id') id: string) {
    await this.number(c, id);
    await this.db.$transaction([this.db.waNumber.updateMany({ where: { tenantId: c.tenantId }, data: { isDefault: false } }), this.db.waNumber.update({ where: { id }, data: { isDefault: true } })]); return { ok: true };
  }
  @Can('channels.manage') @Get('numbers/:id/profile')
  async profile(@GetCtx() c: Ctx, @Param('id') id: string) {
    const n = await this.number(c, id);
    return n.account.driver === 'sandbox' ? n.profile : this.graph.for(n.account).getProfile(n.phoneNumberId).catch(asUser);
  }
  @Can('channels.manage') @Patch('numbers/:id/profile')
  async setProfile(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(z.object({ about: z.string().max(139).optional(), address: z.string().max(256).optional(), description: z.string().max(512).optional(), email: z.union([z.email(), z.literal('')]).optional(), websites: z.array(z.url()).max(2).optional(), vertical: z.string().max(40).optional() }))) b: any) {
    const n = await this.number(c, id);
    const p = Object.fromEntries(Object.entries(b).filter(([, v]) => v !== ''));
    await this.graph.for(n.account).setProfile(n.phoneNumberId, p).catch(asUser);
    await c.db.waNumber.update({ where: { id }, data: { profile: b } }); return { ok: true };
  }
  @Can('channels.manage') @HttpCode(200) @Post('accounts/:id/refresh')
  async refresh(@GetCtx() c: Ctx, @Param('id') id: string) {
    const a = await c.db.waAccount.findUnique({ where: { id } });
    if (!a) throw new NotFoundException('Account not found');
    if (a.driver === 'live') {
      if (!a.tokenEnc) throw new BadRequestException('Reconnect this account first');
      await this.attach(c, a.wabaId, decrypt(a.tokenEnc));
    }
    return { templates: await this.sync.run(id).catch(asUser) };
  }
  @Can('channels.manage') @HttpCode(200) @Post('accounts/:id/activate-billing')
  async activate(@GetCtx() c: Ctx, @Param('id') id: string) {
    if (c.messageBilling !== 'WALLET' || !(await c.db.waAccount.findUnique({ where: { id } }))) throw new NotFoundException('Account not found');
    const why = await this.credit.share(id);
    if (why) throw new BadRequestException(why);
    await this.audit.log(c, 'channel.billing_activated', 'WaAccount', id); return { ok: true };
  }
  @Can('channels.manage') @Delete('accounts/:id')
  async remove(@GetCtx() c: Ctx, @Param('id') id: string) {
    const a = await c.db.waAccount.findUnique({ where: { id }, include: { numbers: true } });
    if (!a) throw new NotFoundException('Account not found');
    // Keep the history: forget the credentials and stop sending instead of deleting rows.
    await c.db.waAccount.update({ where: { id }, data: { status: 'DISCONNECTED', tokenEnc: null, statusDetail: 'Disconnected by your team' } });
    await this.db.campaign.updateMany({ where: { tenantId: c.tenantId, numberId: { in: a.numbers.map((n) => n.id) }, status: { in: ['RUNNING', 'SCHEDULED'] } }, data: { status: 'PAUSED', pauseReason: 'WhatsApp account disconnected' } });
    await this.credit.release({ id });
    await this.audit.log(c, 'channel.disconnected', 'WaAccount', id); return { ok: true };
  }
}
