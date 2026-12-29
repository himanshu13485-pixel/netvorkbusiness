import { ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { token } from '../core/crypto';
import { SYSTEM_ROLES } from '../core/permissions';
import { Db } from '../core/prisma';
import { Settings } from '../core/services';

export const DAY = 86_400_000;
export const slugify = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'company';

export const defaultTenantSettings = {
  // Applied when a customer writes one of these words on its own.
  optOutKeywords: ['STOP', 'UNSUBSCRIBE'], optInKeywords: ['START', 'SUBSCRIBE'],
  optOutReply: 'You have been unsubscribed and will not receive promotional messages. Reply START to subscribe again.',
  optInReply: 'You are subscribed again. Reply STOP at any time to opt out.',
  requireOptIn: true,
  autoAssign: 'OFF' as 'OFF' | 'ROUND_ROBIN',
  welcome: { enabled: false, text: 'Hi {{name}}, thanks for messaging us. How can we help?' },
  away: { enabled: false, text: 'Thanks for your message. We are away right now and will reply when we open.' },
  hours: { mon: ['09:00', '18:00'], tue: ['09:00', '18:00'], wed: ['09:00', '18:00'], thu: ['09:00', '18:00'], fri: ['09:00', '18:00'], sat: null, sun: null } as Record<string, [string, string] | null>,
  ai: { enabled: false, name: 'Assistant', instructions: '', handoffMessage: 'I will connect you with a teammate.' },
};
export type TenantSettings = typeof defaultTenantSettings;
export const tenantSettings = (raw: unknown): TenantSettings => ({ ...defaultTenantSettings, ...((raw as object) ?? {}) });

@Injectable()
export class Tenants {
  constructor(private db: Db, private settings: Settings) {}

  async provision(input: { name: string; ownerId: string; planKey?: string; country?: string; currency?: string; timezone?: string }, tx: Prisma.TransactionClient) {
    const s = await this.settings.get();
    const plan = (await tx.plan.findFirst({ where: { key: input.planKey ?? s.defaultPlanKey, isActive: true } }))
      ?? (await tx.plan.findFirst({ where: { isActive: true }, orderBy: { sortOrder: 'asc' } }));
    if (!plan) throw new ConflictException('No active plan exists. Create one in the admin panel first.');
    const tenant = await tx.tenant.create({
      data: {
        name: input.name, slug: `${slugify(input.name)}-${token(4).toLowerCase().replace(/[^a-z0-9]/g, 'x')}`,
        country: input.country, currency: input.currency, timezone: input.timezone,
        messageBilling: s.defaultMessageBilling, settings: defaultTenantSettings,
      },
    });
    await tx.role.createMany({ data: SYSTEM_ROLES.map((r) => ({ ...r, tenantId: tenant.id, isSystem: true })) });
    const owner = await tx.role.findFirstOrThrow({ where: { tenantId: tenant.id, key: 'OWNER' } });
    await tx.membership.create({ data: { tenantId: tenant.id, userId: input.ownerId, roleId: owner.id } });
    const now = new Date();
    const trial = plan.trialDays > 0;
    await tx.subscription.create({
      data: { tenantId: tenant.id, planId: plan.id, status: trial ? 'TRIALING' : 'EXPIRED', currentPeriodStart: now, currentPeriodEnd: new Date(+now + plan.trialDays * DAY) },
    });
    await tx.wallet.create({ data: { tenantId: tenant.id, currency: tenant.currency } });
    return tenant;
  }
}
