import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import * as nodemailer from 'nodemailer';
import { config } from './config';
import { hmac, safeEqual } from './crypto';
import type { Ctx } from './http';
import { Db } from './prisma';

/** Local disk storage. Object keys are `<tenantId>/<uuid>`; swap this class to move to S3. */
@Injectable()
export class Storage {
  constructor(private db: Db) {}
  async save(tenantId: string, data: Buffer, mime: string, name?: string | null, uploadedBy?: string) {
    const path = `${tenantId}/${randomUUID()}`;
    const full = join(config.storageDir, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, data);
    return this.db.mediaFile.create({ data: { tenantId, path, mime, size: data.length, name: name ?? null, uploadedBy } });
  }
  read(path: string) { return readFile(join(config.storageDir, path)); }
  stream(path: string) { return createReadStream(join(config.storageDir, path)); }
  remove(path: string) { return rm(join(config.storageDir, path), { force: true }); }
  /** Browser tags cannot send auth headers, so media uses short-lived signed links. */
  url(id: string, ttlSec = 6 * 3600) {
    const exp = Math.ceil(Date.now() / 1000 / 3600) * 3600 + ttlSec; // stable within the hour, so browsers can cache
    return `${config.API_URL}/api/media/${id}?exp=${exp}&sig=${hmac(config.JWT_SECRET, `media:${id}:${exp}`, 'base64url')}`;
  }
  verify(id: string, exp: string, sig: string) {
    return Number(exp) > Date.now() / 1000 && safeEqual(sig, hmac(config.JWT_SECRET, `media:${id}:${exp}`, 'base64url'));
  }
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

@Injectable()
export class Mailer {
  private log = new Logger('Mail');
  private smtp = config.SMTP_HOST
    ? nodemailer.createTransport({ host: config.SMTP_HOST, port: config.SMTP_PORT, secure: config.SMTP_PORT === 465, auth: config.SMTP_USER ? { user: config.SMTP_USER, pass: config.SMTP_PASS } : undefined })
    : null;
  /** Never throws: a mail outage must not fail the request that triggered it. */
  async send(to: string, subject: string, lines: string[], button?: { text: string; url: string }) {
    if (!this.smtp) {
      if (!config.isProd) this.log.log(`[not sent, SMTP is not configured] to=${to} "${subject}" ${button?.url ?? ''}`);
      return false;
    }
    const html = `<div style="font-family:Segoe UI,Arial,sans-serif;max-width:520px;margin:auto;padding:24px;color:#14231f">
      <h2 style="margin:0 0 16px">${esc(subject)}</h2>${lines.map((l) => `<p style="line-height:1.55">${esc(l)}</p>`).join('')}
      ${button ? `<p><a href="${esc(button.url)}" style="background:#0b6e5f;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;display:inline-block">${esc(button.text)}</a></p><p style="font-size:12px;color:#5b6b66">${esc(button.url)}</p>` : ''}
      <p style="font-size:12px;color:#5b6b66">Netvork Business</p></div>`;
    try {
      await this.smtp.sendMail({ from: config.MAIL_FROM, to, subject, html, text: [...lines, button?.url ?? ''].join('\n\n') });
      return true;
    } catch (e: any) { this.log.error(`Could not send "${subject}": ${e.message}`); return false; }
  }
}

@Injectable()
export class Audit {
  constructor(private db: Db) {}
  log(ctx: Partial<Ctx> | null, action: string, entity?: string, entityId?: string, meta?: object, tenantId?: string) {
    return this.db.auditLog.create({
      data: { tenantId: tenantId ?? ctx?.tenantId, actorId: ctx?.userId, impersonatorId: ctx?.impersonatorId, action, entity, entityId, meta: meta as Prisma.InputJsonValue, ip: ctx?.ip },
    });
  }
}

export interface PlatformSettings {
  companyName: string; supportEmail: string; sellerAddress: string; sellerState: string; sellerGstin: string; invoicePrefix: string;
  gstPercent: number; signupsEnabled: boolean; requireEmailVerification: boolean; defaultPlanKey: string;
  defaultMessageBilling: 'DIRECT' | 'WALLET'; defaultMarkupPercent: number; graceDays: number; minTopup: number;
}
const defaults: PlatformSettings = {
  companyName: 'Netvork Business', supportEmail: '', sellerAddress: '', sellerState: '', sellerGstin: '', invoicePrefix: 'NVB',
  gstPercent: 18, signupsEnabled: true, requireEmailVerification: false, defaultPlanKey: 'growth',
  defaultMessageBilling: 'WALLET', defaultMarkupPercent: 0, graceDays: 3, minTopup: 500,
};
@Injectable()
export class Settings {
  constructor(private db: Db) {}
  async get(): Promise<PlatformSettings> {
    const row = await this.db.platformSetting.findUnique({ where: { key: 'platform' } });
    return { ...defaults, ...((row?.value as object) ?? {}) };
  }
  async set(patch: Partial<PlatformSettings>) {
    const value = { ...(await this.get()), ...patch } as unknown as Prisma.InputJsonValue;
    await this.db.platformSetting.upsert({ where: { key: 'platform' }, create: { key: 'platform', value }, update: { value } });
    return this.get();
  }
}
