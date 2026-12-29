import { Injectable } from '@nestjs/common';
import { WaAccount } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { config } from '../../core/config';
import { decrypt } from '../../core/crypto';
import { Db } from '../../core/prisma';
import { Queues } from '../../core/queue';

export class GraphError extends Error {
  constructor(message: string, readonly code: number, readonly status: number, readonly retryable: boolean, /** The request may have been processed. */ readonly ambiguous = false, readonly details?: string) { super(message); }
}
// Temporary conditions from Meta's error reference where sending again is safe and useful.
const RETRY = new Set([1, 2, 4, 80007, 130429, 131000, 131016, 131056, 131057, 133004]);
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'ENETUNREACH', 'EHOSTUNREACH']);

export interface Driver {
  send(phoneNumberId: string, payload: object): Promise<{ wamid: string }>;
  markRead(phoneNumberId: string, wamid: string, typing?: boolean): Promise<void>;
  uploadMedia(phoneNumberId: string, data: Buffer, mime: string, name: string): Promise<string>;
  downloadMedia(mediaId: string): Promise<{ data: Buffer; mime: string }>;
  uploadSample(data: Buffer, mime: string, name: string): Promise<string>;
  listTemplates(wabaId: string): Promise<any[]>;
  createTemplate(wabaId: string, body: object): Promise<{ id: string; status: string; category?: string }>;
  editTemplate(metaId: string, body: object): Promise<void>;
  deleteTemplate(wabaId: string, name: string, metaId?: string | null): Promise<void>;
  account(wabaId: string): Promise<{ name: string; businessId?: string; limit?: number | null }>;
  numbers(wabaId: string): Promise<{ id: string; display: string; name?: string; quality?: string; throughput?: number; status?: string }[]>;
  register(phoneNumberId: string, pin: string): Promise<void>;
  subscribe(wabaId: string): Promise<void>;
  getProfile(phoneNumberId: string): Promise<object>;
  setProfile(phoneNumberId: string, profile: object): Promise<void>;
}

export function parseLimit(tier?: string | number | null): number | null | undefined {
  if (tier === undefined || tier === null) return undefined;
  if (typeof tier === 'number') return tier < 0 ? null : tier;
  if (/UNLIMITED/i.test(tier)) return null;
  const m = /(\d+)(K)?/i.exec(tier);
  return m ? Number(m[1]) * (m[2] ? 1000 : 1) : undefined;
}

export class LiveDriver implements Driver {
  constructor(private token: string) {}
  private async call<T = any>(method: string, path: string, body?: object | FormData | Buffer, headers: Record<string, string> = {}, base = `${config.META_GRAPH_URL}/${config.META_GRAPH_VERSION}/`): Promise<T> {
    const raw = body instanceof FormData || Buffer.isBuffer(body);
    let r: Response;
    try {
      r = await fetch(path.startsWith('http') ? path : base + path, {
        method, signal: AbortSignal.timeout(30_000),
        headers: { authorization: `Bearer ${this.token}`, ...(body && !raw ? { 'content-type': 'application/json' } : {}), ...headers },
        body: body ? (raw ? (body as any) : JSON.stringify(body)) : undefined,
      });
    } catch (e: any) {
      const notSent = NOT_SENT.has(e?.cause?.code);
      throw new GraphError(notSent ? 'WhatsApp could not be reached' : 'No confirmation from WhatsApp', 0, 0, notSent, !notSent);
    }
    const json: any = await r.json().catch(() => null);
    if (!r.ok || json?.error) {
      const e = json?.error;
      if (!e) throw new GraphError(`WhatsApp returned HTTP ${r.status}`, r.status, r.status, r.status === 429, r.status >= 500);
      throw new GraphError(e.error_user_msg ?? e.message ?? 'WhatsApp rejected the request', Number(e.code), r.status, RETRY.has(Number(e.code)), false, e.error_data?.details);
    }
    return json;
  }
  async send(id: string, payload: object) {
    const r = await this.call('POST', `${id}/messages`, { messaging_product: 'whatsapp', recipient_type: 'individual', ...payload });
    return { wamid: r.messages[0].id as string };
  }
  async markRead(id: string, wamid: string, typing = false) {
    await this.call('POST', `${id}/messages`, { messaging_product: 'whatsapp', status: 'read', message_id: wamid, ...(typing ? { typing_indicator: { type: 'text' } } : {}) });
  }
  async uploadMedia(id: string, data: Buffer, mime: string, name: string) {
    const f = new FormData();
    f.set('messaging_product', 'whatsapp'); f.set('type', mime); f.set('file', new Blob([new Uint8Array(data)], { type: mime }), name);
    return (await this.call('POST', `${id}/media`, f)).id as string;
  }
  async downloadMedia(mediaId: string) {
    const meta = await this.call('GET', mediaId);
    const host = new URL(meta.url).hostname; // the token must only ever go to Meta
    if (!/(^|\.)(fbsbx|facebook|fbcdn|whatsapp)\.(com|net)$/.test(host)) throw new Error('Unexpected media host');
    const r = await fetch(meta.url, { headers: { authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new GraphError(`Media download failed (${r.status})`, r.status, r.status, r.status >= 500);
    return { data: Buffer.from(await r.arrayBuffer()), mime: meta.mime_type as string };
  }
  async uploadSample(data: Buffer, mime: string, name: string) {
    const s = await this.call('POST', `${config.META_APP_ID}/uploads?${new URLSearchParams({ file_name: name, file_length: String(data.length), file_type: mime })}`);
    return (await this.call('POST', s.id, data, { authorization: `OAuth ${this.token}`, file_offset: '0', 'content-type': mime })).h as string;
  }
  async listTemplates(waba: string) {
    const out: any[] = [];
    let next: string | undefined = `${waba}/message_templates?limit=200&fields=id,name,language,status,category,components,quality_score,rejected_reason,parameter_format`;
    while (next && out.length < 5000) { const r: any = await this.call('GET', next); out.push(...r.data); next = r.paging?.next; }
    return out;
  }
  createTemplate(waba: string, body: object) { return this.call('POST', `${waba}/message_templates`, body); }
  async editTemplate(id: string, body: object) { await this.call('POST', id, body); }
  async deleteTemplate(waba: string, name: string, id?: string | null) { await this.call('DELETE', `${waba}/message_templates?${new URLSearchParams({ name, ...(id ? { hsm_id: id } : {}) })}`); }
  async account(waba: string) {
    const r = await this.call('GET', `${waba}?fields=id,name,owner_business_info,whatsapp_business_manager_messaging_limit`);
    return { name: r.name, businessId: r.owner_business_info?.id, limit: parseLimit(r.whatsapp_business_manager_messaging_limit) };
  }
  async numbers(waba: string) {
    const r = await this.call('GET', `${waba}/phone_numbers?limit=100&fields=id,display_phone_number,verified_name,quality_rating,throughput,status`);
    return r.data.map((n: any) => ({ id: n.id, display: n.display_phone_number, name: n.verified_name, quality: n.quality_rating, status: n.status, throughput: n.throughput?.level === 'HIGH' ? 1000 : 80 }));
  }
  async register(id: string, pin: string) { await this.call('POST', `${id}/register`, { messaging_product: 'whatsapp', pin }); }
  async subscribe(waba: string) { await this.call('POST', `${waba}/subscribed_apps`); }
  // ── credit line (Solution Partner) ──
  async assignUser(waba: string, user: string) { await this.call('POST', `${waba}/assigned_users?${new URLSearchParams({ user, tasks: "['MANAGE']" })}`); }
  async shareCredit(line: string, waba: string, currency: string) { return String((await this.call('POST', `${line}/whatsapp_credit_sharing_and_attach?${new URLSearchParams({ waba_currency: currency, waba_id: waba })}`)).allocation_config_id); }
  async creditCredential(configId: string): Promise<string | undefined> { return (await this.call('GET', `${configId}?fields=receiving_credential`)).receiving_credential?.id; }
  async primaryFunding(waba: string): Promise<string | undefined> { return (await this.call('GET', `${waba}?fields=primary_funding_id`)).primary_funding_id; }
  async revokeCredit(configId: string) {
    try { await this.call('DELETE', configId); } catch (e) {
      const s = await this.call('GET', `${configId}?fields=request_status`).catch(() => null);
      if (s?.request_status !== 'DELETED') throw e; // already revoked, for example in Meta Business Suite
    }
  }
  async getProfile(id: string) { return (await this.call('GET', `${id}/whatsapp_business_profile?fields=about,address,description,email,profile_picture_url,websites,vertical`)).data?.[0] ?? {}; }
  async setProfile(id: string, p: object) { await this.call('POST', `${id}/whatsapp_business_profile`, { messaging_product: 'whatsapp', ...p }); }
}

/**
 * Development stand-in for Meta. Nothing leaves this machine. Delivery statuses and template
 * reviews are fed back through the real webhook pipeline, so the same code runs as in production.
 * Recipients ending in 0000 fail, so error handling can be seen too.
 */
class SandboxDriver implements Driver {
  constructor(private db: Db, private queues: Queues, private wabaId: string) {}
  private async emit(field: string, value: object, delay: number) {
    const ev = await this.db.webhookEvent.create({ data: { source: 'SANDBOX', payload: { object: 'whatsapp_business_account', entry: [{ id: this.wabaId, changes: [{ field, value }] }] } } });
    await this.queues.add('webhook', { eventId: ev.id }, { delay });
  }
  async send(phoneNumberId: string, p: any) {
    const wamid = `wamid.SANDBOX${randomBytes(12).toString('hex')}`;
    const to = String(p.to ?? p.recipient);
    const base = { id: wamid, recipient_id: p.to, recipient_user_id: p.recipient, biz_opaque_callback_data: p.biz_opaque_callback_data };
    const metadata = { phone_number_id: phoneNumberId };
    const at = () => String(Math.floor(Date.now() / 1000));
    if (to.endsWith('0000')) {
      await this.emit('messages', { metadata, statuses: [{ ...base, status: 'failed', timestamp: at(), errors: [{ code: 131026, title: 'Message undeliverable', error_data: { details: 'Sandbox: numbers ending in 0000 always fail' } }] }] }, 300);
      return { wamid };
    }
    const tpl = p.type === 'template' ? await this.db.template.findFirst({ where: { account: { wabaId: this.wabaId }, name: p.template.name, language: p.template.language.code } }) : null;
    const pricing = tpl ? { billable: true, pricing_model: 'PMP', type: 'regular', category: tpl.category.toLowerCase() } : { billable: false, pricing_model: 'PMP', type: 'free_customer_service', category: 'service', subtype: 'free_tier' };
    const digit = Number(wamid.slice(-2).replace(/[^0-9]/g, '7')) % 10;
    await this.emit('messages', { metadata, statuses: [{ ...base, status: 'sent', timestamp: at(), pricing }] }, 100);
    await this.emit('messages', { metadata, statuses: [{ ...base, status: 'delivered', timestamp: at(), pricing }] }, 600);
    if (digit < 8) await this.emit('messages', { metadata, statuses: [{ ...base, status: 'read', timestamp: at() }] }, 1500);
    return { wamid };
  }
  async markRead() {}
  async uploadMedia() { return `sandbox-${randomBytes(6).toString('hex')}`; }
  async downloadMedia(): Promise<never> { throw new Error('Sandbox has no media'); }
  async uploadSample() { return `4::sandbox${randomBytes(6).toString('hex')}`; }
  async listTemplates() {
    const rows = await this.db.template.findMany({ where: { account: { wabaId: this.wabaId }, metaId: { not: null } } });
    return rows.map((t) => ({ id: t.metaId, name: t.name, language: t.language, status: t.status, category: t.category, components: t.components, parameter_format: t.parameterFormat }));
  }
  async createTemplate(_: string, b: any) {
    const id = String(BigInt(`0x${randomBytes(6).toString('hex')}`));
    await this.review(id, b.name, b.language);
    return { id, status: 'PENDING', category: b.category };
  }
  private review(id: string, name?: string, language?: string) {
    return this.emit('message_template_status_update', { event: 'APPROVED', message_template_id: id, message_template_name: name, message_template_language: language, reason: 'NONE' }, 1000);
  }
  async editTemplate(id: string) { await this.review(id); }
  async deleteTemplate() {}
  async account() { return { name: 'Sandbox account', limit: 2000 }; }
  async numbers() { return []; }
  async register() {}
  async subscribe() {}
  async getProfile() { return {}; }
  async setProfile() {}
}

@Injectable()
export class Graph {
  constructor(private db: Db, private queues: Queues) {}
  live(token: string): LiveDriver { return new LiveDriver(token); }
  for(a: Pick<WaAccount, 'driver' | 'wabaId' | 'tokenEnc'>): Driver {
    if (a.driver === 'sandbox') {
      if (!config.ALLOW_SANDBOX) throw new GraphError('Sandbox numbers are disabled on this server', 0, 0, false);
      return new SandboxDriver(this.db, this.queues, a.wabaId);
    }
    if (!a.tokenEnc) throw new GraphError('This WhatsApp account needs to be reconnected', 190, 401, false);
    return new LiveDriver(decrypt(a.tokenEnc));
  }
  /** Embedded Signup returns a short-lived code; swap it for the customer's business token. */
  async exchangeCode(code: string): Promise<string> {
    const r = await fetch(`${config.META_GRAPH_URL}/${config.META_GRAPH_VERSION}/oauth/access_token?${new URLSearchParams({ client_id: config.META_APP_ID, client_secret: config.META_APP_SECRET, code })}`, { signal: AbortSignal.timeout(20_000) });
    const j: any = await r.json().catch(() => ({}));
    if (!j.access_token) throw new GraphError(j.error?.message ?? 'Meta did not accept the sign-up code', j.error?.code ?? 0, r.status, false);
    return j.access_token;
  }
}
