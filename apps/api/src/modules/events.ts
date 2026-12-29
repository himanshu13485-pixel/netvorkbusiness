import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { decrypt, hmac } from '../core/crypto';
import { safeRequest } from '../core/net';
import { Db } from '../core/prisma';
import { Queues } from '../core/queue';
import { Realtime } from '../core/realtime';

export const EVENT_TYPES = ['message.received', 'message.status', 'contact.created', 'contact.opted_out', 'contact.opted_in', 'conversation.assigned', 'conversation.resolved', 'campaign.completed', 'template.status'] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** Outgoing webhooks to the company's own systems, signed and retried. */
@Injectable()
export class Events implements OnModuleInit {
  private log = new Logger('Events');
  constructor(private db: Db, private queues: Queues, private rt: Realtime) {}
  onModuleInit() { this.queues.process<{ id: string }>('delivery', 10, (d, job) => this.deliver(d.id, job.attemptsMade + 1 >= (job.opts.attempts ?? 1))); }

  async emit(tenantId: string, event: EventType, data: object) {
    try {
      const eps = await this.db.webhookEndpoint.findMany({ where: { tenantId, isActive: true, events: { has: event } } });
      for (const e of eps) {
        const d = await this.db.webhookDelivery.create({ data: { tenantId, endpointId: e.id, event, payload: { event, createdAt: new Date().toISOString(), data } as unknown as Prisma.InputJsonValue } });
        await this.queues.add('delivery', { id: d.id }, { jobId: d.id, attempts: 8, backoff: { type: 'exponential', delay: 10_000 } });
      }
    } catch (e: any) { this.log.error(`Could not queue ${event}: ${e.message}`); }
  }
  async deliver(id: string, last: boolean) {
    const d = await this.db.webhookDelivery.findUnique({ where: { id }, include: { endpoint: true } });
    if (!d || !d.endpoint.isActive || d.status === 'DELIVERED') return;
    const body = JSON.stringify({ id: d.id, ...(d.payload as object) });
    const t = Math.floor(Date.now() / 1000);
    let status = 0, error: string | null = null;
    try {
      const r = await safeRequest(d.endpoint.url, { body, headers: { 'content-type': 'application/json', 'x-netvork-event': d.event, 'x-netvork-delivery': d.id, 'x-netvork-signature': `t=${t},v1=${hmac(decrypt(d.endpoint.secretEnc), `${t}.${body}`)}` } });
      status = r.status;
      if (status < 200 || status >= 300) error = `HTTP ${status}`;
    } catch (e: any) { error = e.message; }
    await this.db.webhookDelivery.update({ where: { id }, data: { attempts: { increment: 1 }, httpStatus: status || null, error, status: error ? (last ? 'FAILED' : 'RETRYING') : 'DELIVERED' } });
    if (!error) { if (d.endpoint.failures) await this.db.webhookEndpoint.update({ where: { id: d.endpointId }, data: { failures: 0 } }); return; }
    if (last) {
      const ep = await this.db.webhookEndpoint.update({ where: { id: d.endpointId }, data: { failures: { increment: 1 } } });
      if (ep.failures >= 20 && ep.isActive) {
        await this.db.webhookEndpoint.update({ where: { id: ep.id }, data: { isActive: false } });
        await this.rt.notify(d.tenantId, { type: 'WEBHOOK', title: 'Webhook turned off', body: `${ep.url} failed 20 times in a row`, link: '/app/developers' });
      }
    }
    throw new Error(error);
  }
}
