import { Injectable, Logger } from '@nestjs/common';
import { Contact, Message, Prisma, Tenant } from '@prisma/client';
import { getCountryCallingCode, isSupportedCountry } from 'libphonenumber-js';
import { Db } from '../core/prisma';
import { Realtime } from '../core/realtime';
import { Settings } from '../core/services';

const D = Prisma.Decimal;
export type Category = 'MARKETING' | 'UTILITY' | 'AUTHENTICATION' | 'SERVICE';

/** Number or calling code used for pricing. Customers with a hidden number still show their country in the BSUID ("IN.123"). */
export function destination(c: Pick<Contact, 'phone' | 'bsuid'>): string | null {
  if (c.phone) return c.phone;
  const iso = c.bsuid?.split('.')[0] ?? '';
  return isSupportedCountry(iso) ? getCountryCallingCode(iso) : null;
}

/**
 * Prepaid message wallet. `balance` is money owned, `held` is reserved for messages in flight.
 * Meta only charges delivered messages, so we hold on send, then charge or release when
 * the delivery status arrives.
 */
@Injectable()
export class Wallets {
  private log = new Logger('Wallet');
  private cache = new Map<string, { at: number; rows: { market: string; category: string; rate: Prisma.Decimal; effectiveFrom: Date }[] }>();
  constructor(private db: Db, private settings: Settings, private rt: Realtime) {}

  clearRates() { this.cache.clear(); }
  /** Price for the company including markup, or null when no rate is configured. */
  async rate(tenant: Pick<Tenant, 'currency' | 'markupPercent'>, phone: string | null, category: Category): Promise<Prisma.Decimal | null> {
    if (!phone) return null;
    let c = this.cache.get(tenant.currency);
    if (!c || Date.now() - c.at > 60_000) {
      c = { at: Date.now(), rows: await this.db.rateCard.findMany({ where: { currency: tenant.currency, effectiveFrom: { lte: new Date() } } }) };
      this.cache.set(tenant.currency, c);
    }
    const best = c.rows.filter((r) => r.category === category && phone.startsWith(r.market))
      .sort((a, b) => b.market.length - a.market.length || +b.effectiveFrom - +a.effectiveFrom)[0];
    if (!best) return null;
    const markup = tenant.markupPercent ?? new D((await this.settings.get()).defaultMarkupPercent);
    return best.rate.mul(new D(100).add(markup)).div(100).toDecimalPlaces(6);
  }

  async hold(tenantId: string, amount: Prisma.Decimal, tx: Prisma.TransactionClient = this.db) {
    // One conditional UPDATE, so parallel sends can never spend the same money twice.
    return (await tx.$executeRaw`UPDATE "Wallet" SET "held" = "held" + ${amount}, "updatedAt" = now() WHERE "tenantId" = ${tenantId} AND "balance" - "held" >= ${amount}`) === 1;
  }

  /** Called with the final pricing Meta reported. Safe to call repeatedly. */
  async settle(m: Pick<Message, 'id' | 'tenantId' | 'holdAmount' | 'chargeStatus'>, charge: Prisma.Decimal, description: string) {
    // RELEASED can still become a charge: a message we gave up on may be delivered, and billed to us, later.
    if (m.chargeStatus === 'CHARGED' || m.chargeStatus === 'NONE' || (m.chargeStatus === 'RELEASED' && !charge.gt(0))) return;
    const held = m.chargeStatus === 'HELD' ? m.holdAmount : new D(0);
    const done = await this.db.$transaction(async (tx) => {
      const won = await tx.message.updateMany({ where: { id: m.id, chargeStatus: m.chargeStatus }, data: { chargeStatus: charge.gt(0) ? 'CHARGED' : 'RELEASED', cost: charge } });
      if (!won.count) return null;
      const w = await tx.wallet.update({ where: { tenantId: m.tenantId }, data: { held: { decrement: held }, balance: { decrement: charge } } });
      if (charge.gt(0)) await tx.walletTransaction.create({ data: { tenantId: m.tenantId, type: 'CHARGE', amount: charge.neg(), balanceAfter: w.balance, description, idemKey: `msg:${m.id}` } });
      return w;
    });
    if (done && done.balance.lt(done.lowThreshold) && !done.lowAlertedAt) {
      const won = await this.db.wallet.updateMany({ where: { tenantId: m.tenantId, lowAlertedAt: null }, data: { lowAlertedAt: new Date() } });
      if (won.count) await this.rt.notify(m.tenantId, { type: 'WALLET_LOW', title: 'Wallet balance is low', body: `${done.currency} ${done.balance.toFixed(2)} left. Top up to keep messages going out.`, link: '/app/billing' });
    }
  }
  release(m: Pick<Message, 'id' | 'tenantId' | 'holdAmount' | 'chargeStatus'>) {
    return m.chargeStatus === 'HELD' ? this.settle(m, new D(0), '') : Promise.resolve();
  }

  /** Adds (or with a negative amount, removes) money. `idemKey` makes retries harmless. */
  async credit(tx: Prisma.TransactionClient, tenantId: string, amount: Prisma.Decimal, type: 'TOPUP' | 'ADJUSTMENT' | 'REFUND', description: string, idemKey: string, actorId?: string) {
    const w = await tx.wallet.update({ where: { tenantId }, data: { balance: { increment: amount }, ...(amount.gt(0) ? { lowAlertedAt: null } : {}) } });
    await tx.walletTransaction.create({ data: { tenantId, type, amount, balanceAfter: w.balance, description, idemKey, actorId } });
    return w;
  }
}
