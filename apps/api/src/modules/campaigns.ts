import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Injectable, Logger, NotFoundException, OnModuleInit, Param, Post, Query } from '@nestjs/common';
import { Campaign, Contact, Prisma, Template, Tenant } from '@prisma/client';
import { z } from 'zod';
import { Entitlements } from '../core/entitlements';
import { Can, Ctx, GetCtx, Needs, pageQuery, skipTake, zod } from '../core/http';
import { Db } from '../core/prisma';
import { Queues } from '../core/queue';
import { Realtime } from '../core/realtime';
import { Audit } from '../core/services';
import { filterDto, toWhere } from './contacts';
import { Events } from './events';
import { tenantSettings } from './tenants';
import { Category, destination, Wallets } from './wallet';
import { creditProblem } from './whatsapp/credit';
import { Messaging, SkipError } from './whatsapp/messaging';
import { templateParams } from './whatsapp/template-util';

const audienceDto = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ALL') }),
  z.object({ type: z.literal('TAGS'), tagIds: z.array(z.string()).min(1), excludeTagIds: z.array(z.string()).default([]) }),
  z.object({ type: z.literal('SEGMENT'), segmentId: z.string() }),
  z.object({ type: z.literal('CONTACTS'), contactIds: z.array(z.string()).min(1).max(10_000) }),
  z.object({ type: z.literal('RETARGET'), campaignId: z.string(), outcome: z.enum(['DELIVERED', 'READ', 'NOT_READ', 'REPLIED', 'NOT_REPLIED', 'FAILED']) }),
]);
const variable = z.object({ source: z.enum(['static', 'field', 'attribute']), value: z.string().max(1000), fallback: z.string().max(200).default('') });
const campaignDto = z.object({
  name: z.string().trim().min(1).max(120), kind: z.enum(['BROADCAST', 'API']).default('BROADCAST'), numberId: z.string(), templateId: z.string(),
  audience: audienceDto.default({ type: 'ALL' }), variables: z.record(z.string(), variable).default({}), mediaId: z.string().optional(), scheduledAt: z.iso.datetime({ offset: true }).nullish(),
});
type CampaignInput = z.infer<typeof campaignDto>;

export function resolveVariables(vars: Record<string, z.infer<typeof variable>>, c: Pick<Contact, 'name' | 'phone' | 'email' | 'attributes'>) {
  return Object.fromEntries(Object.entries(vars).map(([k, v]) => {
    const raw = v.source === 'static' ? v.value : v.source === 'attribute' ? (c.attributes as any)?.[v.value] : v.value === 'first_name' ? c.name?.split(' ')[0] : (c as any)[['name', 'phone', 'email'].includes(v.value) ? v.value : 'name'];
    return [k, String(raw ?? '').trim() || v.fallback];
  }));
}
const BATCH = 200;

@Injectable()
export class Campaigns implements OnModuleInit {
  private log = new Logger('Campaigns');
  constructor(private db: Db, private queues: Queues, private messaging: Messaging, private wallets: Wallets, private rt: Realtime, private events: Events) {}
  onModuleInit() { this.queues.process<{ campaignId: string }>('campaign', 5, (d) => this.tick(d.campaignId)); }

  async audienceWhere(tenantId: string, a: z.infer<typeof audienceDto>): Promise<Prisma.ContactWhereInput> {
    const base = { tenantId, isBlocked: false };
    switch (a.type) {
      case 'ALL': return base;
      case 'TAGS': return { ...base, tags: { some: { tagId: { in: a.tagIds } }, ...(a.excludeTagIds.length ? { none: { tagId: { in: a.excludeTagIds } } } : {}) } };
      case 'CONTACTS': return { ...base, id: { in: a.contactIds } };
      case 'SEGMENT': {
        const s = await this.db.segment.findFirst({ where: { id: a.segmentId, tenantId } });
        if (!s) throw new BadRequestException('Segment not found');
        return { AND: [base, toWhere(filterDto.parse(s.filters))] };
      }
      case 'RETARGET': {
        const f: Prisma.MessageWhereInput = { DELIVERED: { status: { in: ['DELIVERED', 'READ'] } }, READ: { status: 'READ' }, NOT_READ: { status: { in: ['SENT', 'DELIVERED'] } }, REPLIED: { clickedAt: { not: null } }, NOT_REPLIED: { clickedAt: null, status: { in: ['DELIVERED', 'READ'] } }, FAILED: { status: 'FAILED' } }[a.outcome];
        return { ...base, conversations: { some: { messages: { some: { tenantId, campaignId: a.campaignId, ...f } } } } };
      }
    }
  }
  /** Promotional sends only go to people who agreed to receive them. */
  eligible(where: Prisma.ContactWhereInput, t: Template, tenant: Tenant): Prisma.ContactWhereInput {
    if (t.category !== 'MARKETING') return where;
    return { AND: [where, tenantSettings(tenant.settings).requireOptIn ? { optIn: 'OPTED_IN' } : { optIn: { not: 'OPTED_OUT' } }] };
  }
  async estimate(tenant: Tenant, a: z.infer<typeof audienceDto>, t: Template) {
    const where = await this.audienceWhere(tenant.id, a), ok = this.eligible(where, t, tenant);
    const [matched, eligible] = await Promise.all([this.db.contact.count({ where }), this.db.contact.count({ where: ok })]);
    let cost: string | null = null, unpriced = 0;
    if (tenant.messageBilling === 'WALLET') {
      let sum = new Prisma.Decimal(0);
      // Rates depend only on the country prefix, so count prefixes instead of pricing each contact.
      const groups = new Map<string, number>(); // key: first digits of the number, or the calling code
      for (let cursor: string | undefined; ; ) {
        const rows: { id: string; phone: string | null; bsuid: string | null }[] = await this.db.contact.findMany({ where: ok, select: { id: true, phone: true, bsuid: true }, orderBy: { id: 'asc' }, take: 20_000, ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}) });
        for (const r of rows) { const k = (destination(r) ?? '').slice(0, 6); groups.set(k, (groups.get(k) ?? 0) + 1); }
        if (rows.length < 20_000) break;
        cursor = rows[rows.length - 1].id;
      }
      for (const [prefix, n] of groups) { const r = await this.wallets.rate(tenant, prefix || null, t.category as Category); if (r) sum = sum.add(r.mul(n)); else unpriced += n; }
      cost = sum.toFixed(2);
    }
    return { matched, eligible, excluded: matched - eligible, cost, unpriced, currency: tenant.currency };
  }

  /** Freezes the recipient list, then starts sending. */
  async launch(id: string) {
    const won = await this.db.campaign.updateMany({ where: { id, status: { in: ['DRAFT', 'SCHEDULED'] } }, data: { status: 'RUNNING', startedAt: new Date(), pauseReason: null } });
    if (!won.count) return;
    const c = await this.db.campaign.findUniqueOrThrow({ where: { id } });
    const [tenant, t] = await Promise.all([this.db.tenant.findUniqueOrThrow({ where: { id: c.tenantId } }), this.db.template.findUniqueOrThrow({ where: { id: c.templateId } })]);
    const where = this.eligible(await this.audienceWhere(c.tenantId, audienceDto.parse(c.audience)), t, tenant);
    let cursor: string | undefined, total = 0;
    for (;;) {
      const rows: { id: string }[] = await this.db.contact.findMany({ where, select: { id: true }, orderBy: { id: 'asc' }, take: 5000, ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}) });
      if (rows.length) await this.db.campaignRecipient.createMany({ data: rows.map((r) => ({ tenantId: c.tenantId, campaignId: id, contactId: r.id })), skipDuplicates: true });
      total += rows.length;
      if (rows.length < 5000) break;
      cursor = rows[rows.length - 1].id;
    }
    await this.db.campaign.update({ where: { id }, data: { total } });
    await this.kick(id);
  }
  kick(id: string, delay = 0) { return this.queues.add('campaign', { campaignId: id }, { delay }); }

  /** New people this account may still message in Meta's rolling 24-hour window. Null means unlimited. */
  async headroom(accountId: string): Promise<number | null> {
    const a = await this.db.waAccount.findUniqueOrThrow({ where: { id: accountId } });
    if (a.messagingLimit === null) return null;
    // Meta counts per business portfolio, which can span several accounts.
    const accounts = a.businessId ? { businessId: a.businessId } : { id: a.id };
    const numbers = (await this.db.waNumber.findMany({ where: { account: accounts }, select: { id: true } })).map((n) => n.id);
    const [{ n }] = await this.db.$queryRaw<{ n: bigint }[]>`SELECT count(DISTINCT "contactId") AS n FROM "Message" WHERE "numberId" = ANY(${numbers}) AND "outsideWindow" AND "direction" = 'OUT' AND "status" <> 'FAILED' AND "createdAt" > now() - interval '24 hours'`;
    return Math.max(0, a.messagingLimit - Number(n));
  }

  /** Releases recipients in small batches, so pause, cancel and limits take effect quickly. */
  private async tick(id: string) {
    if (!(await this.queues.lock(`campaign:${id}`, 120_000))) return void (await this.kick(id, 2000));
    try {
      const c = await this.db.campaign.findUnique({ where: { id } });
      if (c?.status !== 'RUNNING') return;
      const number = await this.db.waNumber.findUniqueOrThrow({ where: { id: c.numberId }, include: { account: true } });
      const tenant = await this.db.tenant.findUniqueOrThrow({ where: { id: c.tenantId } });
      const pending = await this.db.campaignRecipient.count({ where: { campaignId: id, status: 'PENDING' } });
      if (!pending) return await this.finish(c);
      const waiting = await this.db.message.count({ where: { campaignId: id, status: 'QUEUED' } });
      if (waiting > BATCH * 3) return void (await this.kick(id, 1000));
      const room = await this.headroom(number.accountId);
      if (room === 0) {
        await this.db.campaign.update({ where: { id }, data: { pauseReason: `Daily WhatsApp limit of ${number.account.messagingLimit} people reached. Sending continues automatically.` } });
        return void (await this.kick(id, 15 * 60_000));
      }
      if (c.pauseReason) await this.db.campaign.update({ where: { id }, data: { pauseReason: null } });
      const batch = await this.db.campaignRecipient.findMany({ where: { campaignId: id, status: 'PENDING' }, take: Math.min(BATCH, room ?? BATCH) });
      const contacts = new Map((await this.db.contact.findMany({ where: { id: { in: batch.map((b) => b.contactId) } } })).map((x) => [x.id, x]));
      const vars = (c.variables as any).map ?? {}, mediaId = (c.variables as any).mediaId;
      for (const r of batch) {
        // Take the recipient first, so a crash cannot message anyone twice.
        if (!(await this.db.campaignRecipient.updateMany({ where: { id: r.id, status: 'PENDING' }, data: { status: 'QUEUED' } })).count) continue;
        const contact = contacts.get(r.contactId);
        try {
          if (!contact) throw new SkipError('DELETED', 'Contact was deleted');
          const m = await this.messaging.queue(tenant, contact, number, { type: 'template', templateId: c.templateId, values: resolveVariables(vars, contact), mediaId }, { type: 'CAMPAIGN', campaignId: id });
          await this.db.campaignRecipient.update({ where: { id: r.id }, data: { messageId: m.id } });
        } catch (e: any) {
          if (e instanceof SkipError) {
            await this.db.campaignRecipient.update({ where: { id: r.id }, data: { status: 'SKIPPED', skipReason: e.reason } });
            await this.db.campaign.update({ where: { id }, data: { skipped: { increment: 1 } } });
            continue;
          }
          // Out of money, plan limit, template paused: stop and tell people instead of failing everyone.
          await this.db.campaignRecipient.update({ where: { id: r.id }, data: { status: 'PENDING' } });
          const why = e.response?.message ?? e.message;
          await this.db.campaign.updateMany({ where: { id, status: 'RUNNING' }, data: { status: 'PAUSED', pauseReason: why } });
          await this.rt.notify(c.tenantId, { type: 'CAMPAIGN', title: `"${c.name}" was paused`, body: why, link: `/app/campaigns/${id}` });
          return;
        }
      }
      await this.kick(id, 300);
    } finally { await this.queues.unlock(`campaign:${id}`); }
  }
  private async finish(c: Campaign) {
    if (await this.db.message.count({ where: { campaignId: c.id, status: { in: ['QUEUED', 'SENDING'] } } })) return void (await this.kick(c.id, 3000));
    const won = await this.db.campaign.updateMany({ where: { id: c.id, status: 'RUNNING' }, data: { status: 'COMPLETED', completedAt: new Date(), pauseReason: null } });
    if (!won.count) return;
    await this.rt.notify(c.tenantId, { type: 'CAMPAIGN', title: `"${c.name}" finished`, link: `/app/campaigns/${c.id}` });
    await this.events.emit(c.tenantId, 'campaign.completed', { id: c.id, name: c.name, stats: await this.stats(c.id) });
  }

  async stats(id: string) {
    const [r] = await this.db.$queryRaw<any[]>`SELECT
      count(*)::int AS queued, count(*) FILTER (WHERE "status" IN ('SENT','DELIVERED','READ'))::int AS sent, count(*) FILTER (WHERE "status" IN ('DELIVERED','READ'))::int AS delivered,
      count(*) FILTER (WHERE "status" = 'READ')::int AS read, count(*) FILTER (WHERE "clickedAt" IS NOT NULL)::int AS replied, count(*) FILTER (WHERE "status" = 'FAILED')::int AS failed, coalesce(sum("cost"), 0)::text AS cost
      FROM "Message" WHERE "campaignId" = ${id}`;
    return r as { queued: number; sent: number; delivered: number; read: number; replied: number; failed: number; cost: string };
  }

  /** Every minute: start due campaigns and revive any whose job was lost. */
  async schedule() {
    for (const c of await this.db.campaign.findMany({ where: { status: 'SCHEDULED', scheduledAt: { lte: new Date() } }, take: 100 })) {
      try { await this.launch(c.id); } catch (e: any) { this.log.error(`${c.id}: ${e.message}`); await this.db.campaign.update({ where: { id: c.id }, data: { status: 'FAILED', pauseReason: e.message } }); }
    }
    for (const c of await this.db.campaign.findMany({ where: { status: 'RUNNING', kind: 'BROADCAST', pauseReason: null, startedAt: { lt: new Date(Date.now() - 120_000) } } })) await this.kick(c.id);
  }
}

@Controller('campaigns')
export class CampaignsController {
  constructor(private db: Db, private campaigns: Campaigns, private messaging: Messaging, private ent: Entitlements, private audit: Audit) {}

  private async refs(c: Ctx, b: { numberId: string; templateId: string }) {
    const [number, template] = await Promise.all([c.db.waNumber.findUnique({ where: { id: b.numberId }, include: { account: true } }), c.db.template.findUnique({ where: { id: b.templateId } })]);
    if (!number) throw new BadRequestException('Choose a WhatsApp number');
    if (!template) throw new BadRequestException('Choose a template');
    if (template.accountId !== number.accountId) throw new BadRequestException('This template belongs to a different WhatsApp account than the sending number');
    if (template.status !== 'APPROVED') throw new BadRequestException('This template is not approved yet');
    if (number.account.status === 'DISCONNECTED') throw new BadRequestException('This number is disconnected');
    return { number, template };
  }
  @Can('campaigns.view') @Get()
  async list(@GetCtx() c: Ctx, @Query(zod(pageQuery.extend({ status: z.string().optional() }))) q: any) {
    const where: Prisma.CampaignWhereInput = { name: q.q ? { contains: q.q, mode: 'insensitive' } : undefined, status: q.status || undefined };
    const [rows, total] = await Promise.all([c.db.campaign.findMany({ where, orderBy: { createdAt: 'desc' }, ...skipTake(q) }), c.db.campaign.count({ where })]);
    const templates = await c.db.template.findMany({ where: { id: { in: rows.map((r) => r.templateId) } }, select: { id: true, name: true, category: true } });
    return { total, rows: await Promise.all(rows.map(async (r) => ({ ...r, audience: undefined, template: templates.find((t) => t.id === r.templateId), stats: await this.campaigns.stats(r.id) }))) };
  }
  @Can('campaigns.manage') @HttpCode(200) @Post('estimate')
  async estimate(@GetCtx() c: Ctx, @Body(zod(z.object({ audience: audienceDto, templateId: z.string(), numberId: z.string() }))) b: any) {
    const { number, template } = await this.refs(c, b);
    return { ...(await this.campaigns.estimate(c.tenant, b.audience, template)), dailyLimitLeft: await this.campaigns.headroom(number.accountId), planMessagesLeft: await this.ent.remaining(c.tenantId, 'messagesPerMonth').then((n) => (n === Infinity ? null : n)) };
  }
  @Can('campaigns.manage') @Needs('campaigns') @Post()
  async create(@GetCtx() c: Ctx, @Body(zod(campaignDto)) b: CampaignInput) {
    const { number, template } = await this.refs(c, b);
    if (b.kind === 'API') await this.ent.assertFeature(c.tenantId, 'api');
    if (b.kind === 'BROADCAST') {
      for (const p of templateParams(template)) {
        if (p.media) { if (!b.mediaId && !template.headerMediaId) throw new BadRequestException(`Upload the ${p.label.toLowerCase()}`); }
        else { const v = b.variables[p.key]; if (!v || (v.source === 'static' && !v.value.trim())) throw new BadRequestException(`Fill in: ${p.label}`); }
      }
      if (b.mediaId && !(await c.db.mediaFile.findUnique({ where: { id: b.mediaId } }))) throw new BadRequestException('File not found');
      if (b.audience.type === 'RETARGET' && !(await c.db.campaign.findUnique({ where: { id: b.audience.campaignId } }))) throw new BadRequestException('Campaign not found');
      await this.campaigns.audienceWhere(c.tenantId, b.audience);
    }
    const at = b.scheduledAt ? new Date(b.scheduledAt) : null;
    if (at && at < new Date(Date.now() - 60_000)) throw new BadRequestException('Choose a time in the future');
    const unpaid = creditProblem(c.tenant, number.account);
    if (unpaid) throw new BadRequestException(unpaid);
    const row = await this.db.campaign.create({
      data: { tenantId: c.tenantId, name: b.name, kind: b.kind, numberId: b.numberId, templateId: b.templateId, audience: b.audience, variables: { map: b.variables, mediaId: b.mediaId } as any, scheduledAt: at, createdById: c.userId, status: b.kind === 'API' ? 'RUNNING' : at ? 'SCHEDULED' : 'DRAFT', startedAt: b.kind === 'API' ? new Date() : null },
    });
    await this.audit.log(c, 'campaign.created', 'Campaign', row.id, { name: b.name }); return row;
  }
  private async get(c: Ctx, id: string) { const r = await c.db.campaign.findUnique({ where: { id } }); if (!r) throw new NotFoundException('Campaign not found'); return r; }
  @Can('campaigns.view') @Get(':id')
  async one(@GetCtx() c: Ctx, @Param('id') id: string) {
    const r = await this.get(c, id);
    const [template, number, stats, pending, errors, skips] = await Promise.all([
      c.db.template.findUnique({ where: { id: r.templateId } }), c.db.waNumber.findUnique({ where: { id: r.numberId } }), this.campaigns.stats(id), c.db.campaignRecipient.count({ where: { campaignId: id, status: 'PENDING' } }),
      this.db.message.groupBy({ by: ['errorCode', 'errorMessage'], where: { tenantId: c.tenantId, campaignId: id, status: 'FAILED' }, _count: true, orderBy: { _count: { id: 'desc' } }, take: 10 }),
      this.db.campaignRecipient.groupBy({ by: ['skipReason'], where: { tenantId: c.tenantId, campaignId: id, status: 'SKIPPED' }, _count: true }),
    ]);
    return { ...r, template, number: number && { id: number.id, displayPhone: number.displayPhone, verifiedName: number.verifiedName }, stats, pending, errors: errors.map((e) => ({ code: e.errorCode, message: e.errorMessage, count: e._count })), skips: skips.map((s) => ({ reason: s.skipReason, count: s._count })) };
  }
  @Can('campaigns.view') @Get(':id/recipients')
  async recipients(@GetCtx() c: Ctx, @Param('id') id: string, @Query(zod(pageQuery.extend({ status: z.string().optional() }))) q: any) {
    await this.get(c, id);
    const where: Prisma.MessageWhereInput = { campaignId: id, status: q.status || undefined };
    const [rows, total] = await Promise.all([c.db.message.findMany({ where, orderBy: { createdAt: 'desc' }, ...skipTake(q), include: { conversation: { include: { contact: { select: { id: true, name: true, phone: true } } } } } }), c.db.message.count({ where })]);
    return { total, rows: rows.map((m) => ({ id: m.id, contact: m.conversation.contact, status: m.status, error: m.errorMessage, sentAt: m.sentAt, deliveredAt: m.deliveredAt, readAt: m.readAt, repliedAt: m.clickedAt, cost: m.cost })) };
  }
  @Can('campaigns.manage') @Needs('campaigns') @HttpCode(200) @Post(':id/launch')
  async launch(@GetCtx() c: Ctx, @Param('id') id: string) {
    const r = await this.get(c, id);
    if (!['DRAFT', 'SCHEDULED'].includes(r.status)) throw new BadRequestException('This campaign has already started');
    await this.refs(c, r); await this.campaigns.launch(id); await this.audit.log(c, 'campaign.launched', 'Campaign', id); return this.get(c, id);
  }
  @Can('campaigns.manage') @HttpCode(200) @Post(':id/pause')
  async pause(@GetCtx() c: Ctx, @Param('id') id: string) {
    const n = await c.db.campaign.updateMany({ where: { id, status: 'RUNNING' }, data: { status: 'PAUSED', pauseReason: 'Paused by your team' } });
    if (!n.count) throw new BadRequestException('Only a running campaign can be paused'); return { ok: true };
  }
  @Can('campaigns.manage') @HttpCode(200) @Post(':id/resume')
  async resume(@GetCtx() c: Ctx, @Param('id') id: string) {
    await this.refs(c, await this.get(c, id));
    const n = await c.db.campaign.updateMany({ where: { id, status: 'PAUSED' }, data: { status: 'RUNNING', pauseReason: null } });
    if (!n.count) throw new BadRequestException('This campaign is not paused');
    await this.campaigns.kick(id); return { ok: true };
  }
  @Can('campaigns.manage') @HttpCode(200) @Post(':id/cancel')
  async cancel(@GetCtx() c: Ctx, @Param('id') id: string) {
    const n = await c.db.campaign.updateMany({ where: { id, status: { in: ['DRAFT', 'SCHEDULED', 'RUNNING', 'PAUSED'] } }, data: { status: 'CANCELED', completedAt: new Date() } });
    if (!n.count) throw new BadRequestException('This campaign has already ended');
    await this.audit.log(c, 'campaign.canceled', 'Campaign', id); return { ok: true };
  }
  @Can('campaigns.manage') @HttpCode(200) @Post(':id/test')
  async test(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(z.object({ contactId: z.string() }))) b: any) {
    const r = await this.get(c, id), { number } = await this.refs(c, r);
    const contact = await c.db.contact.findUnique({ where: { id: b.contactId } });
    if (!contact) throw new NotFoundException('Contact not found');
    const v = r.variables as any;
    return this.messaging.queue(c.tenant, contact, number, { type: 'template', templateId: r.templateId, values: resolveVariables(v.map ?? {}, contact), mediaId: v.mediaId }, { type: 'USER', id: c.userId });
  }
  @Can('campaigns.manage') @Delete(':id')
  async remove(@GetCtx() c: Ctx, @Param('id') id: string) {
    const r = await this.get(c, id);
    if (r.status !== 'DRAFT') throw new BadRequestException('Only drafts can be deleted');
    await c.db.campaign.delete({ where: { id } }); return { ok: true };
  }
}
