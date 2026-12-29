import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { Job, JobsOptions, Queue, Worker } from 'bullmq';
import Redis from 'ioredis';
import { config } from './config';

export type QueueName = 'webhook' | 'send' | 'campaign' | 'flow' | 'delivery' | 'cron';

@Injectable()
export class Queues implements OnApplicationShutdown {
  private log = new Logger('Queues');
  readonly redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  private queues = new Map<QueueName, Queue>();
  private workers: Worker[] = [];

  constructor() { this.redis.on('error', (e) => this.log.error(`Redis: ${e.message}`)); }

  queue(name: QueueName) {
    let q = this.queues.get(name);
    if (!q) {
      q = new Queue(name, {
        connection: this.redis, prefix: config.QUEUE_PREFIX,
        defaultJobOptions: { attempts: 5, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: true, removeOnFail: { age: 7 * 86400, count: 5000 } },
      });
      q.on('error', (e) => this.log.error(`${name}: ${e.message}`));
      this.queues.set(name, q);
    }
    return q;
  }
  add(name: QueueName, data: unknown, opts?: JobsOptions) { return this.queue(name).add(name, data, opts); }
  addBulk(name: QueueName, items: { data: unknown; opts?: JobsOptions }[]) { return this.queue(name).addBulk(items.map((i) => ({ name, ...i }))); }

  process<T>(name: QueueName, concurrency: number, handler: (data: T, job: Job<T>, token?: string) => Promise<unknown>) {
    if (!config.runsWorkers) return;
    const w = new Worker<T>(name, (job, token) => handler(job.data, job, token), {
      connection: new Redis(config.REDIS_URL, { maxRetriesPerRequest: null }), prefix: config.QUEUE_PREFIX, concurrency,
    });
    w.on('failed', (job, e) => this.log.warn(`${name} ${job?.id} attempt ${job?.attemptsMade}: ${e.message}`));
    w.on('error', (e) => this.log.error(`${name}: ${e.message}`));
    this.workers.push(w);
  }

  async stats() {
    const out: Record<string, Record<string, number>> = {};
    for (const n of ['webhook', 'send', 'campaign', 'flow', 'delivery', 'cron'] as QueueName[])
      out[n] = await this.queue(n).getJobCounts('waiting', 'active', 'delayed', 'failed');
    return out;
  }

  /** Fixed-window counter. Returns true while under the limit. */
  async allow(key: string, limit: number, windowSec: number) {
    const k = `${config.QUEUE_PREFIX}:rl:${key}:${Math.floor(Date.now() / 1000 / windowSec)}`;
    const [[, n]] = (await this.redis.multi().incr(k).expire(k, windowSec + 1).exec()) as [[null, number]];
    return n <= limit;
  }
  /** Resets a counter, e.g. after a correct password. */
  forget(key: string, windowSec: number) { return this.redis.del(`${config.QUEUE_PREFIX}:rl:${key}:${Math.floor(Date.now() / 1000 / windowSec)}`); }
  async lock(key: string, ttlMs: number) {
    return (await this.redis.set(`${config.QUEUE_PREFIX}:lock:${key}`, '1', 'PX', ttlMs, 'NX')) === 'OK';
  }
  unlock(key: string) { return this.redis.del(`${config.QUEUE_PREFIX}:lock:${key}`); }

  async onApplicationShutdown() {
    await Promise.all(this.workers.map((w) => w.close()));
    await Promise.all([...this.queues.values()].map((q) => q.close()));
    this.redis.disconnect();
  }
}
