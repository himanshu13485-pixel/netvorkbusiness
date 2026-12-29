import { BadRequestException, HttpException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Contact, Conversation, Message, Prisma, Tenant, WaAccount, WaNumber } from '@prisma/client';
import { DelayedError, Job } from 'bullmq';
import { config } from '../../core/config';
import { Entitlements } from '../../core/entitlements';
import { Db } from '../../core/prisma';
import { Queues } from '../../core/queue';
import { Realtime } from '../../core/realtime';
import { Storage } from '../../core/services';
import { Events } from '../events';
import { tenantSettings } from '../tenants';
import { Category, destination, Wallets } from '../wallet';
import { creditProblem } from './credit';
import { Graph, GraphError } from './graph';
import { buildSend, renderTemplate, templateParams } from './template-util';

export type Outgoing =
  | { type: 'text'; text: string }
  | { type: 'template'; templateId: string; values: Record<string, string>; mediaId?: string }
  | { type: 'image' | 'video' | 'audio' | 'document'; mediaId: string; caption?: string }
  | { type: 'interactive'; interactive: any; text: string };
export interface Sender { type: 'USER' | 'BOT' | 'AI' | 'CAMPAIGN' | 'API' | 'SYSTEM'; id?: string; campaignId?: string }
/** A reason not to message this person, as opposed to a problem with the request. */
export class SkipError extends BadRequestException { constructor(readonly reason: string, message: string) { super({ message, code: reason }); } }

const RANK: Record<string, number> = { QUEUED: 0, SENDING: 1, FAILED: 2, SENT: 2, DELIVERED: 3, READ: 4 };
export const windowOpen = (c: Pick<Conversation, 'windowExpiresAt'>) => !!c.windowExpiresAt && c.windowExpiresAt > new Date();

@Injectable()
export class Messaging implements OnModuleInit {
  private log = new Logger('Messaging');
  constructor(private db: Db, private queues: Queues, private graph: Graph, private wallets: Wallets, private ent: Entitlements, private rt: Realtime, private storage: Storage, private events: Events) {}

  onModuleInit() { this.queues.process<{ messageId: string }>('send', 25, (d, job, token) => this.deliver(d.messageId, job, token)); }

  conversation(tenantId: string, contactId: string, numberId: string) {
    return this.db.conversation.upsert({ where: { contactId_numberId: { contactId, numberId } }, create: { tenantId, contactId, numberId }, update: {} });
  }

  /** Validates, reserves money, stores the message and queues it. */
  async queue(tenant: Tenant, contact: Contact, number: WaNumber, out: Outgoing, sender: Sender, opts: { replyTo?: string } = {}): Promise<Message> {
    if (contact.tenantId !== tenant.id || number.tenantId !== tenant.id) throw new Error('Cross-company message blocked');
    if (tenant.status !== 'ACTIVE') throw new HttpException('This company account is suspended', 403);
    if (contact.isBlocked) throw new SkipError('BLOCKED', 'This contact is blocked');
    const e = await this.ent.assertActive(tenant.id);
    if ((e.limits.messagesPerMonth ?? 0) >= 0 && (await this.ent.monthly(tenant.id)) >= (e.limits.messagesPerMonth ?? 0))
      throw new HttpException({ message: 'You have used all messages in your plan for this month. Upgrade to send more.', code: 'UPGRADE_REQUIRED' }, 403);

    const account = await this.db.waAccount.findUniqueOrThrow({ where: { id: number.accountId } });
    const unpaid = creditProblem(tenant, account);
    if (unpaid) throw new HttpException({ message: unpaid, code: 'BILLING_INACTIVE' }, 409);
    const conv = await this.conversation(tenant.id, contact.id, number.id);
    const open = windowOpen(conv);
    let category: Category = 'SERVICE', text: string | null = null, templateId: string | undefined, content: any = {}, mediaId: string | undefined;

    if (out.type === 'template') {
      const t = await this.db.template.findFirst({ where: { id: out.templateId, tenantId: tenant.id } });
      if (!t) throw new BadRequestException('Template not found');
      if (t.accountId !== number.accountId) throw new BadRequestException('This template belongs to a different WhatsApp account than the sending number');
      if (t.status !== 'APPROVED') throw new BadRequestException(`Template "${t.name}" is not approved yet`);
      category = t.category as Category;
      if (category === 'MARKETING') {
        if (contact.optIn === 'OPTED_OUT') throw new SkipError('OPTED_OUT', 'This contact has unsubscribed from promotional messages');
        if (tenantSettings(tenant.settings).requireOptIn && contact.optIn !== 'OPTED_IN') throw new SkipError('NO_OPT_IN', 'This contact has not agreed to receive promotional messages');
      }
      if (category === 'AUTHENTICATION' && !contact.phone) throw new SkipError('NO_PHONE', 'Verification codes need a phone number');
      mediaId = out.mediaId ?? t.headerMediaId ?? undefined;
      const missing = templateParams(t).find((p) => (p.media ? !mediaId : !out.values[p.key]?.trim()));
      if (missing) throw new SkipError('MISSING_VALUE', `Missing value: ${missing.label}`);
      text = renderTemplate(t, out.values); templateId = t.id;
      content = { name: t.name, language: t.language, values: out.values, components: t.components };
    } else {
      if (!open) throw new SkipError('WINDOW_CLOSED', 'The 24-hour reply window is closed. Send an approved template instead.');
      if (out.type === 'text') { if (!out.text.trim() || out.text.length > 4096) throw new BadRequestException('Messages must be 1 to 4096 characters'); text = out.text; }
      else if (out.type === 'interactive') { text = out.text; content = { interactive: out.interactive }; }
      else { mediaId = out.mediaId; text = out.caption?.slice(0, 1024) ?? null; }
    }
    if (mediaId && !(await this.db.mediaFile.findFirst({ where: { id: mediaId, tenantId: tenant.id } }))) throw new BadRequestException('File not found');

    let hold = new Prisma.Decimal(0);
    const paid = tenant.messageBilling === 'WALLET';
    if (paid) {
      // Replies need a price too: Meta charges us for them after the monthly free ones.
      const r = await this.wallets.rate(tenant, destination(contact), category);
      if (!r && account.driver === 'live') throw new SkipError('NO_RATE', 'No message price is set for this destination. Contact support.');
      if (category !== 'SERVICE') { if (!r) throw new SkipError('NO_RATE', 'No message price is set for this destination. Contact support.'); hold = r; }
      else if ((await this.db.wallet.findUniqueOrThrow({ where: { tenantId: tenant.id } })).balance.lt(0)) throw new HttpException({ message: 'Your wallet is empty. Top up to continue.', code: 'WALLET_EMPTY' }, 402);
    }
    const msg = await this.db.$transaction(async (tx) => {
      if (hold.gt(0) && !(await this.wallets.hold(tenant.id, hold, tx))) throw new HttpException({ message: 'Your wallet balance is too low for this message', code: 'WALLET_EMPTY' }, 402);
      const m = await tx.message.create({
        data: {
          tenantId: tenant.id, conversationId: conv.id, contactId: contact.id, numberId: number.id, direction: 'OUT', type: out.type, text, content, mediaId, templateId, category,
          status: 'QUEUED', outsideWindow: !open, senderType: sender.type, senderId: sender.id, campaignId: sender.campaignId, replyToWamid: opts.replyTo,
          chargeStatus: paid ? 'HELD' : 'NONE', holdAmount: hold,
        },
      });
      await tx.conversation.update({ where: { id: conv.id }, data: { lastMessageAt: new Date(), lastPreview: (text ?? `[${out.type}]`).slice(0, 140), ...(sender.type === 'USER' && !conv.firstResponseAt ? { firstResponseAt: new Date() } : {}) } });
      return m;
    });
    // Campaign traffic yields to live conversations.
    await this.queues.add('send', { messageId: msg.id }, { jobId: msg.id, priority: sender.type === 'CAMPAIGN' ? 10 : 1 });
    if (sender.type !== 'CAMPAIGN') this.rt.toInbox(tenant.id, conv.assigneeId, 'message', msg);
    return msg;
  }

  private async deliver(id: string, job: Job, token?: string) {
    const m = await this.db.message.findUnique({ where: { id }, include: { conversation: { include: { contact: true, number: { include: { account: true } } } } } });
    if (!m || m.status !== 'QUEUED') return;
    const { contact, number } = m.conversation;
    if (!(await this.queues.allow(`num:${number.id}`, Math.max(1, Math.floor(number.throughput * 0.9)), 1))) {
      await job.moveToDelayed(Date.now() + 250 + Math.random() * 1500, token);
      throw new DelayedError();
    }
    // Things may have changed while queued.
    const tenant = await this.db.tenant.findUniqueOrThrow({ where: { id: m.tenantId } });
    const campaign = m.campaignId ? await this.db.campaign.findUnique({ where: { id: m.campaignId } }) : null;
    const stop = tenant.status !== 'ACTIVE' ? 'Company account is suspended'
      : creditProblem(tenant, number.account) ? 'Message billing is not active for this WhatsApp account'
      : campaign?.status === 'CANCELED' ? 'Campaign was canceled'
      : m.category === 'MARKETING' && contact.optIn === 'OPTED_OUT' ? 'Contact unsubscribed before sending'
      : m.type !== 'template' && !windowOpen(m.conversation) ? 'The 24-hour reply window closed before sending' : null;
    if (stop) return this.fail(m, 0, stop);

    // Claim before calling WhatsApp: a crash can then lose a message, but never send it twice.
    const claimed = await this.db.message.updateMany({ where: { id, status: 'QUEUED' }, data: { status: 'SENDING', claimedAt: new Date() } });
    if (!claimed.count) return;
    try {
      const driver = this.graph.for(number.account);
      const payload = await this.payload(m, contact, number, driver);
      const { wamid } = await driver.send(number.phoneNumberId, payload);
      await this.db.message.update({ where: { id }, data: { wamid, ...(m.category === "AUTHENTICATION" ? { content: { ...(m.content as object), values: {} } } : {}) } }); // one-time codes are not kept
      const sent = await this.db.message.updateMany({ where: { id, status: 'SENDING' }, data: { status: 'SENT', sentAt: new Date(), errorCode: null, errorMessage: null } });
      await this.db.contact.update({ where: { id: contact.id }, data: { lastMessageAt: new Date() } });
      await this.ent.count(m.tenantId, 'messages');
      if (sent.count) this.push(m, { status: 'SENT' });
    } catch (e: any) {
      const g = e instanceof GraphError ? e : new GraphError(e.message, 0, 0, false);
      if (g.ambiguous) {
        // Do not resend. A status webhook (matched by our own id) or the hourly sweep decides.
        await this.db.message.update({ where: { id }, data: { errorMessage: 'Waiting for confirmation from WhatsApp' } });
        return;
      }
      if (g.retryable && job.attemptsMade + 1 < (job.opts.attempts ?? 1)) {
        await this.db.message.update({ where: { id }, data: { status: 'QUEUED', errorCode: g.code, errorMessage: g.message } });
        throw g;
      }
      await this.fail(m, g.code, g.details ?? g.message);
      await this.accountProblem(number.account, g.code, m.templateId);
    }
  }

  private async payload(m: Message, contact: Contact, number: WaNumber, driver: ReturnType<Graph['for']>) {
    const to = contact.phone ? { to: contact.phone } : { recipient: contact.bsuid };
    const base = { ...to, type: m.type, biz_opaque_callback_data: m.id, ...(m.replyToWamid ? { context: { message_id: m.replyToWamid } } : {}) };
    const c = m.content as any;
    let media: { id: string; name: string | null } | undefined;
    if (m.mediaId) {
      const f = await this.db.mediaFile.findUniqueOrThrow({ where: { id: m.mediaId } });
      // One upload serves the whole campaign; Meta keeps uploaded media for 30 days.
      const key = `${config.QUEUE_PREFIX}:wamedia:${number.id}:${f.id}`;
      let id = await this.queues.redis.get(key);
      if (!id) { id = await driver.uploadMedia(number.phoneNumberId, await this.storage.read(f.path), f.mime, f.name ?? 'file'); await this.queues.redis.set(key, id, 'EX', 25 * 86400); }
      media = { id, name: f.name };
    }
    if (m.type === 'text') return { ...base, text: { body: m.text, preview_url: true } };
    if (m.type === 'interactive') return { ...base, interactive: c.interactive };
    if (m.type === 'template') {
      const t = await this.db.template.findUniqueOrThrow({ where: { id: m.templateId! } });
      return { ...base, template: { name: t.name, language: { code: t.language }, components: buildSend(t, c.values, media?.id, media?.name ?? undefined) } };
    }
    return { ...base, [m.type]: { id: media!.id, ...(m.text && m.type !== 'audio' ? { caption: m.text } : {}), ...(m.type === 'document' ? { filename: media!.name ?? 'document' } : {}) } };
  }

  async fail(m: Pick<Message, 'id' | 'tenantId' | 'conversationId' | 'holdAmount' | 'chargeStatus' | 'campaignId'>, code: number, message: string) {
    const won = await this.db.message.updateMany({ where: { id: m.id, status: { in: ['QUEUED', 'SENDING', 'SENT'] } }, data: { status: 'FAILED', failedAt: new Date(), errorCode: code || null, errorMessage: message.slice(0, 500) } });
    if (!won.count) return;
    await this.wallets.release(m);
    this.push(m, { status: 'FAILED', errorMessage: message });
    await this.events.emit(m.tenantId, 'message.status', { messageId: m.id, status: 'failed', error: { code, message } });
  }
  private async push(m: Pick<Message, 'id' | 'tenantId' | 'conversationId' | 'campaignId'>, patch: object) {
    if (m.campaignId) return; // campaign pages poll aggregates instead of streaming every message
    const conv = await this.db.conversation.findUnique({ where: { id: m.conversationId }, select: { assigneeId: true } });
    this.rt.toInbox(m.tenantId, conv?.assigneeId ?? null, 'message.status', { id: m.id, conversationId: m.conversationId, ...patch });
  }

  /** Reacts to errors that affect the whole account, not one message. */
  private async accountProblem(a: WaAccount, code: number, templateId: string | null) {
    if ([132015, 132016].includes(code) && templateId) {
      await this.db.template.update({ where: { id: templateId }, data: { status: code === 132015 ? 'PAUSED' : 'DISABLED' } });
      return this.pause(a.tenantId, 'WhatsApp paused this template because of low quality', { templateId });
    }
    const map: Record<number, [string, string]> = {
      0: ['TOKEN_INVALID', 'Access expired. Reconnect this WhatsApp account.'], 190: ['TOKEN_INVALID', 'Access expired. Reconnect this WhatsApp account.'],
      368: ['RESTRICTED', 'Meta restricted this account for a policy violation.'], 131031: ['RESTRICTED', 'Meta locked this account.'],
      131042: ['PAYMENT_ISSUE', 'Meta could not charge the payment method on this WhatsApp account.'], 131048: ['CONNECTED', 'WhatsApp limited sending because messages were reported as spam.'],
    };
    const hit = code === 0 ? undefined : map[code];
    if (!hit) return;
    await this.db.waAccount.update({ where: { id: a.id }, data: { status: hit[0], statusDetail: hit[1] } });
    await this.pause(a.tenantId, hit[1], { accountId: a.id });
  }
  async pause(tenantId: string, reason: string, by: { templateId?: string; accountId?: string }) {
    const numbers = by.accountId ? (await this.db.waNumber.findMany({ where: { accountId: by.accountId }, select: { id: true } })).map((n) => n.id) : undefined;
    const r = await this.db.campaign.updateMany({ where: { tenantId, status: 'RUNNING', templateId: by.templateId, numberId: numbers ? { in: numbers } : undefined }, data: { status: 'PAUSED', pauseReason: reason } });
    // One alert per problem and hour, not one per failed message.
    if (await this.queues.lock(`alert:${tenantId}:${reason}`, 3_600_000)) await this.rt.notify(tenantId, { type: 'WHATSAPP', title: r.count ? 'Campaign paused' : 'WhatsApp needs attention', body: reason, link: '/app/channels' });
  }

  /** Status webhook. Matched by our id first, because it can arrive before the send call returns. */
  async status(s: any) {
    const own = s.biz_opaque_callback_data;
    const m = (own && (await this.db.message.findUnique({ where: { id: String(own) } }).catch(() => null))) || (await this.db.message.findUnique({ where: { wamid: s.id } }));
    if (!m || m.direction !== 'OUT') return;
    const next = String(s.status).toUpperCase();
    const at = new Date(Number(s.timestamp) * 1000 || Date.now());
    if (next === 'FAILED') {
      const e = s.errors?.[0];
      await this.fail(m, e?.code ?? 0, e?.error_data?.details ?? e?.title ?? 'Not delivered');
      if (e?.code) await this.accountProblem((await this.db.waNumber.findUniqueOrThrow({ where: { id: m.numberId }, include: { account: true } })).account, e.code, m.templateId);
      return;
    }
    if (!(next in RANK)) return;
    const lower = Object.keys(RANK).filter((k) => RANK[k] < RANK[next] || k === 'FAILED');
    const changed = await this.db.message.updateMany({
      where: { id: m.id, status: { in: lower } },
      data: { status: next, wamid: m.wamid ?? s.id, errorCode: null, errorMessage: null, failedAt: null, ...(next === 'SENT' ? { sentAt: at } : next === 'DELIVERED' ? { deliveredAt: at } : { readAt: at, deliveredAt: m.deliveredAt ?? at }) },
    });
    if (s.pricing) await this.db.message.update({ where: { id: m.id }, data: { pricing: s.pricing } });
    // Meta may skip "delivered" when a message is read instantly.
    if (next === 'DELIVERED' || next === 'READ') await this.charge(m, s.pricing ?? m.pricing);
    if (changed.count) { this.push(m, { status: next }); await this.events.emit(m.tenantId, 'message.status', { messageId: m.id, wamid: s.id, status: next.toLowerCase(), timestamp: at }); }
  }
  private async charge(m: Message, pricing: any) {
    const type = pricing?.type;
    if (m.chargeStatus !== 'HELD' && !(m.chargeStatus === 'RELEASED' && type === 'regular')) return;
    if (type && type !== 'regular') return this.wallets.settle(m, new Prisma.Decimal(0), '');
    const category = (String(pricing?.category ?? m.category).replace(/^authentication.*/, 'authentication').replace(/^marketing.*/, 'marketing').toUpperCase()) as Category;
    if (!type && category === 'SERVICE') return; // wait for the webhook that carries pricing
    const contact = await this.db.contact.findUnique({ where: { id: m.contactId } });
    const tenant = await this.db.tenant.findUniqueOrThrow({ where: { id: m.tenantId } });
    // Same category as reserved: charge exactly what was held, even if the rate card changed since.
    const amount = category === m.category && m.holdAmount.gt(0) ? m.holdAmount : (await this.wallets.rate(tenant, contact && destination(contact), category)) ?? m.holdAmount;
    await this.wallets.settle(m, amount, `${category.toLowerCase()} message to ${contact?.phone ?? 'customer'}`);
  }

  /** Repairs anything a crash or lost webhook left behind. Runs every few minutes. */
  async sweep() {
    const ago = (min: number) => new Date(Date.now() - min * 60_000);
    const stuck = await this.db.message.findMany({ where: { status: 'QUEUED', createdAt: { lt: ago(5) } }, select: { id: true }, take: 1000 });
    if (stuck.length) await this.queues.addBulk('send', stuck.map((m) => ({ data: { messageId: m.id }, opts: { jobId: m.id, priority: 10 } })));
    for (const m of await this.db.message.findMany({ where: { status: 'SENDING', claimedAt: { lt: ago(60) } }, take: 500 })) await this.fail(m, 0, 'WhatsApp never confirmed this message');
    // Meta tries to deliver for up to 30 days; after that nothing can be charged.
    for (const m of await this.db.message.findMany({ where: { chargeStatus: 'HELD', createdAt: { lt: ago(31 * 1440) } }, take: 500 })) await this.wallets.release(m);
  }
}
