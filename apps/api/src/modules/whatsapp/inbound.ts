import { BadRequestException, Controller, ForbiddenException, Get, HttpCode, Injectable, Logger, OnModuleInit, Post, Query, Req } from '@nestjs/common';
import { Contact, Prisma, WaNumber } from '@prisma/client';
import type { Request } from 'express';
import { config } from '../../core/config';
import { hmac, safeEqual, sha256 } from '../../core/crypto';
import { Public } from '../../core/http';
import { Db } from '../../core/prisma';
import { Queues } from '../../core/queue';
import { Realtime } from '../../core/realtime';
import { Storage } from '../../core/services';
import { Events } from '../events';
import { tenantSettings } from '../tenants';
import { CreditLine } from './credit';
import { Graph, parseLimit } from './graph';
import { Messaging } from './messaging';

const H24 = 24 * 3_600_000;

@Controller('webhooks/whatsapp')
export class WhatsappWebhook {
  constructor(private db: Db, private queues: Queues) {}
  @Public() @Get()
  verify(@Query('hub.mode') mode: string, @Query('hub.verify_token') token: string, @Query('hub.challenge') challenge: string) {
    if (mode !== 'subscribe' || !config.META_VERIFY_TOKEN || !safeEqual(String(token ?? ''), config.META_VERIFY_TOKEN)) throw new ForbiddenException('Invalid verify token');
    return String(challenge ?? '');
  }
  /** Verify, store, acknowledge. All work happens in the queue so Meta always gets a fast answer. */
  @Public() @HttpCode(200) @Post()
  async receive(@Req() req: Request & { rawBody?: Buffer }) {
    const raw = req.rawBody;
    if (!raw || !config.META_APP_SECRET || !safeEqual(String(req.headers['x-hub-signature-256'] ?? ''), `sha256=${hmac(config.META_APP_SECRET, raw)}`)) throw new ForbiddenException('Invalid signature');
    if (typeof req.body !== 'object') throw new BadRequestException('Invalid payload');
    const dedupeKey = sha256(raw.toString('utf8')); // Meta retries for up to 7 days
    const ev = await this.db.webhookEvent.createManyAndReturn({ data: [{ source: 'META', dedupeKey, payload: req.body }], skipDuplicates: true, select: { id: true } });
    if (ev.length) await this.queues.add('webhook', { eventId: ev[0].id }, { jobId: ev[0].id });
    return 'OK';
  }
}

@Injectable()
export class Inbound implements OnModuleInit {
  private log = new Logger('Inbound');
  constructor(private db: Db, private queues: Queues, private graph: Graph, private messaging: Messaging, private rt: Realtime, private storage: Storage, private events: Events, private credit: CreditLine) {}

  onModuleInit() {
    this.queues.process<{ eventId?: string; mediaMessageId?: string; mediaId?: string }>('webhook', 20, (d) => (d.eventId ? this.process(d.eventId) : this.fetchMedia(d.mediaMessageId!, d.mediaId!)));
  }

  async process(id: string) {
    const ev = await this.db.webhookEvent.findUnique({ where: { id } });
    if (!ev || ev.status === 'DONE') return;
    try {
      for (const entry of (ev.payload as any).entry ?? []) for (const ch of entry.changes ?? []) await this.change(String(entry.id), ch.field, ch.value ?? {});
      await this.db.webhookEvent.update({ where: { id }, data: { status: 'DONE', processedAt: new Date(), error: null } });
    } catch (e: any) {
      await this.db.webhookEvent.update({ where: { id }, data: { status: 'FAILED', attempts: { increment: 1 }, error: String(e.message).slice(0, 1000) } });
      throw e;
    }
  }

  private async change(wabaId: string, field: string, v: any) {
    if (field === 'messages') {
      const number = await this.db.waNumber.findUnique({ where: { phoneNumberId: String(v.metadata?.phone_number_id ?? '') } });
      if (!number) return;
      for (const s of v.statuses ?? []) await this.messaging.status(s);
      for (const m of v.messages ?? []) await this.message(number, m, (v.contacts ?? []).find((c: any) => c.user_id === m.from_user_id || c.wa_id === m.from) ?? v.contacts?.[0]);
      return;
    }
    const account = await this.db.waAccount.findUnique({ where: { wabaId } });
    if (!account) return;
    const t = { accountId: account.id, OR: [{ metaId: String(v.message_template_id ?? '-') }, { name: v.message_template_name ?? '-', language: v.message_template_language ?? '-' }] };
    switch (field) {
      case 'user_preferences': {
        for (const p of v.user_preferences ?? []) {
          const c = await this.db.contact.findFirst({ where: { tenantId: account.tenantId, OR: this.ids(p.wa_id, p.user_id) } });
          if (c && p.category === 'marketing_messages') await this.setOptIn(c, p.value === 'resume', 'WHATSAPP_PREFERENCE');
        }
        return;
      }
      case 'message_template_status_update': {
        const status = ({ REINSTATED: 'APPROVED', UNARCHIVED: 'APPROVED', PENDING_DELETION: 'DELETED', FLAGGED: 'APPROVED', LOCKED: undefined } as any)[v.event] ?? (v.event === 'LOCKED' ? undefined : v.event);
        const rows = await this.db.template.findMany({ where: t });
        for (const r of rows) {
          await this.db.template.update({ where: { id: r.id }, data: { status, rejectionReason: v.event === 'REJECTED' ? v.rejection_info?.recommendation ?? v.rejection_info?.reason ?? v.reason : null } });
          if (['PAUSED', 'DISABLED'].includes(v.event)) await this.messaging.pause(account.tenantId, `Template "${r.name}" was ${String(v.event).toLowerCase()} by WhatsApp`, { templateId: r.id });
          if (['APPROVED', 'REJECTED', 'DISABLED', 'PAUSED'].includes(v.event)) await this.rt.notify(account.tenantId, { type: 'TEMPLATE', title: `Template ${String(v.event).toLowerCase()}`, body: r.name, link: '/app/templates' });
          await this.events.emit(account.tenantId, 'template.status', { name: r.name, language: r.language, status: v.event });
        }
        return;
      }
      case 'message_template_quality_update': await this.db.template.updateMany({ where: t, data: { quality: v.new_quality_score } }); return;
      case 'template_category_update': if (v.new_category) await this.db.template.updateMany({ where: t, data: { category: v.new_category } }); return;
      case 'phone_number_quality_update': if (v.event === 'THROUGHPUT_UPGRADE') await this.db.waNumber.updateMany({ where: { accountId: account.id, displayPhone: { endsWith: String(v.display_phone_number).slice(-10) } }, data: { throughput: 1000 } }); return;
      case 'phone_number_name_update': if (v.decision === 'APPROVED') await this.db.waNumber.updateMany({ where: { accountId: account.id, displayPhone: { endsWith: String(v.display_phone_number).slice(-10) } }, data: { verifiedName: v.requested_verified_name } }); return;
      case 'business_capability_update': {
        const limit = parseLimit(v.max_daily_conversations_per_business ?? v.max_daily_conversation_per_phone);
        if (limit !== undefined) await this.db.waAccount.update({ where: { id: account.id }, data: { messagingLimit: limit } });
        return;
      }
      case 'account_update': {
        const e = String(v.event ?? '');
        if (['DISABLED_UPDATE', 'ACCOUNT_RESTRICTION', 'ACCOUNT_VIOLATION', 'PARTNER_REMOVED', 'ACCOUNT_DELETED'].includes(e)) {
          const status = ['PARTNER_REMOVED', 'ACCOUNT_DELETED'].includes(e) ? 'DISCONNECTED' : 'RESTRICTED';
          await this.db.waAccount.update({ where: { id: account.id }, data: { status, statusDetail: v.violation_info?.violation_type ?? e } });
          if (status === 'DISCONNECTED') await this.credit.release({ id: account.id }); // Meta advises revoking the credit line at once
          await this.messaging.pause(account.tenantId, `Meta reported a problem with "${account.name}": ${e.replace(/_/g, ' ').toLowerCase()}`, { accountId: account.id });
        } else if (e === 'ACCOUNT_RECONNECTED') await this.db.waAccount.update({ where: { id: account.id }, data: { status: 'CONNECTED', statusDetail: null } });
        return;
      }
    }
  }

  private ids(phone?: string, bsuid?: string): Prisma.ContactWhereInput[] {
    return [...(bsuid ? [{ bsuid }] : []), ...(phone ? [{ phone }] : [])].length ? [...(bsuid ? [{ bsuid }] : []), ...(phone ? [{ phone }] : [])] : [{ id: '-' }];
  }
  /** Finds or creates the sender. The BSUID is the stable identity; the phone number may be absent. */
  private async contact(tenantId: string, phone: string | undefined, bsuid: string | undefined, profile: any): Promise<Contact> {
    for (let i = 0; ; i++) {
      const found = await this.db.contact.findMany({ where: { tenantId, OR: this.ids(phone, bsuid) } });
      const c = found.find((x) => bsuid && x.bsuid === bsuid) ?? found[0];
      try {
        if (c) {
          const phoneFree = !found.some((x) => x.id !== c.id && x.phone === phone);
          return await this.db.contact.update({ where: { id: c.id }, data: { bsuid: c.bsuid ?? bsuid, phone: c.phone ?? (phoneFree ? phone : undefined), name: c.name ?? profile?.name, username: profile?.username ?? c.username, lastInboundAt: new Date() } });
        }
        const made = await this.db.contact.create({ data: { tenantId, phone, bsuid, name: profile?.name, username: profile?.username, source: 'WHATSAPP', lastInboundAt: new Date() } });
        await this.events.emit(tenantId, 'contact.created', { id: made.id, phone, name: made.name });
        return made;
      } catch (e: any) { if (e.code !== 'P2002' || i >= 3) throw e; } // another message created it first
    }
  }

  async setOptIn(c: Contact, on: boolean, source: string) {
    await this.db.contact.update({ where: { id: c.id }, data: on ? { optIn: 'OPTED_IN', optInAt: new Date(), optInSource: source, optOutAt: null } : { optIn: 'OPTED_OUT', optOutAt: new Date() } });
    await this.events.emit(c.tenantId, on ? 'contact.opted_in' : 'contact.opted_out', { id: c.id, phone: c.phone, source });
  }

  private async message(number: WaNumber, m: any, profile: any) {
    if (!m.id || (await this.db.message.findUnique({ where: { wamid: m.id } }))) return;
    const tenantId = number.tenantId;
    if (m.type === 'reaction') { await this.db.message.updateMany({ where: { tenantId, wamid: m.reaction?.message_id }, data: { reaction: m.reaction?.emoji ?? null } }); return; }
    const contact = await this.contact(tenantId, m.from || undefined, m.from_user_id, profile?.profile);
    if (contact.isBlocked) return;
    const r = parseInbound(m);
    const conv0 = await this.messaging.conversation(tenantId, contact.id, number.id);
    const at = new Date(Number(m.timestamp) * 1000 || Date.now());
    let saved;
    try {
      saved = await this.db.$transaction(async (tx) => {
        const msg = await tx.message.create({ data: { tenantId, conversationId: conv0.id, contactId: contact.id, numberId: number.id, direction: 'IN', type: r.type, text: r.text, content: r.content, wamid: m.id, replyToWamid: m.context?.id, status: 'RECEIVED', senderType: 'CONTACT', createdAt: at > new Date() ? new Date() : at } });
        const reopened = conv0.status === 'RESOLVED';
        const conv = await tx.conversation.update({
          where: { id: conv0.id },
          data: {
            unread: { increment: 1 }, lastMessageAt: new Date(), lastPreview: (r.text ?? `[${r.type}]`).slice(0, 140), windowExpiresAt: new Date(Math.max(+at + H24, +(conv0.windowExpiresAt ?? 0))),
            ...(reopened ? { status: 'OPEN', openedAt: new Date(), firstResponseAt: null, resolvedAt: null, botPaused: false } : {}),
            ...(m.referral ? { source: m.referral } : {}),
          },
        });
        return { msg, conv, reopened };
      });
    } catch (e: any) { if (e.code === 'P2002') return; throw e; }
    if (m.context?.id) await this.db.message.updateMany({ where: { tenantId, wamid: m.context.id, clickedAt: null }, data: { clickedAt: new Date() } });

    const tenant = await this.db.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const s = tenantSettings(tenant.settings);
    const word = (r.text ?? '').trim().toUpperCase();
    const optOut = s.optOutKeywords.includes(word), optIn = s.optInKeywords.includes(word);
    if (optOut || optIn) await this.setOptIn(contact, optIn, 'KEYWORD');

    let assigneeId = saved.conv.assigneeId;
    if (!assigneeId && s.autoAssign === 'ROUND_ROBIN') assigneeId = await this.assign(tenantId, saved.conv.id);
    this.rt.toInbox(tenantId, assigneeId, 'message', saved.msg);
    if (r.mediaId) await this.queues.add('webhook', { mediaMessageId: saved.msg.id, mediaId: r.mediaId });
    await this.events.emit(tenantId, 'message.received', { messageId: saved.msg.id, wamid: m.id, contact: { id: contact.id, phone: contact.phone, name: contact.name }, type: r.type, text: r.text, content: r.content, timestamp: at });

    if (optOut || optIn) {
      const text = optOut ? s.optOutReply : s.optInReply;
      if (text) await this.messaging.queue(tenant, contact, number, { type: 'text', text }, { type: 'SYSTEM' }).catch((e) => this.log.warn(`Opt-out reply: ${e.message}`));
      return; // never let a chatbot answer STOP
    }
    const first = (await this.db.message.count({ where: { conversationId: saved.conv.id, direction: 'IN' }, take: 2 })) === 1;
    await this.queues.add('flow', { kind: 'inbound', messageId: saved.msg.id, first: first || saved.reopened, ad: !!m.referral }, { jobId: `in-${saved.msg.id}` });
  }

  /** Least-busy available teammate who may reply. */
  private async assign(tenantId: string, conversationId: string) {
    const members = await this.db.membership.findMany({ where: { tenantId, isActive: true, isAvailable: true, role: { permissions: { has: 'inbox.reply' } } }, select: { userId: true } });
    if (!members.length) return null;
    const load = await this.db.conversation.groupBy({ by: ['assigneeId'], where: { tenantId, status: { not: 'RESOLVED' }, assigneeId: { in: members.map((m) => m.userId) } }, _count: true });
    const pick = members.map((m) => ({ id: m.userId, n: load.find((l) => l.assigneeId === m.userId)?._count ?? 0 })).sort((a, b) => a.n - b.n)[0].id;
    const won = await this.db.conversation.updateMany({ where: { id: conversationId, assigneeId: null }, data: { assigneeId: pick } });
    if (won.count) this.rt.toUser(pick, 'conversation.assigned', { id: conversationId });
    return pick;
  }

  /** Meta deletes customer media after 7 days, so keep our own copy. */
  private async fetchMedia(messageId: string, mediaId: string) {
    const m = await this.db.message.findUnique({ where: { id: messageId }, include: { conversation: { include: { number: { include: { account: true } } } } } });
    if (!m || m.mediaId) return;
    const f = await this.graph.for(m.conversation.number.account).downloadMedia(mediaId);
    const file = await this.storage.save(m.tenantId, f.data, f.mime.split(';')[0], (m.content as any)?.filename);
    const upd = await this.db.message.update({ where: { id: m.id }, data: { mediaId: file.id } });
    this.rt.toInbox(m.tenantId, m.conversation.assigneeId, 'message.updated', { id: m.id, conversationId: m.conversationId, mediaId: upd.mediaId, mediaUrl: this.storage.url(file.id), mediaMime: file.mime });
  }
}

export function parseInbound(m: any): { type: string; text: string | null; content: any; mediaId?: string } {
  const t = m.type as string, b = m[t] ?? {};
  switch (t) {
    case 'text': return { type: t, text: b.body ?? '', content: m.referral ? { referral: m.referral } : {} };
    case 'image': case 'video': case 'document': case 'audio': case 'sticker':
      return { type: t, text: b.caption ?? null, content: { filename: b.filename, mime: b.mime_type, voice: b.voice }, mediaId: b.id };
    case 'location': return { type: t, text: b.name ?? b.address ?? `${b.latitude}, ${b.longitude}`, content: b };
    case 'contacts': return { type: t, text: (m.contacts ?? []).map((c: any) => c.name?.formatted_name).join(', '), content: { contacts: m.contacts } };
    case 'button': return { type: t, text: b.text ?? '', content: { payload: b.payload } };
    case 'interactive': {
      const r = b.button_reply ?? b.list_reply;
      if (r) return { type: t, text: r.title, content: { replyId: r.id } };
      return { type: t, text: b.nfm_reply?.body ?? 'Form submitted', content: { form: b.nfm_reply } };
    }
    case 'order': return { type: t, text: `Order with ${b.product_items?.length ?? 0} items`, content: b };
    default: return { type: 'unsupported', text: null, content: { original: t } };
  }
}
