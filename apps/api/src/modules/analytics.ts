import { Body, Controller, Get, HttpCode, NotFoundException, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { AllowExpired, Can, Ctx, GetCtx, pageQuery, skipTake, zod } from '../core/http';
import { Db } from '../core/prisma';
import { DAY } from './tenants';

const range = z.object({ days: z.coerce.number().int().min(1).max(180).default(30) });

@Controller('analytics')
export class AnalyticsController {
  constructor(private db: Db) {}

  @Can('analytics.view') @Get()
  async overview(@GetCtx() c: Ctx, @Query(zod(range)) q: { days: number }) {
    const t = c.tenantId, tz = c.tenant.timezone, since = new Date(Date.now() - q.days * DAY);
    const [totals, daily, agents, response, ads, statuses, contacts] = await Promise.all([
      this.db.$queryRaw<any[]>`SELECT count(*) FILTER (WHERE "direction"='OUT')::int AS out, count(*) FILTER (WHERE "direction"='IN')::int AS "in", count(*) FILTER (WHERE "direction"='OUT' AND "status" IN ('DELIVERED','READ'))::int AS delivered, count(*) FILTER (WHERE "status"='READ')::int AS read, count(*) FILTER (WHERE "status"='FAILED')::int AS failed, count(*) FILTER (WHERE "senderType" IN ('BOT','AI'))::int AS automated, coalesce(sum("cost"),0)::text AS cost FROM "Message" WHERE "tenantId"=${t} AND "createdAt">=${since}`,
      this.db.$queryRaw<any[]>`SELECT to_char(d, 'YYYY-MM-DD') AS day, coalesce(o,0)::int AS out, coalesce(i,0)::int AS "in" FROM generate_series(date_trunc('day', ${since}::timestamptz AT TIME ZONE ${tz}), date_trunc('day', now() AT TIME ZONE ${tz}), '1 day') d LEFT JOIN (SELECT date_trunc('day', "createdAt" AT TIME ZONE 'UTC' AT TIME ZONE ${tz}) AS k, count(*) FILTER (WHERE "direction"='OUT') AS o, count(*) FILTER (WHERE "direction"='IN') AS i FROM "Message" WHERE "tenantId"=${t} AND "createdAt">=${since} GROUP BY 1) m ON m.k=d ORDER BY 1`,
      this.db.$queryRaw<any[]>`SELECT u."id", u."name", count(m.*)::int AS replies, count(DISTINCT m."conversationId")::int AS conversations, (SELECT count(*)::int FROM "Conversation" c WHERE c."tenantId"=${t} AND c."assigneeId"=u."id" AND c."status"='RESOLVED' AND c."resolvedAt">=${since}) AS resolved, (SELECT avg(extract(epoch FROM c."firstResponseAt"-c."openedAt"))::int FROM "Conversation" c WHERE c."tenantId"=${t} AND c."assigneeId"=u."id" AND c."firstResponseAt">=c."openedAt" AND c."openedAt">=${since}) AS "avgResponse" FROM "Membership" mb JOIN "User" u ON u."id"=mb."userId" LEFT JOIN "Message" m ON m."tenantId"=${t} AND m."senderId"=u."id" AND m."senderType"='USER' AND m."direction"='OUT' AND m."createdAt">=${since} WHERE mb."tenantId"=${t} AND mb."isActive" GROUP BY u."id", u."name" ORDER BY replies DESC`,
      this.db.$queryRaw<any[]>`SELECT avg(extract(epoch FROM "firstResponseAt"-"openedAt"))::int AS avg, percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM "firstResponseAt"-"openedAt"))::int AS median FROM "Conversation" WHERE "tenantId"=${t} AND "firstResponseAt">="openedAt" AND "openedAt">=${since}`,
      this.db.$queryRaw<any[]>`SELECT coalesce("source"->>'headline', "source"->>'source_id', 'Unknown ad') AS name, "source"->>'source_url' AS url, count(*)::int AS conversations FROM "Conversation" WHERE "tenantId"=${t} AND "source" IS NOT NULL AND "lastMessageAt">=${since} GROUP BY 1,2 ORDER BY 3 DESC LIMIT 10`,
      c.db.conversation.groupBy({ by: ['status'], _count: true } as any) as any,
      Promise.all([c.db.contact.count(), c.db.contact.count({ where: { createdAt: { gte: since } } }), c.db.contact.count({ where: { optIn: 'OPTED_IN' } }), c.db.contact.count({ where: { optIn: 'OPTED_OUT' } })]),
    ]);
    return { totals: totals[0], daily, agents, response: response[0], ads, conversations: Object.fromEntries(statuses.map((s: any) => [s.status, s._count])), contacts: { total: contacts[0], added: contacts[1], optedIn: contacts[2], optedOut: contacts[3] } };
  }
  /** Home page: counts and a set-up checklist, visible to everyone. */
  @Get('home') @AllowExpired()
  async home(@GetCtx() c: Ctx) {
    const today = new Date(Date.now() - DAY);
    const [numbers, templates, contacts, team, campaigns, open, mine, unassigned, sent, received, recent] = await Promise.all([
      c.db.waNumber.count(), c.db.template.count({ where: { status: 'APPROVED' } }), c.db.contact.count(), c.db.membership.count({ where: { isActive: true } }), c.db.campaign.count(),
      c.db.conversation.count({ where: { status: 'OPEN' } }), c.db.conversation.count({ where: { assigneeId: c.userId, status: { not: 'RESOLVED' } } }), c.db.conversation.count({ where: { assigneeId: null, status: { not: 'RESOLVED' } } }),
      c.db.message.count({ where: { direction: 'OUT', createdAt: { gte: today } } }), c.db.message.count({ where: { direction: 'IN', createdAt: { gte: today } } }),
      c.permissions.has('campaigns.view') ? c.db.campaign.findMany({ orderBy: { createdAt: 'desc' }, take: 5, select: { id: true, name: true, status: true, total: true, createdAt: true } }) : [],
    ]);
    const accounts = await c.db.waAccount.findMany({ where: { status: { not: 'CONNECTED' } }, select: { name: true, status: true, statusDetail: true } });
    const wallet = c.messageBilling === 'WALLET' ? await this.db.wallet.findUnique({ where: { tenantId: c.tenantId } }) : null;
    return { setup: { ...(wallet ? { wallet: wallet.balance.gt(0) } : {}), number: numbers > 0, template: templates > 0, contacts: contacts > 0, team: team > 1, campaign: campaigns > 0 }, open, mine, unassigned, sent, received, contacts, recent, problems: accounts };
  }
}

@AllowExpired()
@Controller()
export class SupportController {
  constructor(private db: Db) {}
  @Get('notifications')
  async notifications(@GetCtx() c: Ctx) {
    const where = { OR: [{ userId: c.userId }, { userId: null }] };
    const rows = await c.db.notification.findMany({ where, orderBy: { createdAt: 'desc' }, take: 30 });
    return { rows, unread: await c.db.notification.count({ where: { AND: [where, { readAt: null }] } }) };
  }
  @HttpCode(200) @Post('notifications/read')
  async read(@GetCtx() c: Ctx) { await c.db.notification.updateMany({ where: { readAt: null, OR: [{ userId: c.userId }, { userId: null }] }, data: { readAt: new Date() } }); return { ok: true }; }

  @Get('tickets')
  async tickets(@GetCtx() c: Ctx, @Query(zod(pageQuery)) p: any) { const [rows, total] = await Promise.all([c.db.ticket.findMany({ orderBy: { updatedAt: 'desc' }, ...skipTake(p) }), c.db.ticket.count()]); return { rows, total }; }
  @Post('tickets')
  create(@GetCtx() c: Ctx, @Body(zod(z.object({ subject: z.string().trim().min(3).max(150), body: z.string().trim().min(3).max(5000), priority: z.enum(['LOW', 'NORMAL', 'HIGH']).default('NORMAL') }))) b: any) {
    return this.db.ticket.create({ data: { tenantId: c.tenantId, subject: b.subject, priority: b.priority, createdBy: c.userId, messages: { create: { authorId: c.userId, body: b.body } } } });
  }
  @Get('tickets/:id')
  async ticket(@GetCtx() c: Ctx, @Param('id') id: string) {
    const t = await c.db.ticket.findUnique({ where: { id }, include: { messages: { orderBy: { createdAt: 'asc' } } } });
    if (!t) throw new NotFoundException('Ticket not found');
    const users = await this.db.user.findMany({ where: { id: { in: t.messages.filter((m) => !m.isStaff).map((m) => m.authorId) } }, select: { id: true, name: true } });
    return { ...t, messages: t.messages.map((m) => ({ id: m.id, body: m.body, isStaff: m.isStaff, createdAt: m.createdAt, author: m.isStaff ? 'Netvork support' : users.find((u) => u.id === m.authorId)?.name })) };
  }
  @Post('tickets/:id/messages')
  async reply(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(z.object({ body: z.string().trim().min(1).max(5000) }))) b: any) {
    if (!(await c.db.ticket.updateMany({ where: { id }, data: { status: 'OPEN', updatedAt: new Date() } })).count) throw new NotFoundException('Ticket not found');
    return this.db.ticketMessage.create({ data: { ticketId: id, authorId: c.userId, body: b.body } });
  }
}
