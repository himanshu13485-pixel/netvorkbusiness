import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Injectable, Logger, NotFoundException, OnModuleInit, Param, Patch, Post } from '@nestjs/common';
import { Contact, Conversation, Flow, FlowSession, Prisma, Tenant, WaNumber } from '@prisma/client';
import { z } from 'zod';
import { Entitlements } from '../core/entitlements';
import { Can, Ctx, GetCtx, Needs, zod } from '../core/http';
import { assertPublicUrl, safeRequest } from '../core/net';
import { Db } from '../core/prisma';
import { Queues } from '../core/queue';
import { Realtime } from '../core/realtime';
import { Audit } from '../core/services';
import { Ai } from './ai';
import { Contacts } from './contacts';
import { TenantSettings, tenantSettings } from './tenants';
import { Messaging, Outgoing } from './whatsapp/messaging';

export const NODE_TYPES = ['start', 'message', 'media', 'buttons', 'list', 'question', 'condition', 'delay', 'tag', 'attribute', 'template', 'http', 'ai', 'assign', 'resolve'] as const;
const node = z.object({ id: z.string().min(1).max(64), type: z.enum(NODE_TYPES), position: z.object({ x: z.number(), y: z.number() }), data: z.record(z.string(), z.any()).default({}) });
const edge = z.object({ id: z.string().max(200), source: z.string(), target: z.string(), sourceHandle: z.string().nullish() });
const graphDto = z.object({ nodes: z.array(node).max(200), edges: z.array(edge).max(400) });
export type Graph = z.infer<typeof graphDto>;
type Node = z.infer<typeof node>;
const flowDto = z.object({
  name: z.string().trim().min(1).max(100), triggerType: z.enum(['KEYWORD', 'WELCOME', 'ANY_MESSAGE', 'AD_REFERRAL', 'EVENT', 'MANUAL']),
  trigger: z.object({ keywords: z.array(z.string().trim().min(1).max(60)).max(50).optional(), match: z.enum(['exact', 'contains']).optional(), event: z.string().trim().max(60).optional(), cancelOn: z.array(z.string().max(60)).max(10).optional() }).default({}),
  graph: graphDto,
});

/** Problems that would stop a flow from working. Checked before it goes live. */
export function validateFlow(f: { triggerType: string; trigger: any; graph: Graph }): string[] {
  const p: string[] = [], { nodes, edges } = f.graph, ids = new Set(nodes.map((n) => n.id));
  const starts = nodes.filter((n) => n.type === 'start');
  if (starts.length !== 1) p.push('The flow needs exactly one Start step');
  else if (!edges.some((e) => e.source === starts[0].id)) p.push('Connect the Start step to the first step');
  if (f.triggerType === 'KEYWORD' && !f.trigger?.keywords?.length) p.push('Add at least one keyword');
  if (f.triggerType === 'EVENT' && !f.trigger?.event) p.push('Choose the event that starts this flow');
  if (edges.some((e) => !ids.has(e.source) || !ids.has(e.target))) p.push('A connection points to a missing step');
  for (const n of nodes) {
    const d = n.data, need = (ok: any, m: string) => { if (!ok) p.push(m); };
    if (['message', 'buttons', 'list', 'question'].includes(n.type)) need(String(d.text ?? '').trim(), `A ${n.type} step has no text`);
    if (n.type === 'buttons') { const b = d.buttons ?? []; need(b.length >= 1 && b.length <= 3, 'Use 1 to 3 buttons'); need(b.every((x: any) => x.title?.trim() && x.title.length <= 20), 'Button labels need 1 to 20 characters'); need(new Set(b.map((x: any) => x.title?.trim())).size === b.length, 'Button labels must be different'); }
    if (n.type === 'list') { const r = d.rows ?? []; need(r.length >= 1 && r.length <= 10, 'A list needs 1 to 10 options'); need(r.every((x: any) => x.title?.trim() && x.title.length <= 24), 'List options need 1 to 24 characters'); }
    if (n.type === 'question') need(/^[a-z][a-z0-9_]*$/.test(d.saveTo ?? ''), 'Choose where to save the answer');
    if (n.type === 'attribute') need(/^[a-z][a-z0-9_]*$/.test(d.key ?? ''), 'Choose the contact field to set');
    if (n.type === 'media') need(d.mediaId, 'A media step has no file');
    if (n.type === 'template') need(d.templateId, 'A template step has no template');
    if (n.type === 'tag') need(d.tag?.trim(), 'A tag step has no tag');
    if (n.type === 'delay') need(Number(d.minutes) > 0 && Number(d.minutes) <= 43_200, 'A wait must be between 1 minute and 30 days');
    if (n.type === 'condition') need((d.rules ?? []).length, 'A condition has no rules');
    if (n.type === 'http') try { assertPublicUrl(String(d.url ?? '').replace(/\{\{.*?\}\}/g, 'x')); } catch (e: any) { p.push(`Web request: ${e.message}`); }
  }
  return [...new Set(p)];
}

export function isOpen(s: TenantSettings, tz: string, now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map((p) => [p.type, p.value]));
  const h = s.hours[parts.weekday.toLowerCase()], t = `${parts.hour}:${parts.minute}`;
  if (!h) return false;
  return h[0] <= h[1] ? t >= h[0] && t < h[1] : t >= h[0] || t < h[1]; // overnight shifts
}
export function fill(text: string, c: Pick<Contact, 'name' | 'phone' | 'email' | 'attributes'>, vars: Record<string, any> = {}) {
  const bag: Record<string, any> = { ...((c.attributes as object) ?? {}), name: c.name, first_name: c.name?.split(' ')[0], phone: c.phone, email: c.email, ...vars };
  return String(text ?? '').replace(/\{\{\s*([\w.]+)\s*(?:\|\s*([^}]*))?\}\}/g, (_, k, alt) => { const v = k.split('.').reduce((o: any, x: string) => o?.[x], bag); return String(v ?? alt ?? '').trim(); });
}
export function test(rules: { field: string; op: string; value?: string }[], match: string, c: Contact, tags: string[], vars: Record<string, any>) {
  const one = (r: { field: string; op: string; value?: string }) => {
    const want = String(r.value ?? '').trim().toLowerCase();
    if (r.field === 'tag') { const has = tags.some((t) => t.toLowerCase() === want); return r.op === 'isNot' ? !has : has; }
    const got = fill(`{{${r.field}}}`, c, vars).toLowerCase();
    switch (r.op) { case 'is': return got === want; case 'isNot': return got !== want; case 'contains': return got.includes(want); case 'empty': return !got; case 'notEmpty': return !!got; case 'gt': return Number(got) > Number(want); case 'lt': return Number(got) < Number(want); default: return false; }
  };
  return match === 'ANY' ? rules.some(one) : rules.every(one);
}
const ACTIVE = ['RUNNING', 'WAITING_REPLY', 'WAITING_TIME'];
interface Input { text: string; replyId?: string }

@Injectable()
export class Flows implements OnModuleInit {
  private log = new Logger('Flows');
  constructor(private db: Db, private queues: Queues, private messaging: Messaging, private ent: Entitlements, private contacts: Contacts, private ai: Ai, private rt: Realtime) {}
  onModuleInit() {
    this.queues.process<any>('flow', 10, async (d) => {
      const key = d.kind === 'inbound' ? (await this.db.message.findUnique({ where: { id: d.messageId }, select: { conversationId: true } }))?.conversationId : (await this.db.flowSession.findUnique({ where: { id: d.sessionId }, select: { conversationId: true } }))?.conversationId;
      if (!key) return;
      // One step at a time per conversation, so quick replies cannot run a flow twice.
      if (!(await this.queues.lock(`flow:${key}`, 90_000))) return void (await this.queues.add('flow', d, { delay: 1000 }));
      try { d.kind === 'inbound' ? await this.inbound(d.messageId, d.first, d.ad) : await this.resume(d.sessionId); } finally { await this.queues.unlock(`flow:${key}`); }
    });
  }

  private async inbound(messageId: string, first: boolean, ad: boolean) {
    const m = await this.db.message.findUnique({ where: { id: messageId }, include: { conversation: { include: { contact: true, number: true } } } });
    if (!m || m.conversation.botPaused) return;
    const { conversation: conv } = m, tenant = await this.db.tenant.findUniqueOrThrow({ where: { id: m.tenantId } });
    const e = await this.ent.get(m.tenantId);
    if (!e.active || tenant.status !== 'ACTIVE') return;
    const text = (m.text ?? '').trim(), lower = text.toLowerCase(), input: Input = { text, replyId: (m.content as any)?.replyId };

    if (e.features.has('flows')) {
      const session = await this.db.flowSession.findFirst({ where: { conversationId: conv.id, status: 'WAITING_REPLY' }, orderBy: { createdAt: 'desc' } });
      if (session && (await this.answer(session, input))) return;
      const flows = await this.db.flow.findMany({ where: { tenantId: m.tenantId, isActive: true, triggerType: { in: ['KEYWORD', 'WELCOME', 'ANY_MESSAGE', 'AD_REFERRAL'] } }, orderBy: { createdAt: 'asc' } });
      const word = (f: Flow, exact: boolean) => { const t = f.trigger as any; return (t.keywords ?? []).some((k: string) => (exact ? lower === k.toLowerCase() : t.match === 'contains' && new RegExp(`(^|[^\\p{L}\\p{N}])${k.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}])`, 'u').test(lower))); };
      const kw = flows.filter((f) => f.triggerType === 'KEYWORD');
      const flow = kw.find((f) => word(f, true)) ?? kw.find((f) => word(f, false)) ?? (ad ? flows.find((f) => f.triggerType === 'AD_REFERRAL') : undefined) ?? (first ? flows.find((f) => f.triggerType === 'WELCOME') : undefined) ?? flows.find((f) => f.triggerType === 'ANY_MESSAGE');
      if (flow) return void (await this.start(flow, conv.contact, conv, { last_message: text }));
    }
    const s = tenantSettings(tenant.settings), say = (t: string) => this.messaging.queue(tenant, conv.contact, conv.number, { type: 'text', text: fill(t, conv.contact) }, { type: 'BOT' }).catch((x) => this.log.warn(x.message));
    if (s.away.enabled && s.away.text && !isOpen(s, tenant.timezone)) { if (await this.queues.lock(`away:${conv.id}`, 4 * 3_600_000)) await say(s.away.text); if (!s.ai.enabled) return; }
    else if (first && s.welcome.enabled && s.welcome.text) { await say(s.welcome.text); if (!s.ai.enabled) return; }
    if (s.ai.enabled && e.features.has('ai') && text) await this.aiReply(tenant, conv, conv.contact, conv.number);
  }

  /** True when the AI answered; false when a person should take over. */
  private async aiReply(tenant: Tenant, conv: Conversation, contact: Contact, number: WaNumber) {
    const rows = await this.db.message.findMany({ where: { conversationId: conv.id, direction: { in: ['IN', 'OUT'] }, text: { not: null } }, orderBy: { createdAt: 'desc' }, take: 20 });
    const r = await this.ai.reply(tenant, rows.reverse().map((m) => ({ from: m.direction === 'IN' ? 'customer' as const : 'business' as const, text: m.text! })));
    if (r?.reply && !r.handoff) { await this.messaging.queue(tenant, contact, number, { type: 'text', text: r.reply }, { type: 'AI' }); return true; }
    const hand = r?.reply || tenantSettings(tenant.settings).ai.handoffMessage;
    if (hand) await this.messaging.queue(tenant, contact, number, { type: 'text', text: hand }, { type: 'AI' }).catch(() => undefined);
    await this.handoff(conv, contact); return false;
  }
  private async handoff(conv: Conversation, contact: Contact, assigneeId?: string | null) {
    const member = assigneeId ? await this.db.membership.findFirst({ where: { tenantId: conv.tenantId, userId: assigneeId, isActive: true } }) : null;
    const c = await this.db.conversation.update({ where: { id: conv.id }, data: { botPaused: true, status: 'OPEN', ...(member ? { assigneeId: member.userId } : {}) } });
    await this.rt.notify(conv.tenantId, { userId: c.assigneeId ?? undefined, type: 'HANDOFF', title: 'A customer is waiting for a person', body: contact.name ?? contact.phone ?? '', link: `/app/inbox/${conv.id}` });
    this.rt.toTenant(conv.tenantId, 'conversation.updated', { id: conv.id });
  }

  async start(flow: Flow, contact: Contact, conv: Conversation, vars: Record<string, any> = {}) {
    const first = (flow.graph as unknown as Graph).nodes.find((n) => n.type === 'start');
    if (!first) return;
    await this.db.flowSession.updateMany({ where: { conversationId: conv.id, status: { in: flow.triggerType === 'EVENT' ? ['WAITING_REPLY'] : ACTIVE } }, data: { status: 'CANCELED' } });
    const s = await this.db.flowSession.create({ data: { tenantId: flow.tenantId, flowId: flow.id, contactId: contact.id, conversationId: conv.id, nodeId: first.id, variables: vars as Prisma.InputJsonValue } });
    await this.db.flow.update({ where: { id: flow.id }, data: { runs: { increment: 1 } } });
    await this.run(s, null);
  }
  /** Store events and API events. Starts matching flows and cancels waits such as abandoned-cart reminders. */
  async event(tenantId: string, event: string, contact: Contact, vars: Record<string, any>) {
    const flows = await this.db.flow.findMany({ where: { tenantId, triggerType: 'EVENT' } });
    const cancel = flows.filter((f) => ((f.trigger as any).cancelOn ?? []).includes(event)).map((f) => f.id);
    if (cancel.length) await this.db.flowSession.updateMany({ where: { tenantId, contactId: contact.id, flowId: { in: cancel }, status: { in: ACTIVE } }, data: { status: 'CANCELED' } });
    const e = await this.ent.get(tenantId);
    if (!e.active || !e.features.has('flows')) return 0;
    const hit = flows.filter((f) => f.isActive && (f.trigger as any).event === event);
    if (!hit.length) return 0;
    const number = await this.db.waNumber.findFirst({ where: { tenantId, account: { status: 'CONNECTED' } }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] });
    if (!number) return 0;
    const conv = await this.messaging.conversation(tenantId, contact.id, number.id);
    for (const f of hit) {
      // A cart that keeps changing restarts the wait instead of sending several reminders.
      await this.db.flowSession.updateMany({ where: { flowId: f.id, contactId: contact.id, status: 'WAITING_TIME' }, data: { status: 'CANCELED' } });
      await this.start(f, contact, conv, { ...vars, event });
    }
    return hit.length;
  }

  private async resume(id: string) {
    const s = await this.db.flowSession.findUnique({ where: { id }, include: { flow: true } });
    if (s?.status !== 'WAITING_TIME' || (s.resumeAt && +s.resumeAt > Date.now() + 1000)) return;
    if (!s.flow.isActive) return void (await this.db.flowSession.update({ where: { id }, data: { status: 'CANCELED' } }));
    await this.run(await this.db.flowSession.update({ where: { id }, data: { status: 'RUNNING', resumeAt: null, nodeId: this.next(s.flow.graph as any, s.nodeId!) } }), null);
  }
  private next(g: Graph, from: string, handle?: string | null) {
    const out = g.edges.filter((e) => e.source === from);
    return (handle ? out.find((e) => e.sourceHandle === handle) : out.find((e) => !e.sourceHandle) ?? out[0])?.target ?? null;
  }
  /** Feeds a customer reply to the waiting step. False means the reply does not belong to this flow. */
  private async answer(s: FlowSession, input: Input): Promise<boolean> {
    const flow = await this.db.flow.findUnique({ where: { id: s.flowId } });
    const g = flow?.graph as unknown as Graph, n = g?.nodes.find((x) => x.id === s.nodeId);
    const end = (status: string) => this.db.flowSession.update({ where: { id: s.id }, data: { status } });
    if (!flow?.isActive || !n || +s.updatedAt < Date.now() - 24 * 3_600_000) { await end('CANCELED'); return false; }
    const vars: any = { ...(s.variables as object), last_message: input.text };
    let to: string | null;
    if (n.type === 'buttons' || n.type === 'list') {
      const opts: { id: string; title: string }[] = n.data.buttons ?? n.data.rows ?? [];
      const o = opts.find((x) => x.id === input.replyId) ?? opts.find((x) => x.title.trim().toLowerCase() === input.text.toLowerCase());
      to = o ? this.next(g, n.id, o.id) : g.edges.find((e) => e.source === n.id && e.sourceHandle === 'other')?.target ?? null;
      if (o && n.data.saveTo) vars[n.data.saveTo] = o.title;
      if (!o && !to) { await end('CANCELED'); return false; }
    } else {
      const ok = { email: /^\S+@\S+\.\S+$/, number: /^-?\d+([.,]\d+)?$/, phone: /^\+?[\d\s-]{8,18}$/ }[n.data.kind as string];
      if ((ok && !ok.test(input.text)) || !input.text) {
        const tries = (vars._tries ?? 0) + 1;
        if (tries < 3) { await this.db.flowSession.update({ where: { id: s.id }, data: { variables: { ...vars, _tries: tries } } }); await this.say(s, { type: 'text', text: n.data.retryText || 'Sorry, that does not look right. Please try again.' }); return true; }
      }
      delete vars._tries; vars[n.data.saveTo] = input.text.slice(0, 500);
      const c = await this.db.contact.findUniqueOrThrow({ where: { id: s.contactId } });
      await this.db.contact.update({ where: { id: c.id }, data: n.data.saveTo === 'name' ? { name: input.text.slice(0, 120) } : n.data.saveTo === 'email' ? { email: input.text.slice(0, 200) } : { attributes: { ...(c.attributes as object), [n.data.saveTo]: input.text.slice(0, 500) } } });
      to = this.next(g, n.id);
    }
    await this.run(await this.db.flowSession.update({ where: { id: s.id }, data: { status: 'RUNNING', nodeId: to, variables: vars } }), input);
    return true;
  }

  private async say(s: FlowSession, out: Outgoing) {
    const [tenant, conv] = await Promise.all([this.db.tenant.findUniqueOrThrow({ where: { id: s.tenantId } }), this.db.conversation.findUniqueOrThrow({ where: { id: s.conversationId }, include: { contact: true, number: true } })]);
    return this.messaging.queue(tenant, conv.contact, conv.number, out, { type: 'BOT', id: s.flowId });
  }

  private async run(s: FlowSession, _input: Input | null) {
    const flow = await this.db.flow.findUniqueOrThrow({ where: { id: s.flowId } }), g = flow.graph as unknown as Graph;
    const vars = { ...(s.variables as any) };
    let id = s.nodeId, steps = s.steps;
    const save = (data: Prisma.FlowSessionUpdateInput) => this.db.flowSession.update({ where: { id: s.id }, data: { steps, variables: vars, ...data } });
    try {
      while (id) {
        const n: Node | undefined = g.nodes.find((x) => x.id === id);
        if (!n) break;
        if (++steps > 100) throw new Error('Stopped after 100 steps. The flow may loop forever.');
        // An agent may have replied, or the flow been cancelled, while a step was running.
        if ((await this.db.flowSession.findUniqueOrThrow({ where: { id: s.id } })).status === 'CANCELED') return;
        const contact = await this.db.contact.findUniqueOrThrow({ where: { id: s.contactId }, include: { tags: { include: { tag: true } } } });
        const d = n.data, f = (t: string) => fill(t, contact, vars);
        let handle: string | null = null;
        switch (n.type) {
          case 'start': break;
          case 'message': await this.say(s, { type: 'text', text: f(d.text) }); break;
          case 'media': { const k = await this.db.mediaFile.findFirst({ where: { id: d.mediaId, tenantId: s.tenantId } }); if (!k) throw new Error('File not found'); const t = k.mime.split('/')[0]; await this.say(s, { type: (['image', 'video', 'audio'].includes(t) ? t : 'document') as any, mediaId: k.id, caption: d.caption ? f(d.caption) : undefined }); break; }
          case 'buttons':
            await this.say(s, { type: 'interactive', text: f(d.text), interactive: { type: 'button', body: { text: f(d.text).slice(0, 1024) }, ...(d.footer ? { footer: { text: f(d.footer).slice(0, 60) } } : {}), action: { buttons: d.buttons.map((b: any) => ({ type: 'reply', reply: { id: b.id, title: b.title.slice(0, 20) } })) } } });
            return void (await save({ status: 'WAITING_REPLY', nodeId: n.id }));
          case 'list':
            await this.say(s, { type: 'interactive', text: f(d.text), interactive: { type: 'list', body: { text: f(d.text).slice(0, 4096) }, action: { button: (d.buttonText || 'Choose').slice(0, 20), sections: [{ title: (d.buttonText || 'Options').slice(0, 24), rows: d.rows.map((r: any) => ({ id: r.id, title: r.title.slice(0, 24), ...(r.description ? { description: r.description.slice(0, 72) } : {}) })) }] } } });
            return void (await save({ status: 'WAITING_REPLY', nodeId: n.id }));
          case 'question': await this.say(s, { type: 'text', text: f(d.text) }); return void (await save({ status: 'WAITING_REPLY', nodeId: n.id }));
          case 'condition': handle = test(d.rules ?? [], d.match ?? 'ALL', contact, contact.tags.map((t) => t.tag.name), vars) ? 'yes' : 'no'; break;
          case 'delay': { const ms = Number(d.minutes) * 60_000; await save({ status: 'WAITING_TIME', nodeId: n.id, resumeAt: new Date(Date.now() + ms) }); await this.queues.add('flow', { kind: 'resume', sessionId: s.id }, { delay: ms }); return; }
          case 'tag': {
            const [tagId] = await this.contacts.tagIds(s.tenantId, [d.tag]);
            if (d.action === 'remove') await this.db.contactTag.deleteMany({ where: { contactId: contact.id, tagId } }); else await this.db.contactTag.createMany({ data: [{ contactId: contact.id, tagId }], skipDuplicates: true });
            break;
          }
          case 'attribute': await this.db.contact.update({ where: { id: contact.id }, data: { attributes: { ...(contact.attributes as object), [d.key]: f(d.value ?? '').slice(0, 500) } } }); break;
          case 'template': await this.say(s, { type: 'template', templateId: d.templateId, values: Object.fromEntries(Object.entries(d.values ?? {}).map(([k, v]) => [k, f(String(v))])), mediaId: d.mediaId }); break;
          case 'http': {
            try {
              const r = await safeRequest(String(d.url).replace(/\{\{.*?\}\}/g, (m) => encodeURIComponent(f(m))), { method: d.method ?? 'POST', headers: { 'content-type': 'application/json' }, body: d.method === 'GET' ? undefined : JSON.stringify({ contact: { id: contact.id, name: contact.name, phone: contact.phone, email: contact.email, attributes: contact.attributes }, variables: vars }) });
              let json: any = r.body.slice(0, 5000); try { json = JSON.parse(r.body); } catch { /* plain text is fine */ }
              if (JSON.stringify(json).length < 20_000) vars[d.saveTo || 'response'] = json;
              handle = r.status >= 200 && r.status < 300 ? 'success' : 'error';
            } catch { handle = 'error'; }
            break;
          }
          case 'ai': {
            const conv = await this.db.conversation.findUniqueOrThrow({ where: { id: s.conversationId }, include: { number: true } });
            const tenant = await this.db.tenant.findUniqueOrThrow({ where: { id: s.tenantId } });
            if (!(await this.ent.get(s.tenantId)).features.has('ai')) throw new Error('The AI assistant is not included in this plan');
            if (!(await this.aiReply(tenant, conv, contact, conv.number))) return void (await save({ status: 'DONE', nodeId: n.id }));
            break;
          }
          case 'assign': await this.handoff(await this.db.conversation.findUniqueOrThrow({ where: { id: s.conversationId } }), contact, d.userId); return void (await save({ status: 'DONE', nodeId: n.id }));
          case 'resolve': await this.db.conversation.update({ where: { id: s.conversationId }, data: { status: 'RESOLVED', resolvedAt: new Date(), unread: 0 } }); return void (await save({ status: 'DONE', nodeId: n.id }));
        }
        id = this.next(g, n.id, handle);
        await save({ nodeId: id });
      }
      await save({ status: 'DONE' });
    } catch (e: any) {
      const why = String(e.response?.message ?? e.message).slice(0, 500);
      this.log.warn(`Flow "${flow.name}" stopped: ${why}`);
      await save({ status: 'FAILED', nodeId: id, error: why });
    }
  }
  /** Delayed jobs can be lost if Redis is cleared; the database is the source of truth. */
  async sweep() {
    for (const s of await this.db.flowSession.findMany({ where: { status: 'WAITING_TIME', resumeAt: { lt: new Date(Date.now() - 60_000) } }, select: { id: true }, take: 500 })) await this.queues.add('flow', { kind: 'resume', sessionId: s.id });
  }
}

@Controller('flows')
export class FlowsController {
  constructor(private db: Db, private ent: Entitlements, private audit: Audit, private flows: Flows, private messaging: Messaging) {}
  @Can('automation.view') @Get() list(@GetCtx() c: Ctx) { return c.db.flow.findMany({ orderBy: { updatedAt: 'desc' }, select: { id: true, name: true, isActive: true, triggerType: true, trigger: true, runs: true, updatedAt: true } }); }
  @Can('automation.view') @Get(':id')
  async one(@GetCtx() c: Ctx, @Param('id') id: string) {
    const f = await c.db.flow.findUnique({ where: { id } });
    if (!f) throw new NotFoundException('Flow not found');
    const [stats, failures] = await Promise.all([this.db.flowSession.groupBy({ by: ['status'], where: { tenantId: c.tenantId, flowId: id }, _count: true }), c.db.flowSession.findMany({ where: { flowId: id, status: 'FAILED' }, orderBy: { updatedAt: 'desc' }, take: 5, select: { error: true, updatedAt: true, nodeId: true } })]);
    return { ...f, problems: validateFlow(f as any), stats: Object.fromEntries(stats.map((s) => [s.status, s._count])), failures };
  }
  private async refs(c: Ctx, g: Graph) {
    for (const n of g.nodes) {
      if (n.type === 'template' && n.data.templateId && !(await c.db.template.findUnique({ where: { id: String(n.data.templateId) } }))) throw new BadRequestException('A template step uses a template that no longer exists');
      if (n.type === 'media' && n.data.mediaId && !(await c.db.mediaFile.findUnique({ where: { id: String(n.data.mediaId) } }))) throw new BadRequestException('A media step uses a missing file');
    }
  }
  @Can('automation.manage') @Needs('flows') @Post()
  async create(@GetCtx() c: Ctx, @Body(zod(flowDto)) b: any) { await this.refs(c, b.graph); const f = await this.db.flow.create({ data: { ...b, tenantId: c.tenantId } }); await this.audit.log(c, 'flow.created', 'Flow', f.id, { name: f.name }); return f; }
  @Can('automation.manage') @Needs('flows') @Patch(':id')
  async update(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(flowDto)) b: any) {
    const f = await c.db.flow.findUnique({ where: { id } });
    if (!f) throw new NotFoundException('Flow not found');
    await this.refs(c, b.graph);
    const problems = validateFlow(b);
    if (f.isActive && problems.length) throw new BadRequestException(`This flow is live. Fix this first: ${problems[0]}`);
    await c.db.flow.update({ where: { id }, data: b }); return { problems };
  }
  @Can('automation.manage') @Needs('flows') @HttpCode(200) @Post(':id/active')
  async activate(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(z.object({ active: z.boolean() }))) b: any) {
    const f = await c.db.flow.findUnique({ where: { id } });
    if (!f) throw new NotFoundException('Flow not found');
    if (b.active && !f.isActive) { const p = validateFlow(f as any); if (p.length) throw new BadRequestException(p[0]); await this.ent.assertRoom(c.tenantId, 'flows'); }
    await c.db.flow.update({ where: { id }, data: { isActive: b.active } });
    if (!b.active) await c.db.flowSession.updateMany({ where: { flowId: id, status: { in: ACTIVE } }, data: { status: 'CANCELED' } });
    await this.audit.log(c, b.active ? 'flow.activated' : 'flow.deactivated', 'Flow', id); return { ok: true };
  }
  /** Runs a flow for one contact, e.g. from the inbox. */
  @Can('inbox.reply') @Needs('flows') @HttpCode(200) @Post(':id/start')
  async start(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(z.object({ conversationId: z.string() }))) b: any) {
    const [f, conv] = await Promise.all([c.db.flow.findUnique({ where: { id } }), c.db.conversation.findUnique({ where: { id: b.conversationId }, include: { contact: true } })]);
    if (!f || !conv) throw new NotFoundException('Flow or conversation not found');
    if (!f.isActive) throw new BadRequestException('Turn this flow on first');
    await c.db.conversation.update({ where: { id: conv.id }, data: { botPaused: false } });
    await this.flows.start(f, conv.contact, conv); return { ok: true };
  }
  @Can('automation.manage') @Delete(':id')
  async remove(@GetCtx() c: Ctx, @Param('id') id: string) { await c.db.flow.delete({ where: { id } }); await this.audit.log(c, 'flow.deleted', 'Flow', id); return { ok: true }; }
}
