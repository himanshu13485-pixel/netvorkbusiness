import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { config } from '../core/config';
import { Db } from '../core/prisma';
import { Queues } from '../core/queue';
import { Billing } from './billing';
import { Campaigns } from './campaigns';
import { Flows } from './flows';
import { DAY } from './tenants';
import { CreditLine } from './whatsapp/credit';
import { Messaging } from './whatsapp/messaging';

@Injectable()
export class Cron implements OnModuleInit {
  private log = new Logger('Cron');
  constructor(private queues: Queues, private db: Db, private campaigns: Campaigns, private messaging: Messaging, private flows: Flows, private billing: Billing, private credit: CreditLine) {}
  async onModuleInit() {
    if (!config.runsWorkers) return;
    const jobs: Record<string, [number, () => Promise<unknown>]> = {
      campaigns: [60_000, () => this.campaigns.schedule()], flows: [60_000, () => this.flows.sweep()], messages: [5 * 60_000, () => this.messaging.sweep()],
      webhooks: [2 * 60_000, () => this.webhooks()], credit: [10 * 60_000, () => this.credit.sweep()], billing: [3_600_000, () => this.billing.lifecycle()], cleanup: [6 * 3_600_000, () => this.cleanup()],
    };
    // Schedulers live in Redis, so several workers still run each job once.
    for (const [name, [every]] of Object.entries(jobs)) await this.queues.queue('cron').upsertJobScheduler(name, { every }, { name, opts: { attempts: 1 } });
    this.queues.process('cron', 2, async (_d, job) => { await jobs[job.name]?.[1](); });
  }
  private async webhooks() {
    const rows = await this.db.webhookEvent.findMany({ where: { status: { in: ['PENDING', 'FAILED'] }, attempts: { lt: 12 }, createdAt: { lt: new Date(Date.now() - 120_000), gt: new Date(Date.now() - 7 * DAY) } }, select: { id: true }, take: 500 });
    if (rows.length) await this.queues.addBulk('webhook', rows.map((r) => ({ data: { eventId: r.id }, opts: { attempts: 1 } })));
  }
  private async cleanup() {
    const before = (d: number) => new Date(Date.now() - d * DAY);
    await this.db.webhookEvent.deleteMany({ where: { status: 'DONE', createdAt: { lt: before(14) } } });
    await this.db.webhookDelivery.deleteMany({ where: { createdAt: { lt: before(30) } } });
    await this.db.notification.deleteMany({ where: { createdAt: { lt: before(90) } } });
    await this.db.session.deleteMany({ where: { OR: [{ expiresAt: { lt: before(1) } }, { revokedAt: { lt: before(30) } }] } });
    await this.db.authToken.deleteMany({ where: { expiresAt: { lt: before(7) } } });
  }
}
