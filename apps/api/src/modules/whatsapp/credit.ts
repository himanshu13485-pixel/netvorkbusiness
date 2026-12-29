import { Injectable, Logger } from '@nestjs/common';
import { Tenant, WaAccount } from '@prisma/client';
import { config } from '../../core/config';
import { decrypt } from '../../core/crypto';
import { Db } from '../../core/prisma';
import { Queues } from '../../core/queue';
import { Realtime } from '../../core/realtime';
import { Graph } from './graph';

export const creditReady = () => !!(config.META_SYSTEM_TOKEN && config.META_SYSTEM_USER_ID && config.META_CREDIT_LINE_ID);

/** Why this account must not send right now, or null. Prevents both double charging and free sending. */
export function creditProblem(tenant: Pick<Tenant, 'messageBilling'>, a: Pick<WaAccount, 'driver' | 'creditStatus'>): string | null {
  if (a.driver !== 'live') return null;
  if (tenant.messageBilling === 'WALLET' && a.creditStatus !== 'SHARED') return 'Message billing is not active for this WhatsApp account. Open WhatsApp numbers and choose Activate billing.';
  if (tenant.messageBilling === 'DIRECT' && ['SHARED', 'REVOKE_PENDING'].includes(a.creditStatus)) return 'Message billing for this WhatsApp account is being changed. Try again in a few minutes.';
  return null;
}

/**
 * The platform's Meta credit line. In WALLET mode Meta bills us for everything a customer sends,
 * so the line is attached when they connect and revoked when they leave.
 */
@Injectable()
export class CreditLine {
  private log = new Logger('CreditLine');
  constructor(private db: Db, private graph: Graph, private queues: Queues, private rt: Realtime) {}
  private get system() { return this.graph.live(config.META_SYSTEM_TOKEN); }
  private set(id: string, creditStatus: string, creditDetail: string | null = null, creditConfigId?: string | null) {
    return this.db.waAccount.update({ where: { id }, data: { creditStatus, creditDetail, creditConfigId } });
  }

  /** Attaches our credit line and confirms it is really what pays. Returns the problem, or null when active. */
  async share(accountId: string): Promise<string | null> {
    const a = await this.db.waAccount.findUniqueOrThrow({ where: { id: accountId } });
    if (a.driver !== 'live' || a.creditStatus === 'SHARED') return null;
    if (!creditReady()) return 'The platform credit line is not set up yet. Contact support.';
    if (!a.tokenEnc) return 'Reconnect this WhatsApp account first';
    if (!(await this.queues.lock(`credit:${accountId}`, 60_000))) return 'Billing is already being activated';
    try {
      const tenant = await this.db.tenant.findUniqueOrThrow({ where: { id: a.tenantId } });
      const own = this.graph.live(decrypt(a.tokenEnc)), confirmed = async (cfg: string) => { const [x, y] = await Promise.all([this.system.creditCredential(cfg), own.primaryFunding(a.wabaId)]); return !!x && x === y; };
      if (a.creditConfigId && a.creditStatus === 'FAILED' && (await confirmed(a.creditConfigId).catch(() => false))) { await this.set(a.id, 'SHARED'); return null; }
      await this.system.assignUser(a.wabaId, config.META_SYSTEM_USER_ID);
      const cfg = await this.system.shareCredit(config.META_CREDIT_LINE_ID, a.wabaId, tenant.currency);
      await this.set(a.id, 'FAILED', 'Waiting for Meta to confirm', cfg); // remember it at once, so it can always be revoked
      if (!(await confirmed(cfg))) {
        const why = 'Meta has not confirmed our credit line on this account. It may already have another payment method.';
        await this.set(a.id, 'FAILED', why); return why;
      }
      await this.set(a.id, 'SHARED'); return null;
    } catch (e: any) {
      const why = String(e.details ?? e.message).slice(0, 300);
      this.log.error(`Sharing with ${a.wabaId} failed: ${why}`);
      await this.set(a.id, 'FAILED', why); return why;
    } finally { await this.queues.unlock(`credit:${accountId}`); }
  }

  /** Marks accounts for revocation; `sweep` keeps trying until Meta confirms. */
  async release(where: { id?: string; tenantId?: string }) {
    await this.db.waAccount.updateMany({ where: { ...where, driver: 'live', creditConfigId: { not: null }, creditStatus: { in: ['SHARED', 'FAILED'] } }, data: { creditStatus: 'REVOKE_PENDING' } });
    await this.sweep();
  }
  async sweep() {
    if (!creditReady()) return;
    for (const a of await this.db.waAccount.findMany({ where: { creditStatus: 'REVOKE_PENDING', creditConfigId: { not: null } }, take: 100 })) {
      if (!(await this.queues.lock(`credit:${a.id}`, 60_000))) continue;
      try {
        // An earlier pass of this loop may have covered it through the same business.
        if ((await this.db.waAccount.findUnique({ where: { id: a.id } }))?.creditStatus !== 'REVOKE_PENDING') continue;
        await this.system.revokeCredit(a.creditConfigId!);
        // Meta revokes for the customer's whole business, not only for this account.
        const same = a.businessId ? { businessId: a.businessId } : { id: a.id };
        const others = await this.db.waAccount.findMany({ where: { ...same, id: { not: a.id }, creditStatus: 'SHARED' } });
        await this.db.waAccount.updateMany({ where: { ...same, creditConfigId: { not: null } }, data: { creditStatus: 'REVOKED', creditConfigId: null, creditDetail: null } });
        for (const o of others) {
          const why = await this.share(o.id);
          if (why) await this.rt.notify(o.tenantId, { type: 'WHATSAPP', title: 'Message billing stopped', body: `${o.name}: ${why}`, link: '/app/channels' });
        }
      } catch (e: any) {
        this.log.error(`Revoking from ${a.wabaId} failed, will retry: ${e.message}`);
        await this.db.waAccount.update({ where: { id: a.id }, data: { creditDetail: `Could not be revoked yet: ${String(e.message).slice(0, 200)}` } });
      } finally { await this.queues.unlock(`credit:${a.id}`); }
    }
  }
}
