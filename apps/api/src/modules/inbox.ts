import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, HttpCode, NotFoundException, Param, Patch, Post, Query, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Message, Prisma } from '@prisma/client';
import type { Response } from 'express';
import { z } from 'zod';
import { Can, Ctx, GetCtx, Public, zod } from '../core/http';
import { Db } from '../core/prisma';
import { Realtime } from '../core/realtime';
import { Storage } from '../core/services';
import { Events } from './events';
import { Graph } from './whatsapp/graph';
import { Messaging, Outgoing, windowOpen } from './whatsapp/messaging';

// WhatsApp's supported types and size limits.
const MEDIA: [RegExp, number, string][] = [
  [/^image\/(jpeg|png)$/, 5, 'image'], [/^video\/(mp4|3gpp)$/, 16, 'video'], [/^audio\/(aac|amr|mpeg|mp4|ogg)$/, 16, 'audio'],
  [/^(application\/(pdf|msword|vnd\.ms-excel|vnd\.ms-powerpoint|vnd\.openxmlformats-officedocument\.[a-z.]+)|text\/plain)$/, 100, 'document'],
];
export const mediaKind = (mime: string) => MEDIA.find(([re]) => re.test(mime));

@Controller('media')
export class MediaController {
  constructor(private db: Db, private storage: Storage) {}
  @Post() @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 100 * 1024 * 1024 } }))
  async upload(@GetCtx() c: Ctx, @UploadedFile() f: Express.Multer.File) {
    if (!c.permissions.has('inbox.reply') && !c.permissions.has('templates.manage') && !c.permissions.has('campaigns.manage')) throw new ForbiddenException('Your role does not allow this');
    if (!f) throw new BadRequestException('Choose a file');
    const k = mediaKind(f.mimetype);
    if (!k) throw new BadRequestException('WhatsApp does not support this file type');
    if (f.size > k[1] * 1024 * 1024) throw new BadRequestException(`This file is too large. The limit is ${k[1]} MB.`);
    const m = await this.storage.save(c.tenantId, f.buffer, f.mimetype, Buffer.from(f.originalname, 'latin1').toString('utf8').slice(0, 200), c.userId);
    return { id: m.id, kind: k[2], mime: m.mime, name: m.name, size: m.size, url: this.storage.url(m.id) };
  }
  @Public() @Get(':id')
  async get(@Param('id') id: string, @Query('exp') exp: string, @Query('sig') sig: string, @Res() res: Response) {
    if (!this.storage.verify(id, String(exp), String(sig))) throw new ForbiddenException('This link has expired');
    const f = await this.db.mediaFile.findUnique({ where: { id } });
    if (!f) throw new NotFoundException('File not found');
    const inline = /^(image\/(jpeg|png|webp)|video\/|audio\/|application\/pdf)/.test(f.mime);
    res.set({ 'content-type': inline ? f.mime : 'application/octet-stream', 'content-length': String(f.size), 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox", 'cross-origin-resource-policy': 'cross-origin', 'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name ?? 'file')}` });
    this.storage.stream(f.path).on('error', () => { if (!res.headersSent) res.status(404); res.end(); }).pipe(res);
  }
}

const sendDto = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string().trim().min(1).max(4096), replyTo: z.string().optional() }),
  z.object({ type: z.literal('media'), mediaId: z.string(), caption: z.string().max(1024).optional(), replyTo: z.string().optional() }),
  z.object({ type: z.literal('template'), templateId: z.string(), values: z.record(z.string(), z.string().max(1000)).default({}), mediaId: z.string().optional() }),
]);
const listDto = z.object({ status: z.enum(['OPEN', 'PENDING', 'RESOLVED']).optional(), scope: z.enum(['all', 'mine', 'unassigned']).default('all'), unread: z.enum(['true']).optional(), q: z.string().trim().max(100).default(''), numberId: z.string().optional(), before: z.iso.datetime().optional() });

@Controller('inbox')
export class InboxController {
  constructor(private db: Db, private messaging: Messaging, private rt: Realtime, private storage: Storage, private graph: Graph, private events: Events) {}

  /** Agents without "see every conversation" only get their own and unassigned ones. */
  private scope(c: Ctx): Prisma.ConversationWhereInput { return c.permissions.has('inbox.viewAll') ? {} : { OR: [{ assigneeId: c.userId }, { assigneeId: null }] }; }
  private async load(c: Ctx, id: string) {
    const conv = await c.db.conversation.findFirst({ where: { AND: [{ id }, this.scope(c)] }, include: { contact: { include: { tags: { include: { tag: true } } } }, number: { include: { account: true } } } });
    if (!conv) throw new NotFoundException('Conversation not found');
    return conv;
  }
  private async decorate(rows: Message[]) {
    const ids = [...new Set(rows.map((r) => r.mediaId).filter(Boolean) as string[])], uids = [...new Set(rows.filter((r) => ['USER'].includes(r.senderType)).map((r) => r.senderId).filter(Boolean) as string[])];
    const [files, users] = await Promise.all([ids.length ? this.db.mediaFile.findMany({ where: { id: { in: ids } } }) : [], uids.length ? this.db.user.findMany({ where: { id: { in: uids } }, select: { id: true, name: true } }) : []]);
    return rows.map((r) => { const f = files.find((x) => x.id === r.mediaId); return { ...r, sender: users.find((u) => u.id === r.senderId)?.name, mediaUrl: f && this.storage.url(f.id), mediaMime: f?.mime, mediaName: f?.name }; });
  }
  private event(c: Ctx, conversationId: string, contactId: string, numberId: string, text: string) {
    return this.db.message.create({ data: { tenantId: c.tenantId, conversationId, contactId, numberId, direction: 'EVENT', type: 'event', text, senderType: 'USER', senderId: c.userId } });
  }

  @Can('inbox.view') @Get()
  async list(@GetCtx() c: Ctx, @Query(zod(listDto)) q: z.infer<typeof listDto>) {
    const digits = q.q.replace(/\D/g, '');
    const where: Prisma.ConversationWhereInput = { AND: [this.scope(c), q.scope === 'mine' ? { assigneeId: c.userId } : q.scope === 'unassigned' ? { assigneeId: null } : {},
      { status: q.status, numberId: q.numberId, unread: q.unread ? { gt: 0 } : undefined, lastMessageAt: q.before ? { lt: new Date(q.before) } : undefined },
      q.q ? { contact: { OR: [{ name: { contains: q.q, mode: 'insensitive' } }, ...(digits.length > 2 ? [{ phone: { contains: digits } }] : [])] } } : {}] };
    const [rows, counts] = await Promise.all([
      c.db.conversation.findMany({ where, orderBy: { lastMessageAt: 'desc' }, take: 40, include: { contact: { select: { id: true, name: true, phone: true, username: true, optIn: true, isBlocked: true } } } }),
      Promise.all([c.db.conversation.count({ where: { AND: [this.scope(c), { status: 'OPEN' }] } }), c.db.conversation.count({ where: { assigneeId: c.userId, status: { not: 'RESOLVED' } } }), c.db.conversation.count({ where: { assigneeId: null, status: { not: 'RESOLVED' } } })]),
    ]);
    return { rows, counts: { open: counts[0], mine: counts[1], unassigned: counts[2] } };
  }
  /** Opens (or creates) the conversation with a contact, e.g. to start with a template. */
  @Can('inbox.reply') @HttpCode(200) @Post('open')
  async open(@GetCtx() c: Ctx, @Body(zod(z.object({ contactId: z.string(), numberId: z.string().optional() }))) b: any) {
    const contact = await c.db.contact.findUnique({ where: { id: b.contactId } });
    const number = await c.db.waNumber.findFirst({ where: b.numberId ? { id: b.numberId } : {}, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] });
    if (!contact) throw new NotFoundException('Contact not found');
    if (!number) throw new BadRequestException('Connect a WhatsApp number first');
    const conv = await this.messaging.conversation(c.tenantId, contact.id, number.id);
    await this.load(c, conv.id); return { id: conv.id };
  }
  @Can('inbox.view') @Get('canned') canned(@GetCtx() c: Ctx) { return c.db.cannedReply.findMany({ orderBy: { shortcut: 'asc' } }); }
  @Can('inbox.reply') @Post('canned') addCanned(@GetCtx() c: Ctx, @Body(zod(z.object({ shortcut: z.string().trim().regex(/^[a-z0-9_-]{1,30}$/i, 'Use letters, numbers and dashes'), text: z.string().trim().min(1).max(4000) }))) b: any) {
    return this.db.cannedReply.upsert({ where: { tenantId_shortcut: { tenantId: c.tenantId, shortcut: b.shortcut } }, create: { ...b, tenantId: c.tenantId }, update: { text: b.text } });
  }
  @Can('inbox.reply') @Delete('canned/:id') async delCanned(@GetCtx() c: Ctx, @Param('id') id: string) { await c.db.cannedReply.deleteMany({ where: { id } }); return { ok: true }; }

  @Can('inbox.view') @Get(':id')
  async one(@GetCtx() c: Ctx, @Param('id') id: string) {
    const v = await this.load(c, id);
    const assignee = v.assigneeId ? await this.db.user.findUnique({ where: { id: v.assigneeId }, select: { id: true, name: true } }) : null;
    return { ...v, windowOpen: windowOpen(v), assignee, contact: { ...v.contact, tags: v.contact.tags.map((t) => t.tag) }, number: { id: v.number.id, displayPhone: v.number.displayPhone, accountId: v.number.accountId, sandbox: v.number.account.driver === 'sandbox' } };
  }
  @Can('inbox.view') @Get(':id/messages')
  async messages(@GetCtx() c: Ctx, @Param('id') id: string, @Query(zod(z.object({ before: z.iso.datetime().optional() }))) q: any) {
    await this.load(c, id);
    const rows = await c.db.message.findMany({ where: { conversationId: id, createdAt: q.before ? { lt: new Date(q.before) } : undefined }, orderBy: { createdAt: 'desc' }, take: 50 });
    return { rows: await this.decorate(rows.reverse()), more: rows.length === 50 };
  }
  @Can('inbox.reply') @Post(':id/messages')
  async send(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(sendDto)) b: z.infer<typeof sendDto>) {
    const v = await this.load(c, id);
    let out: Outgoing;
    if (b.type === 'media') {
      const f = await c.db.mediaFile.findUnique({ where: { id: b.mediaId } });
      const kind = f && mediaKind(f.mime)?.[2];
      if (!kind) throw new BadRequestException('File not found');
      out = { type: kind as any, mediaId: f.id, caption: b.caption };
    } else out = b;
    if (b.type !== 'template' && b.replyTo && !(await c.db.message.findFirst({ where: { conversationId: id, wamid: b.replyTo } }))) throw new BadRequestException('The quoted message was not found');
    const m = await this.messaging.queue(c.tenant, v.contact, v.number, out, { type: 'USER', id: c.userId }, { replyTo: b.type === 'template' ? undefined : b.replyTo });
    // A person has taken over: stop the chatbot, and claim the conversation if nobody has it.
    await c.db.flowSession.updateMany({ where: { conversationId: id, status: { in: ['RUNNING', 'WAITING_REPLY', 'WAITING_TIME'] } }, data: { status: 'CANCELED' } });
    await c.db.conversation.update({ where: { id }, data: { botPaused: true, unread: 0, assigneeId: v.assigneeId ?? c.userId, status: v.status === 'RESOLVED' ? 'OPEN' : undefined } });
    return (await this.decorate([m]))[0];
  }
  @Can('inbox.reply') @Post(':id/notes')
  async note(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(z.object({ text: z.string().trim().min(1).max(4000) }))) b: any) {
    const v = await this.load(c, id);
    const m = await this.db.message.create({ data: { tenantId: c.tenantId, conversationId: id, contactId: v.contactId, numberId: v.numberId, direction: 'NOTE', type: 'note', text: b.text, senderType: 'USER', senderId: c.userId } });
    this.rt.toInbox(c.tenantId, v.assigneeId, 'message', m); return (await this.decorate([m]))[0];
  }
  @Can('inbox.view') @HttpCode(200) @Post(':id/read')
  async read(@GetCtx() c: Ctx, @Param('id') id: string) {
    const v = await this.load(c, id);
    if (!v.unread) return { ok: true };
    await c.db.conversation.update({ where: { id }, data: { unread: 0 } });
    const last = await c.db.message.findFirst({ where: { conversationId: id, direction: 'IN', wamid: { not: null } }, orderBy: { createdAt: 'desc' } });
    // Blue ticks are cosmetic; a failure here must not affect the agent.
    if (last?.wamid && c.permissions.has('inbox.reply')) Promise.resolve().then(() => this.graph.for(v.number.account).markRead(v.number.phoneNumberId, last.wamid!)).catch(() => undefined);
    return { ok: true };
  }
  @Can('inbox.reply') @Patch(':id')
  async update(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(z.object({ status: z.enum(['OPEN', 'PENDING', 'RESOLVED']).optional(), assigneeId: z.string().nullable().optional(), botPaused: z.boolean().optional() }))) b: any) {
    const v = await this.load(c, id);
    if (b.assigneeId !== undefined && b.assigneeId !== v.assigneeId) {
      const claiming = v.assigneeId === null && b.assigneeId === c.userId;
      if (!claiming && !c.permissions.has('inbox.assign')) throw new ForbiddenException('Your role does not allow assigning conversations');
      const target = b.assigneeId ? await this.db.membership.findFirst({ where: { tenantId: c.tenantId, userId: b.assigneeId, isActive: true }, include: { user: true } }) : null;
      if (b.assigneeId && !target) throw new BadRequestException('That person is not on your team');
      await this.event(c, id, v.contactId, v.numberId, target ? `${c.userName} assigned this to ${target.user.name}` : `${c.userName} removed the assignee`);
      if (target && target.userId !== c.userId) await this.rt.notify(c.tenantId, { userId: target.userId, type: 'ASSIGNED', title: 'Conversation assigned to you', body: v.contact.name ?? v.contact.phone ?? '', link: `/app/inbox/${id}` });
      await this.events.emit(c.tenantId, 'conversation.assigned', { id, contactId: v.contactId, assignee: target && { id: target.userId, name: target.user.name } });
    }
    if (b.status && b.status !== v.status) {
      await this.event(c, id, v.contactId, v.numberId, `${c.userName} marked this ${b.status.toLowerCase()}`);
      if (b.status === 'RESOLVED') await this.events.emit(c.tenantId, 'conversation.resolved', { id, contactId: v.contactId });
    }
    await c.db.conversation.update({ where: { id }, data: { ...b, ...(b.status === 'RESOLVED' ? { resolvedAt: new Date(), unread: 0, botPaused: false } : b.status === 'OPEN' && v.status === 'RESOLVED' ? { openedAt: new Date(), firstResponseAt: null, resolvedAt: null } : {}) } });
    this.rt.toTenant(c.tenantId, 'conversation.updated', { id }); return { ok: true };
  }
}
