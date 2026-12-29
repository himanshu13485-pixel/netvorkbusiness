import { ForbiddenException, HttpException, Injectable } from '@nestjs/common';
import { Feature, FEATURES, Limit, LIMITS } from './permissions';
import { Db } from './prisma';

export const period = (d = new Date()) => d.toISOString().slice(0, 7);

@Injectable()
export class Entitlements {
  constructor(private db: Db) {}

  async get(tenantId: string) {
    const s = await this.db.subscription.findUnique({ where: { tenantId }, include: { plan: true } });
    const active = !!s && ['TRIALING', 'ACTIVE', 'PAST_DUE'].includes(s.status);
    const limits = { ...((s?.plan.limits as object) ?? {}), ...((s?.limitOverrides as object) ?? {}) } as Record<Limit, number>;
    return { subscription: s, active, limits, features: new Set<string>([...(s?.plan.features ?? []), ...(s?.extraFeatures ?? [])]) };
  }
  async assertActive(tenantId: string) {
    const e = await this.get(tenantId);
    if (!e.active) throw new HttpException({ message: 'Your subscription has ended. Renew it to continue.', code: 'SUBSCRIPTION_REQUIRED' }, 402);
    return e;
  }
  async assertFeature(tenantId: string, f: Feature) {
    const e = await this.assertActive(tenantId);
    if (!e.features.has(f)) throw new ForbiddenException({ message: `${FEATURES[f]} is not included in your plan`, code: 'UPGRADE_REQUIRED' });
  }
  async usage(tenantId: string): Promise<Record<Limit, number>> {
    const [members, invites, numbers, contacts, flows, apiKeys, msgs] = await Promise.all([
      this.db.membership.count({ where: { tenantId, isActive: true } }),
      this.db.invitation.count({ where: { tenantId, acceptedAt: null, expiresAt: { gt: new Date() } } }),
      this.db.waNumber.count({ where: { tenantId } }),
      this.db.contact.count({ where: { tenantId } }),
      this.db.flow.count({ where: { tenantId, isActive: true } }),
      this.db.apiKey.count({ where: { tenantId, revokedAt: null } }),
      this.db.usageCounter.findUnique({ where: { tenantId_period_metric: { tenantId, period: period(), metric: 'messages' } } }),
    ]);
    return { users: members + invites, numbers, contacts, flows, apiKeys, messagesPerMonth: msgs?.value ?? 0 };
  }
  async monthly(tenantId: string) {
    return (await this.db.usageCounter.findUnique({ where: { tenantId_period_metric: { tenantId, period: period(), metric: "messages" } } }))?.value ?? 0;
  }
  async remaining(tenantId: string, l: Limit): Promise<number> {
    const { limits } = await this.get(tenantId);
    const max = limits[l] ?? 0;
    return max < 0 ? Infinity : max - (await this.usage(tenantId))[l];
  }
  async assertRoom(tenantId: string, l: Limit, adding = 1) {
    if ((await this.remaining(tenantId, l)) < adding)
      throw new ForbiddenException({ message: `Your plan's limit for "${LIMITS[l]}" is reached. Upgrade to add more.`, code: 'UPGRADE_REQUIRED' });
  }
  count(tenantId: string, metric: string, by = 1) {
    const p = period();
    return this.db.usageCounter.upsert({
      where: { tenantId_period_metric: { tenantId, period: p, metric } },
      create: { tenantId, period: p, metric, value: by }, update: { value: { increment: by } },
    });
  }
}
