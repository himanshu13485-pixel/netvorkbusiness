import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Injectable, NotFoundException, Param, Patch, Post, Query, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Prisma } from '@prisma/client';
import { parse } from 'csv-parse/sync';
import type { Response } from 'express';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { z } from 'zod';
import { Entitlements } from '../core/entitlements';
import { Can, Ctx, GetCtx, pageQuery, skipTake, zod } from '../core/http';
import { Db } from '../core/prisma';
import { Audit } from '../core/services';
import { Events } from './events';
import { Wallets } from './wallet';

/** Digits with country code, as WhatsApp uses them. Null when invalid. */
export function normalizePhone(raw: string, country = 'IN'): string | null {
  const s = String(raw ?? '').trim();
  const digits = s.replace(/\D/g, '');
  const p = parsePhoneNumberFromString(s, country as any);
  if (p?.isValid()) return p.number.slice(1);
  const q = digits.length > 10 ? parsePhoneNumberFromString(`+${digits}`) : undefined;
  return q?.isValid() ? q.number.slice(1) : null;
}

const key = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, 'Use lowercase letters, numbers and underscores');
export const filterDto = z.object({
  match: z.enum(['ALL', 'ANY']).default('ALL'),
  rules: z.array(z.object({
    field: z.string().max(60), // name, phone, email, source, optIn, tag, lastInboundAt, createdAt, attr.<key>
    op: z.enum(['is', 'isNot', 'contains', 'empty', 'notEmpty', 'withinDays', 'olderThanDays', 'gt', 'lt']),
    value: z.string().max(200).default(''),
  })).max(20),
});
export type Filters = z.infer<typeof filterDto>;

export function toWhere(f: Filters): Prisma.ContactWhereInput {
  const rules = f.rules.map((r): Prisma.ContactWhereInput => {
    const ci = 'insensitive' as const;
    if (r.field === 'tag') { const has = { tags: { some: { tagId: r.value } } }; return r.op === 'isNot' ? { NOT: has } : has; }
    if (r.field.startsWith('attr.')) {
      const path = [key.parse(r.field.slice(5))];
      if (r.op === 'is') return { attributes: { path, equals: r.value } };
      if (r.op === 'isNot') return { NOT: { attributes: { path, equals: r.value } } };
      if (r.op === 'contains') return { attributes: { path, string_contains: r.value } };
      if (r.op === 'empty') return { OR: [{ attributes: { path, equals: Prisma.AnyNull } }, { attributes: { path, equals: '' } }] };
      if (r.op === 'notEmpty') return { NOT: { OR: [{ attributes: { path, equals: Prisma.AnyNull } }, { attributes: { path, equals: '' } }] } };
      throw new BadRequestException('That comparison is not available for custom fields');
    }
    if (r.field === 'optIn') { const v = z.enum(['UNKNOWN', 'OPTED_IN', 'OPTED_OUT']).parse(r.value); return r.op === 'isNot' ? { NOT: { optIn: v } } : { optIn: v }; }
    if (['lastInboundAt', 'createdAt', 'lastMessageAt'].includes(r.field)) {
      if (r.op === 'empty') return { [r.field]: null };
      if (r.op === 'notEmpty') return { [r.field]: { not: null } };
      const d = new Date(Date.now() - Number(r.value) * 86_400_000);
      if (isNaN(+d)) throw new BadRequestException('Enter a number of days');
      return { [r.field]: r.op === 'olderThanDays' ? { lt: d } : { gte: d } };
    }
    if (['name', 'phone', 'email', 'source'].includes(r.field)) {
      if (r.op === 'contains') return { [r.field]: { contains: r.value, mode: ci } };
      if (r.op === 'is') return { [r.field]: { equals: r.value, mode: ci } };
      if (r.op === 'isNot') return { NOT: { [r.field]: { equals: r.value, mode: ci } } };
      if (r.op === 'empty') return { OR: [{ [r.field]: null }, { [r.field]: '' }] };
      if (r.op === 'notEmpty') return { AND: [{ [r.field]: { not: null } }, { [r.field]: { not: '' } }] };
    }
    throw new BadRequestException(`Unknown filter "${r.field}"`);
  });
  if (!rules.length) return {};
  return f.match === 'ANY' ? { OR: rules } : { AND: rules };
}

export const contactDto = z.object({
  name: z.string().trim().max(120).nullish(), phone: z.string().trim().max(30).optional(), email: z.union([z.email(), z.literal('')]).nullish(),
  attributes: z.record(key, z.string().max(500)).optional(), tags: z.array(z.string().trim().min(1).max(40)).max(50).optional(),
  optIn: z.enum(['UNKNOWN', 'OPTED_IN', 'OPTED_OUT']).optional(), isBlocked: z.boolean().optional(),
});
export type ContactInput = z.infer<typeof contactDto>;
const optData = (v: ContactInput['optIn'], source: string) => (v === 'OPTED_IN' ? { optIn: v, optInAt: new Date(), optInSource: source, optOutAt: null } : v === 'OPTED_OUT' ? { optIn: v, optOutAt: new Date() } : v ? { optIn: v } : {});

@Injectable()
export class Contacts {
  constructor(private db: Db, private ent: Entitlements, private events: Events, private wallets: Wallets) {}
  /** Deleting a contact deletes its messages, so money reserved for them must be returned first. */
  async remove(tenantId: string, ids: string[]) {
    for (const m of await this.db.message.findMany({ where: { tenantId, contactId: { in: ids }, chargeStatus: "HELD" } })) await this.wallets.release(m);
    return this.db.contact.deleteMany({ where: { tenantId, id: { in: ids } } });
  }
  /** Tag names to ids, creating missing ones. */
  async tagIds(tenantId: string, names: string[]) {
    const uniq = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
    if (!uniq.length) return [];
    await this.db.tag.createMany({ data: uniq.map((name) => ({ tenantId, name })), skipDuplicates: true });
    return (await this.db.tag.findMany({ where: { tenantId, name: { in: uniq } } })).map((t) => t.id);
  }
  /** Create or update by phone. An existing opt-out is only reversed on explicit request. */
  async upsert(tenantId: string, country: string, b: ContactInput, source: string) {
    const phone = normalizePhone(b.phone ?? '', country);
    if (!phone) throw new BadRequestException('Enter a valid phone number with country code');
    const old = await this.db.contact.findUnique({ where: { tenantId_phone: { tenantId, phone } } });
    if (!old) await this.ent.assertRoom(tenantId, 'contacts');
    const opt = old?.optIn === 'OPTED_OUT' && source !== 'MANUAL' ? {} : optData(b.optIn, source);
    const c = await this.db.contact.upsert({
      where: { tenantId_phone: { tenantId, phone } },
      create: { tenantId, phone, name: b.name, email: b.email || null, attributes: b.attributes ?? {}, source, ...opt },
      update: { name: b.name ?? undefined, email: b.email || undefined, attributes: b.attributes ? { ...((old?.attributes as object) ?? {}), ...b.attributes } : undefined, isBlocked: b.isBlocked, ...opt },
    });
    if (b.tags?.length) await this.db.contactTag.createMany({ data: (await this.tagIds(tenantId, b.tags)).map((tagId) => ({ contactId: c.id, tagId })), skipDuplicates: true });
    if (!old) await this.events.emit(tenantId, 'contact.created', { id: c.id, phone, name: c.name });
    return c;
  }
}

const listQuery = pageQuery.extend({ tagId: z.string().optional(), segmentId: z.string().optional(), optIn: z.enum(['UNKNOWN', 'OPTED_IN', 'OPTED_OUT']).optional() });
const csvCell = (v: unknown) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s) && !/^\+?\d+$/.test(s)) s = `'${s}`; return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

@Controller('contacts')
export class ContactsController {
  constructor(private db: Db, private contacts: Contacts, private ent: Entitlements, private audit: Audit) {}

  private async where(c: Ctx, q: z.infer<typeof listQuery>): Promise<Prisma.ContactWhereInput> {
    const seg = q.segmentId ? await c.db.segment.findUnique({ where: { id: q.segmentId } }) : null;
    if (q.segmentId && !seg) throw new NotFoundException('Segment not found');
    const digits = q.q.replace(/\D/g, '');
    return { AND: [
      seg ? toWhere(filterDto.parse(seg.filters)) : {}, q.tagId ? { tags: { some: { tagId: q.tagId } } } : {}, q.optIn ? { optIn: q.optIn } : {},
      q.q ? { OR: [{ name: { contains: q.q, mode: 'insensitive' } }, { email: { contains: q.q, mode: 'insensitive' } }, ...(digits.length > 2 ? [{ phone: { contains: digits } }] : [])] } : {},
    ] };
  }
  @Can('contacts.view') @Get()
  async list(@GetCtx() c: Ctx, @Query(zod(listQuery)) q: z.infer<typeof listQuery>) {
    const where = await this.where(c, q);
    const [rows, total] = await Promise.all([c.db.contact.findMany({ where, include: { tags: { include: { tag: true } } }, orderBy: { createdAt: 'desc' }, ...skipTake(q) }), c.db.contact.count({ where })]);
    return { total, rows: rows.map((r) => ({ ...r, tags: r.tags.map((t) => t.tag) })) };
  }
  @Can('contacts.export') @Get('export')
  async export(@GetCtx() c: Ctx, @Query(zod(listQuery)) q: z.infer<typeof listQuery>, @Res() res: Response) {
    const where = await this.where(c, q), fields = await c.db.customField.findMany();
    res.setHeader('content-type', 'text/csv; charset=utf-8'); res.setHeader('content-disposition', 'attachment; filename="contacts.csv"');
    res.write('\ufeff' + ['name', 'phone', 'email', 'opt_in', 'tags', 'source', 'created_at', ...fields.map((f) => f.key)].join(',') + '\n');
    let cursor: string | undefined;
    for (;;) {
      const rows: any[] = await c.db.contact.findMany({ where, include: { tags: { include: { tag: true } } }, orderBy: { id: 'asc' }, take: 1000, ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}) });
      for (const r of rows) res.write([r.name, r.phone, r.email, r.optIn, r.tags.map((t: any) => t.tag.name).join('|'), r.source, r.createdAt.toISOString(), ...fields.map((f) => r.attributes?.[f.key])].map(csvCell).join(',') + '\n');
      if (rows.length < 1000) break;
      cursor = rows[rows.length - 1].id;
    }
    await this.audit.log(c, 'contacts.exported'); res.end();
  }
  @Can('contacts.manage') @Post()
  create(@GetCtx() c: Ctx, @Body(zod(contactDto)) b: ContactInput) { return this.contacts.upsert(c.tenantId, c.tenant.country, b, 'MANUAL'); }

  @Can('contacts.manage') @Post('import') @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 20 * 1024 * 1024 } }))
  async import(@GetCtx() c: Ctx, @UploadedFile() file: Express.Multer.File, @Body(zod(z.object({ consent: z.enum(['true', 'false']).default('false'), tag: z.string().trim().max(40).default('') }))) b: any) {
    if (!file) throw new BadRequestException('Choose a CSV file');
    let rows: Record<string, string>[];
    try { rows = parse(file.buffer, { bom: true, columns: (h: string[]) => h.map((x) => x.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')), skip_empty_lines: true, trim: true, relax_column_count: true }); }
    catch (e: any) { throw new BadRequestException(`The CSV could not be read: ${e.message}`); }
    if (rows.length > 100_000) throw new BadRequestException('Import up to 100,000 rows at a time');
    const phoneCol = ['phone', 'phone_number', 'mobile', 'mobile_number', 'whatsapp', 'whatsapp_number', 'number'].find((k) => rows[0] && k in rows[0]);
    if (!phoneCol) throw new BadRequestException('Add a column named "phone"');
    const known = new Set([phoneCol, 'name', 'email', 'tags', 'first_name', 'last_name']);
    const custom = Object.keys(rows[0]).filter((k) => !known.has(k) && key.safeParse(k).success).slice(0, 50);
    const errors: { row: number; reason: string }[] = [], byPhone = new Map<string, any>();
    rows.forEach((r, i) => {
      const phone = normalizePhone(r[phoneCol], c.tenant.country);
      if (!phone) { if (errors.length < 100) errors.push({ row: i + 2, reason: `Invalid phone "${r[phoneCol] ?? ''}"` }); return; }
      byPhone.set(phone, { phone, name: r.name || [r.first_name, r.last_name].filter(Boolean).join(' ') || null, email: z.email().safeParse(r.email).success ? r.email : null, attributes: Object.fromEntries(custom.filter((k) => r[k]).map((k) => [k, r[k].slice(0, 500)])), tags: [b.tag, ...String(r.tags ?? '').split(/[|;]/)].map((t) => t.trim().slice(0, 40)).filter(Boolean) });
    });
    const list = [...byPhone.values()];
    const existing = new Map<string, { id: string; attributes: any; optIn: string }>();
    for (let i = 0; i < list.length; i += 5000) for (const e of await c.db.contact.findMany({ where: { phone: { in: list.slice(i, i + 5000).map((x) => x.phone) } }, select: { id: true, phone: true, attributes: true, optIn: true } })) existing.set(e.phone!, e);
    const fresh = list.filter((x) => !existing.has(x.phone));
    await this.ent.assertRoom(c.tenantId, 'contacts', fresh.length);
    if (custom.length) await this.db.customField.createMany({ data: custom.map((k) => ({ tenantId: c.tenantId, key: k, label: k.replace(/_/g, ' ').replace(/^./, (s) => s.toUpperCase()) })), skipDuplicates: true });
    const consent = b.consent === 'true' ? { optIn: 'OPTED_IN' as const, optInAt: new Date(), optInSource: 'IMPORT' } : {};
    for (let i = 0; i < fresh.length; i += 2000) await this.db.contact.createMany({ data: fresh.slice(i, i + 2000).map(({ tags, ...x }) => ({ ...x, tenantId: c.tenantId, source: 'IMPORT', ...consent })), skipDuplicates: true });
    for (const x of list.filter((y) => existing.has(y.phone))) {
      const e = existing.get(x.phone)!; // importing never re-subscribes someone who opted out
      await c.db.contact.update({ where: { id: e.id }, data: { name: x.name ?? undefined, email: x.email ?? undefined, attributes: { ...e.attributes, ...x.attributes }, ...(e.optIn === 'UNKNOWN' ? consent : {}) } });
    }
    const names = [...new Set(list.flatMap((x) => x.tags as string[]))];
    if (names.length) {
      await this.contacts.tagIds(c.tenantId, names);
      const tagId = new Map((await c.db.tag.findMany({ where: { name: { in: names } } })).map((t) => [t.name, t.id]));
      for (let i = 0; i < list.length; i += 2000) {
        const part = list.slice(i, i + 2000), ids = new Map((await c.db.contact.findMany({ where: { phone: { in: part.map((x) => x.phone) } }, select: { id: true, phone: true } })).map((r) => [r.phone!, r.id]));
        await this.db.contactTag.createMany({ data: part.flatMap((x) => x.tags.map((t: string) => ({ contactId: ids.get(x.phone)!, tagId: tagId.get(t)! })).filter((l: any) => l.contactId && l.tagId)), skipDuplicates: true });
      }
    }
    await this.audit.log(c, 'contacts.imported', undefined, undefined, { created: fresh.length, updated: existing.size, consent: b.consent === 'true' });
    return { created: fresh.length, updated: existing.size, skipped: rows.length - list.length, errors };
  }

  @Can('contacts.manage') @HttpCode(200) @Post('bulk')
  async bulk(@GetCtx() c: Ctx, @Body(zod(z.object({ ids: z.array(z.string()).min(1).max(1000), action: z.enum(['addTag', 'removeTag', 'delete', 'optIn', 'optOut']), tag: z.string().trim().max(40).optional() }))) b: any) {
    const ids = (await c.db.contact.findMany({ where: { id: { in: b.ids } }, select: { id: true } })).map((x) => x.id);
    if (b.action === 'delete') await this.contacts.remove(c.tenantId, ids);
    else if (b.action === 'optIn' || b.action === 'optOut') await c.db.contact.updateMany({ where: { id: { in: ids } }, data: optData(b.action === 'optIn' ? 'OPTED_IN' : 'OPTED_OUT', 'MANUAL') });
    else {
      if (!b.tag) throw new BadRequestException('Choose a tag');
      const [tagId] = await this.contacts.tagIds(c.tenantId, [b.tag]);
      if (b.action === 'addTag') await this.db.contactTag.createMany({ data: ids.map((contactId) => ({ contactId, tagId })), skipDuplicates: true });
      else await this.db.contactTag.deleteMany({ where: { tagId, contactId: { in: ids } } });
    }
    await this.audit.log(c, `contacts.bulk_${b.action}`, undefined, undefined, { count: ids.length }); return { count: ids.length };
  }

  // ── tags, custom fields, segments ──
  @Get('tags') tags(@GetCtx() c: Ctx) { return c.db.tag.findMany({ orderBy: { name: 'asc' }, include: { _count: { select: { contacts: true } } } }); }
  @Can('contacts.manage') @Post('tags') addTag(@GetCtx() c: Ctx, @Body(zod(z.object({ name: z.string().trim().min(1).max(40), color: z.string().regex(/^#[0-9a-f]{6}$/i).optional() }))) b: any) { return this.db.tag.create({ data: { ...b, tenantId: c.tenantId } }); }
  @Can('contacts.manage') @Delete('tags/:id') async delTag(@GetCtx() c: Ctx, @Param('id') id: string) { await c.db.tag.deleteMany({ where: { id } }); return { ok: true }; }
  @Get('fields') fields(@GetCtx() c: Ctx) { return c.db.customField.findMany({ orderBy: { label: 'asc' } }); }
  @Can('contacts.manage') @Post('fields') addField(@GetCtx() c: Ctx, @Body(zod(z.object({ key, label: z.string().trim().min(1).max(60), type: z.enum(['text', 'number', 'date', 'boolean']).default('text') }))) b: any) { return this.db.customField.create({ data: { ...b, tenantId: c.tenantId } }); }
  @Can('contacts.manage') @Delete('fields/:id') async delField(@GetCtx() c: Ctx, @Param('id') id: string) { await c.db.customField.deleteMany({ where: { id } }); return { ok: true }; }
  @Can('contacts.view') @Get('segments')
  async segments(@GetCtx() c: Ctx) {
    const rows = await c.db.segment.findMany({ orderBy: { createdAt: 'desc' } });
    return Promise.all(rows.map(async (s) => ({ ...s, count: await c.db.contact.count({ where: toWhere(filterDto.parse(s.filters)) }) })));
  }
  @Can('contacts.view') @HttpCode(200) @Post('segments/preview') async preview(@GetCtx() c: Ctx, @Body(zod(filterDto)) f: Filters) { return { count: await c.db.contact.count({ where: toWhere(f) }) }; }
  @Can('contacts.manage') @Post('segments') addSegment(@GetCtx() c: Ctx, @Body(zod(z.object({ name: z.string().trim().min(1).max(80), filters: filterDto }))) b: any) { toWhere(b.filters); return this.db.segment.create({ data: { ...b, tenantId: c.tenantId } }); }
  @Can('contacts.manage') @Delete('segments/:id') async delSegment(@GetCtx() c: Ctx, @Param('id') id: string) { await c.db.segment.deleteMany({ where: { id } }); return { ok: true }; }

  @Can('contacts.view') @Get(':id')
  async one(@GetCtx() c: Ctx, @Param('id') id: string) {
    const r = await c.db.contact.findUnique({ where: { id }, include: { tags: { include: { tag: true } }, conversations: { select: { id: true, status: true, lastMessageAt: true } } } });
    if (!r) throw new NotFoundException('Contact not found');
    return { ...r, tags: r.tags.map((t) => t.tag) };
  }
  @Can('contacts.manage') @Patch(':id')
  async update(@GetCtx() c: Ctx, @Param('id') id: string, @Body(zod(contactDto)) b: ContactInput) {
    const old = await c.db.contact.findUnique({ where: { id } });
    if (!old) throw new NotFoundException('Contact not found');
    const phone = b.phone === undefined ? undefined : normalizePhone(b.phone, c.tenant.country);
    if (phone === null) throw new BadRequestException('Enter a valid phone number with country code');
    await c.db.contact.update({ where: { id }, data: { name: b.name, phone, email: b.email === '' ? null : b.email, isBlocked: b.isBlocked, attributes: b.attributes ? { ...(old.attributes as object), ...b.attributes } : undefined, ...(b.optIn && b.optIn !== old.optIn ? optData(b.optIn, 'MANUAL') : {}) } });
    if (b.tags) {
      const ids = await this.contacts.tagIds(c.tenantId, b.tags);
      await this.db.$transaction([this.db.contactTag.deleteMany({ where: { contactId: id, tagId: { notIn: ids } } }), this.db.contactTag.createMany({ data: ids.map((tagId) => ({ contactId: id, tagId })), skipDuplicates: true })]);
    }
    return this.one(c, id);
  }
  @Can('contacts.manage') @Delete(':id')
  async remove(@GetCtx() c: Ctx, @Param('id') id: string) { if (!(await this.contacts.remove(c.tenantId, [id])).count) throw new NotFoundException("Contact not found"); await this.audit.log(c, 'contact.deleted', 'Contact', id); return { ok: true }; }
}
